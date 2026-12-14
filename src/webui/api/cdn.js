// Raw CDN file manager: browse and edit the titles directory (app.titles.root).
//
//   GET    /cdn/list?path=                          folder listing (+ verification when it is a title folder)
//   GET    /cdn/download?path=                      download a file
//   PUT    /cdn/file?path=&overwrite=0|1            upload a file (raw request body, streamed to disk)
//   PUT    /cdn/title/:platform/:titleId/:file      upload a CDN file into a title's folder
//   DELETE /cdn/file?path=&recursive=0|1            delete a file or folder
//   POST   /cdn/mkdir { path }                      create a folder
//   POST   /cdn/rename { from, to }                 rename / move
//   GET    /cdn/verify?platform&titleId             compare a title folder with its TMD
//
// Every path a client sends goes through app.titles.resolve(), which refuses
// "..", NUL bytes and anything (including symlinks) that leads outside the
// titles directory. Paths are relative to that directory, with "/" separators.
//
// Uploads stream the request body (Content-Type: application/octet-stream) to a
// temporary file next to the target and rename it into place once complete, so
// a CDN client never sees a half-written file and multi-GB contents never sit
// in memory.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { HttpError, badRequest, notFound, conflict, requireString } = require('../http');
const { PLATFORM_IDS, CATEGORIES, isPlatform, normalizeTitleId, platformForTitleId, categoryForTitleId } = require('../../lib/platforms');
const { parseTicket } = require('../../lib/binary');

// Temporary upload files: ".upload-<random>.part" in the target folder
const TEMP_PREFIX = '.upload-';
const TEMP_SUFFIX = '.part';
const TEMP_PATTERN = /^\.upload-[0-9a-f]+\.part$/;

// A request body we refused before reading it is drained (so the browser sees the
// error response) when it is at most this big; larger ones close the connection.
const DRAIN_LIMIT = 16 * 1024 * 1024;

// Ticket files are a few KB (cetk: ticket + certificate chain); refuse to parse anything huge
const MAX_TICKET_FILE = 1024 * 1024;

// Characters refused in new file/folder names (portable across Windows/macOS/Linux)
const RESERVED_CHARACTERS = /[<>:"|?*\\/]/;

/**
 * File names allowed inside a title folder (case-insensitive), mapped to the canonical
 * name they are stored under. These are the files the CDN serves or that the server
 * imports (see lib/title-store.js):
 *   title.tmd, tmd.<version>, title.tik, cetk, <content id>.app, <content id>.h3
 * A bare "<content id>" (the CDN's own name for a content) is stored as "<id>.app".
 */
function canonicalTitleFileName(name) {
	const lower = String(name || '').toLowerCase();
	let match;

	if (lower === 'title.tmd' || lower === 'title.tik' || lower === 'cetk') {
		return lower;
	}

	if ((match = /^tmd\.(\d{1,5})$/.exec(lower)) && Number(match[1]) <= 0xFFFF) {
		// The CDN looks up "tmd.<Number(version)>", so drop leading zeros
		return `tmd.${Number(match[1])}`;
	}

	if ((match = /^([0-9a-f]{8})(\.app)?$/.exec(lower))) {
		return `${match[1]}.app`;
	}

	if ((match = /^([0-9a-f]{8})\.h3$/.exec(lower))) {
		return `${match[1]}.h3`;
	}

	return null;
}

/** Refuse names that are awkward or dangerous on common filesystems. */
function checkNewName(name) {
	if (!name || name === '.' || name === '..') {
		throw badRequest('Invalid file or folder name');
	}

	if (name.length > 255) {
		throw badRequest('Name is too long (255 characters at most)');
	}

	if (name.startsWith('.')) {
		throw badRequest('Names may not start with a dot');
	}

	if (name !== name.trim()) {
		throw badRequest('Names may not start or end with spaces');
	}

	if (RESERVED_CHARACTERS.test(name) || [...name].some(character => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7F)) {
		throw badRequest(`"${name}" contains characters that are not allowed (< > : " | ? * \\ or control characters)`);
	}
}

function lstatOrNull(file) {
	try {
		return fs.lstatSync(file);
	} catch {
		return null;
	}
}

function statOrNull(file) {
	try {
		return fs.statSync(file);
	} catch {
		return null;
	}
}

/** A single-string query/body value (rejects ?path=a&path=b and non-strings). */
function stringValue(source, key, { required = false, max = 4096 } = {}) {
	const value = source ? source[key] : undefined;

	if (value === undefined || value === null || value === '') {
		if (required) {
			throw badRequest(`${key} is required`);
		}

		return '';
	}

	if (typeof value !== 'string') {
		throw badRequest(`${key} must be a single string`);
	}

	if (value.length > max) {
		throw badRequest(`${key} is too long`);
	}

	return value;
}

function flag(value) {
	return value === '1' || value === 'true' || value === true || value === 1;
}

module.exports = function register(router, app) {
	const store = app.titles;

	/** Resolve a client path. Returns { absolute, relative } ("" = the titles root). */
	function locate(clientPath) {
		const absolute = store.resolve(clientPath);

		return { absolute, relative: store.relative(absolute) };
	}

	/** The titles root and the platform/category skeleton folders may not be deleted or renamed. */
	function isProtected(relative) {
		if (relative === '') {
			return true;
		}

		const parts = relative.toLowerCase().split('/');

		if (!PLATFORM_IDS.includes(parts[0])) {
			return false;
		}

		return parts.length === 1 || (parts.length === 2 && CATEGORIES.includes(parts[1]));
	}

	/** { platform, category, titleId } when `relative` is a folder titles/<platform>/<category>/<TITLEID>. */
	function titleFolderOf(relative) {
		const parts = relative.split('/');

		if (parts.length !== 3 || !PLATFORM_IDS.includes(parts[0]) || !CATEGORIES.includes(parts[1])) {
			return null;
		}

		const titleId = normalizeTitleId(parts[2]);

		return titleId ? { platform: parts[0], category: parts[1], titleId } : null;
	}

	/** Validate every folder that does not exist yet between the root and `relative` (inclusive). */
	function checkNewSegments(relative) {
		let current = store.root;

		for (const part of relative.split('/')) {
			current = path.join(current, part);

			if (!lstatOrNull(current)) {
				checkNewName(part);
			}
		}
	}

	/** Title database row summary for a title, if the titles service is installed. */
	function titleRecord(platform, titleId) {
		const titleDb = app.services.titleDb;
		const row = titleDb && titleDb.get ? titleDb.get(platform, titleId) : null;

		return row ? { id: row.id, name: row.name, version: row.version } : null;
	}

	/** Verification panel data for a title folder (null if `relative` is not one). */
	function describeTitleFolder(relative) {
		const folder = titleFolderOf(relative);

		if (!folder) {
			return null;
		}

		const expectedCategory = categoryForTitleId(folder.platform, folder.titleId);
		const info = {
			platform: folder.platform,
			titleId: folder.titleId,
			category: folder.category,
			expectedCategory,
			expectedDirectory: `${folder.platform}/${expectedCategory}/${folder.titleId}`,
			misplaced: expectedCategory !== folder.category,
			record: titleRecord(folder.platform, folder.titleId)
		};

		if (info.misplaced) {
			// The CDN never looks here, so verifying "the" title folder would describe another one
			return { ...info, served: false, exists: true };
		}

		const verify = store.verifyTitle(folder.platform, folder.titleId);

		// Two folders whose names differ only in case: the CDN serves the other one
		return { ...verify, ...info, served: verify.directory === relative, servedDirectory: verify.directory || null };
	}

	// ---- Upload helpers -------------------------------------------------------------

	function maxUploadBytes() {
		const value = Number(app.config.webui.maxUploadBytes);

		return Number.isFinite(value) && value > 0 ? value : 0;
	}

	function tooLarge(limit) {
		return new HttpError(413, `File is larger than the upload limit (${limit} bytes, webui.maxUploadBytes)`);
	}

	/**
	 * Checks made before reading an upload body. Throws 415/413.
	 * Returns the declared Content-Length (or null for chunked uploads).
	 */
	function precheckUpload(request) {
		// express.json() has already consumed JSON bodies; files must be sent raw
		if (request.is('application/json') || request._body) {
			throw new HttpError(415, 'Send the file as the raw request body (Content-Type: application/octet-stream)');
		}

		const header = request.headers['content-length'];
		const declared = header === undefined ? null : Number(header);
		const limit = maxUploadBytes();

		if (limit && declared !== null && declared > limit) {
			throw tooLarge(limit);
		}

		return declared;
	}

	/**
	 * Stream the request body into `sink`. Resolves with the byte count once the file is
	 * flushed and closed. Unlike stream.pipeline() this never destroys the request (and with
	 * it the socket), so an error response such as 413 can still be delivered.
	 */
	function streamBody(request, sink, limit) {
		return new Promise((resolve, reject) => {
			let bytes = 0;
			let settled = false;

			const detach = () => {
				request.off('data', onData);
				request.off('end', onEnd);
				request.off('aborted', onAborted);
				request.off('error', onRequestError);
				request.off('close', onRequestClose);
				sink.off('drain', onDrain);
			};

			const fail = error => {
				if (settled) {
					return;
				}

				settled = true;
				detach();
				request.pause();
				sink.destroy();

				// Wait for the descriptor to close so the caller can delete the file (Windows)
				if (sink.closed) {
					reject(error);
				} else {
					sink.once('close', () => reject(error));
				}
			};

			const interrupted = () => fail(new HttpError(400, 'Upload was interrupted'));

			function onData(chunk) {
				bytes += chunk.length;

				if (limit && bytes > limit) {
					return fail(tooLarge(limit));
				}

				if (!sink.write(chunk)) {
					request.pause();
				}
			}

			function onDrain() {
				if (!settled) {
					request.resume();
				}
			}

			function onEnd() {
				if (!settled) {
					sink.end();
				}
			}

			function onAborted() {
				interrupted();
			}

			function onRequestError() {
				interrupted();
			}

			function onRequestClose() {
				if (!request.complete) {
					interrupted();
				}
			}

			sink.on('error', fail);
			sink.on('drain', onDrain);
			sink.on('close', () => {
				if (!settled) {
					settled = true;
					detach();
					resolve(bytes);
				}
			});

			request.on('data', onData);
			request.on('end', onEnd);
			request.on('aborted', onAborted);
			request.on('error', onRequestError);
			request.on('close', onRequestClose);
		});
	}

	/**
	 * Move a finished temporary file to its final name.
	 * Without overwrite this is atomic (a hard link fails if the target exists).
	 * Returns true if an existing file was replaced.
	 */
	function commitUpload(temp, target, overwrite, label) {
		const existing = lstatOrNull(target);

		if (existing && existing.isDirectory()) {
			throw conflict(`A folder named ${label} already exists`);
		}

		if (overwrite) {
			fs.renameSync(temp, target);

			return Boolean(existing);
		}

		try {
			fs.linkSync(temp, target);
		} catch (error) {
			if (error.code === 'EEXIST') {
				throw conflict(`${label} already exists`);
			}

			// Filesystems without hard links (some network/FUSE mounts): check, then rename
			if (fs.existsSync(target)) {
				throw conflict(`${label} already exists`);
			}

			fs.renameSync(temp, target);

			return false;
		}

		fs.rmSync(temp, { force: true });

		return false;
	}

	/**
	 * Receive an upload into `target` (absolute; already resolved). Parent folders are created.
	 * Returns { size, replaced }. On any failure the temporary file is removed.
	 */
	async function receiveUpload(request, response, target, { overwrite, label }) {
		let temp = null;
		let reading = false;

		try {
			const declared = precheckUpload(request);
			const existing = lstatOrNull(target);

			// Answer before reading the body when the outcome is already known
			if (existing && existing.isDirectory()) {
				throw conflict(`A folder named ${label} already exists`);
			}

			if (existing && !overwrite) {
				throw conflict(`${label} already exists`);
			}

			const directory = path.dirname(target);
			fs.mkdirSync(directory, { recursive: true });

			// The temporary file lives next to the target so the final rename stays on one filesystem
			temp = path.join(directory, `${TEMP_PREFIX}${crypto.randomBytes(8).toString('hex')}${TEMP_SUFFIX}`);

			const sink = fs.createWriteStream(temp, { flags: 'wx' });
			reading = true;
			const size = await streamBody(request, sink, maxUploadBytes());

			if (declared !== null && size !== declared) {
				throw new HttpError(400, 'Upload was interrupted');
			}

			const replaced = commitUpload(temp, target, overwrite, label);
			temp = null;

			return { size, replaced };
		} catch (error) {
			if (temp) {
				fs.rmSync(temp, { force: true });
			}

			// The body was not (fully) received. Node drains an unread body after the response,
			// which is what browsers need to see the error, but that is pointless for a body
			// that is too large, huge or of unknown length, and impossible once we started
			// reading: close the connection after the error response in those cases.
			if (!request.complete && !response.headersSent) {
				const length = Number(request.headers['content-length']);
				const drain = !reading && error.status !== 413 && Number.isFinite(length) && length <= DRAIN_LIMIT;

				if (!drain) {
					response.set('Connection', 'close');
				}
			}

			if (error.code === 'ENOSPC') {
				throw new HttpError(507, 'Not enough disk space for this file');
			}

			throw error;
		}
	}

	// ---- Import side effects for files inside title folders --------------------------

	function importTicketFile(platform, titleId, file) {
		const { tickets, purchases } = app.services;

		if (!tickets || !tickets.importTicket) {
			return { imported: false, error: 'The ticket library is not available' };
		}

		try {
			if (fs.statSync(file).size > MAX_TICKET_FILE) {
				throw new Error('File is too large to be a ticket');
			}

			const buffer = fs.readFileSync(file);
			// The folder's platform is only a hint: a ticket whose title ID names a platform keeps it
			const ticketPlatform = platformForTitleId(parseTicket(buffer).titleId) || platform;
			const { ticket, created } = tickets.importTicket(buffer, { platform: ticketPlatform, source: 'upload' });
			let purchase = null;

			if (purchases && purchases.onTicketImported) {
				const before = purchases.findByTicketId ? purchases.findByTicketId(ticket.ticket_id) : null;
				const row = purchases.onTicketImported(ticket);

				purchase = row ? { id: row.id, created: !before, device_ref: row.device_ref } : null;
			}

			return {
				imported: true,
				created,
				id: ticket.id,
				ticket_id: ticket.ticket_id,
				title_id: ticket.title_id,
				kind: ticket.kind,
				console_id: ticket.console_id,
				purchase,
				warning: ticket.title_id !== titleId ? `The ticket is for title ${ticket.title_id}, not ${titleId}` : undefined
			};
		} catch (error) {
			return { imported: false, error: error.message };
		}
	}

	function refreshTitleRecord(platform, titleId) {
		const titleDb = app.services.titleDb;

		if (!titleDb || !titleDb.upsertFromDisk) {
			return null;
		}

		try {
			const result = titleDb.upsertFromDisk(platform, titleId);

			return {
				id: result.title.id,
				created: result.created,
				updated: result.updated,
				version: result.title.version,
				size: result.title.size,
				warning: result.warning
			};
		} catch (error) {
			return { error: error.message };
		}
	}

	/**
	 * After a file lands in a title folder: title.tik / cetk go into the ticket library
	 * (plus a purchase record for personal tickets), title.tmd refreshes the title database.
	 */
	function afterTitleFile(platform, titleId, name, file) {
		const lower = name.toLowerCase();
		const result = {};

		if (lower === 'title.tik' || lower === 'cetk') {
			result.ticket = importTicketFile(platform, titleId, file);
		}

		if (lower === 'title.tmd') {
			result.title = refreshTitleRecord(platform, titleId);
		}

		return result;
	}

	// ---- Routes ---------------------------------------------------------------------

	router.get('/cdn/list', (request, response) => {
		const { absolute, relative } = locate(stringValue(request.query, 'path'));
		const stat = statOrNull(absolute);

		if (!stat) {
			throw notFound('Folder not found');
		}

		if (!stat.isDirectory()) {
			throw badRequest('Not a folder');
		}

		const parts = relative ? relative.split('/') : [];
		// In titles/<platform>/<category>, show each title folder's name from the title database
		const names = new Map();

		if (parts.length === 2 && isPlatform(parts[0]) && app.services.titleDb) {
			for (const row of app.db.all('SELECT id, title_id, name FROM titles WHERE platform = ?', [parts[0]])) {
				names.set(row.title_id, { id: row.id, name: row.name });
			}
		}

		const entries = [];

		for (const dirent of fs.readdirSync(absolute, { withFileTypes: true })) {
			const childRelative = relative ? `${relative}/${dirent.name}` : dirent.name;
			const childStat = statOrNull(path.join(absolute, dirent.name));
			const entry = {
				name: dirent.name,
				path: childRelative,
				type: childStat && childStat.isDirectory() ? 'dir' : 'file',
				size: childStat && childStat.isFile() ? childStat.size : null,
				modified: childStat ? Math.round(childStat.mtimeMs) : null
			};

			if (dirent.isSymbolicLink()) {
				entry.link = true;
			}

			if (!childStat) {
				entry.broken = true;
			}

			if (entry.type === 'dir' && isProtected(childRelative)) {
				entry.protected = true;
			}

			if (TEMP_PATTERN.test(dirent.name)) {
				// An upload in progress, or one interrupted by a server restart
				entry.temporary = true;
			}

			if (entry.type === 'dir' && names.size) {
				const record = names.get(normalizeTitleId(dirent.name));

				if (record) {
					entry.title = record;
				}
			}

			entries.push(entry);
		}

		entries.sort((a, b) => (a.type === b.type ? 0 : a.type === 'dir' ? -1 : 1)
			|| a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }));

		const result = {
			path: relative,
			parent: relative === '' ? null : parts.slice(0, -1).join('/'),
			protected: isProtected(relative),
			entries,
			maxUploadBytes: maxUploadBytes()
		};
		const title = describeTitleFolder(relative);

		if (title) {
			result.title = title;
		}

		response.json(result);
	});

	router.get('/cdn/download', (request, response, next) => {
		const { absolute } = locate(stringValue(request.query, 'path', { required: true }));
		const stat = statOrNull(absolute);

		if (!stat) {
			throw notFound('File not found');
		}

		if (!stat.isFile()) {
			throw badRequest('Only files can be downloaded');
		}

		response.download(absolute, path.basename(absolute), {
			dotfiles: 'allow',
			cacheControl: false,
			headers: { 'Content-Type': 'application/octet-stream' }
		}, error => {
			// Aborted downloads are normal (the browser went away); anything else before headers is an error
			if (error && !response.headersSent) {
				next(error);
			}
		});
	});

	router.put('/cdn/file', async (request, response) => {
		const { absolute, relative } = locate(stringValue(request.query, 'path', { required: true }));

		if (relative === '') {
			throw badRequest('path must name a file');
		}

		checkNewName(path.basename(absolute));
		checkNewSegments(path.dirname(relative) === '.' ? '' : path.dirname(relative));

		const { size, replaced } = await receiveUpload(request, response, absolute, {
			overwrite: flag(request.query.overwrite),
			label: relative
		});
		const result = { path: relative, size, replaced };

		// A CDN file dropped straight into a title folder gets the same treatment as /cdn/title uploads
		const folder = titleFolderOf(path.dirname(relative));

		if (folder && categoryForTitleId(folder.platform, folder.titleId) === folder.category) {
			Object.assign(result, afterTitleFile(folder.platform, folder.titleId, path.basename(relative), absolute));
		}

		app.logger.info(`[CDN] ${request.admin.username} uploaded ${relative} (${size} bytes)`);
		response.json(result);
	});

	router.put('/cdn/title/:platform/:titleId/:file', async (request, response) => {
		const { platform } = request.params;
		const titleId = normalizeTitleId(request.params.titleId);
		const name = canonicalTitleFileName(request.params.file);

		if (!isPlatform(platform)) {
			throw badRequest('platform must be wup or ctr');
		}

		if (!titleId) {
			throw badRequest('titleId must be 16 hexadecimal digits');
		}

		const detected = platformForTitleId(titleId);

		if (detected && detected !== platform) {
			throw badRequest(`${titleId} is not a ${platform} title ID`);
		}

		if (!name) {
			throw badRequest('File name must be title.tmd, tmd.<version>, title.tik, cetk, <8 hex digits>.app or <8 hex digits>.h3');
		}

		const existingDir = store.findTitleDir(platform, titleId);
		const directory = existingDir || store.ensureTitleDir(platform, titleId);
		// Reuse the real name of an existing file whose name differs only in case
		const fileName = store.findEntry(directory, name) || name;
		const { absolute, relative } = locate(store.relative(path.join(directory, fileName)));
		let upload;

		try {
			upload = await receiveUpload(request, response, absolute, { overwrite: flag(request.query.overwrite), label: fileName });
		} catch (error) {
			// Do not leave an empty folder behind for a refused first upload
			if (!existingDir) {
				try {
					fs.rmdirSync(directory);
				} catch {}
			}

			throw error;
		}

		app.logger.info(`[CDN] ${request.admin.username} uploaded ${relative} (${upload.size} bytes)`);
		response.json({
			path: relative,
			platform,
			titleId,
			file: fileName,
			size: upload.size,
			replaced: upload.replaced,
			...afterTitleFile(platform, titleId, fileName, absolute)
		});
	});

	router.delete('/cdn/file', (request, response) => {
		const { absolute, relative } = locate(stringValue(request.query, 'path', { required: true }));

		if (isProtected(relative)) {
			throw badRequest('The titles folder and its platform/category folders cannot be deleted');
		}

		const stat = lstatOrNull(absolute);

		if (!stat) {
			throw notFound('File not found');
		}

		let type = 'file';

		if (stat.isDirectory()) {
			type = 'dir';

			if (flag(request.query.recursive)) {
				fs.rmSync(absolute, { recursive: true, force: true });
			} else {
				try {
					fs.rmdirSync(absolute);
				} catch (error) {
					if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') {
						throw conflict('The folder is not empty (use recursive=1 to delete it with its contents)');
					}

					throw error;
				}
			}
		} else {
			// Files and symlinks (the link itself, never its target)
			type = stat.isSymbolicLink() ? 'link' : 'file';
			fs.unlinkSync(absolute);
		}

		app.logger.info(`[CDN] ${request.admin.username} deleted ${relative}`);
		response.json({ deleted: relative, type });
	});

	router.post('/cdn/mkdir', (request, response) => {
		const { absolute, relative } = locate(requireString(request.body, 'path', { max: 4096 }));

		if (relative === '') {
			throw badRequest('path must name a folder');
		}

		if (lstatOrNull(absolute)) {
			throw conflict(`${relative} already exists`);
		}

		checkNewSegments(relative);
		fs.mkdirSync(absolute, { recursive: true });

		response.status(201).json({ path: relative });
	});

	router.post('/cdn/rename', (request, response) => {
		const from = locate(requireString(request.body, 'from', { max: 4096 }));
		const to = locate(requireString(request.body, 'to', { max: 4096 }));

		if (isProtected(from.relative)) {
			throw badRequest('The titles folder and its platform/category folders cannot be renamed');
		}

		if (to.relative === '') {
			throw badRequest('Invalid destination');
		}

		const source = lstatOrNull(from.absolute);

		if (!source) {
			throw notFound(`${from.relative} not found`);
		}

		if (to.relative === from.relative) {
			return response.json({ from: from.relative, to: to.relative });
		}

		if (source.isDirectory() && (to.relative + '/').startsWith(from.relative + '/')) {
			throw badRequest('A folder cannot be moved into itself');
		}

		const target = lstatOrNull(to.absolute);
		// On case-insensitive filesystems "a" -> "A" finds the source itself: allow that rename
		const sameEntry = target && target.ino === source.ino && target.dev === source.dev && to.relative.toLowerCase() === from.relative.toLowerCase();

		if (target && !sameEntry) {
			throw conflict(`${to.relative} already exists`);
		}

		checkNewName(path.basename(to.absolute));
		checkNewSegments(path.dirname(to.relative) === '.' ? '' : path.dirname(to.relative));
		fs.mkdirSync(path.dirname(to.absolute), { recursive: true });
		fs.renameSync(from.absolute, to.absolute);

		app.logger.info(`[CDN] ${request.admin.username} renamed ${from.relative} to ${to.relative}`);
		response.json({ from: from.relative, to: to.relative });
	});

	router.get('/cdn/verify', (request, response) => {
		const platform = stringValue(request.query, 'platform', { required: true, max: 8 });
		const titleId = normalizeTitleId(stringValue(request.query, 'titleId', { required: true, max: 32 }));

		if (!isPlatform(platform)) {
			throw badRequest('platform must be wup or ctr');
		}

		if (!titleId) {
			throw badRequest('titleId must be 16 hexadecimal digits');
		}

		response.json({
			platform,
			titleId,
			expectedDirectory: `${platform}/${categoryForTitleId(platform, titleId)}/${titleId}`,
			...store.verifyTitle(platform, titleId)
		});
	});
};

module.exports.canonicalTitleFileName = canonicalTitleFileName;
