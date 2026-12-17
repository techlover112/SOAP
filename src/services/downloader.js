// CDN downloader: mirrors titles from Nintendo's content CDN into the titles folder,
// the way NUSspli and WiiUDownloader fetch them, so consoles can download them
// from this server afterwards.
//
// Scope (hard rule): only what the CDN itself publishes is downloaded:
//   <base>/<TITLEID>/tmd | tmd.<version>   title metadata (signed by Nintendo)
//   <base>/<TITLEID>/<content id>          encrypted contents, stored as <id>.app
//   <base>/<TITLEID>/<content id>.h3       Wii U hash trees of hashed contents
//   <base>/<TITLEID>/cetk                  common ticket, only when the CDN serves one
//                                          (404 for paid titles; that is normal)
// Nothing is decrypted, no title keys are used and no tickets are created. Titles
// without a published cetk can only be installed by a console whose own ticket
// is in the ticket library.
//
// Sources (setting downloader.source.<platform>):
//   cdn        plain-HTTP cached CDN: ccs.cdn.* for eShop titles, nus.cdn.* for system
//              titles (the URLs NUSspli / WiiUDownloader use; no certificate needed)
//   ccs-https  the uncached HTTPS host ccs.wup.shop.nintendo.net / ccs.c.shop.nintendowifi.net.
//              It requires a console client certificate (upstream.clientCertFile): verified
//              Dec 2026, with the Wii U common client certificate it returns real TMDs,
//              without one the TLS handshake fails.
// Every request goes through src/lib/upstream.js (Nintendo roots, proxies, client cert).
//
// Jobs live in the download_jobs table (migration 050-downloads.js) and survive
// restarts: a job that was running when the server stopped is queued again and
// resumes (complete files are skipped, partial "<file>.part" files continue with
// an HTTP Range request).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const settingsModule = require('../database/settings');
const upstream = require('../lib/upstream');
const { parseTmd, parseTicket } = require('../lib/binary');
const { PLATFORMS, PLATFORM_IDS, isPlatform, normalizeTitleId, platformForTitleId, categoryForTitleId } = require('../lib/platforms');

// ---- Settings ---------------------------------------------------------------------------

const SOURCES = ['cdn', 'ccs-https'];

const DEFAULT_BASES = {
	wup: {
		cdn: 'http://ccs.cdn.wup.shop.nintendo.net/ccs/download',
		systemCdn: 'http://nus.cdn.wup.shop.nintendo.net/ccs/download',
		https: 'https://ccs.wup.shop.nintendo.net/ccs/download'
	},
	ctr: {
		cdn: 'http://ccs.cdn.c.shop.nintendowifi.net/ccs/download',
		systemCdn: 'http://nus.cdn.c.shop.nintendowifi.net/ccs/download',
		https: 'https://ccs.c.shop.nintendowifi.net/ccs/download'
	}
};

for (const platform of PLATFORM_IDS) {
	const name = PLATFORMS[platform].name;

	settingsModule.define(`downloader.source.${platform}`, {
		group: 'CDN downloader',
		default: 'cdn',
		options: SOURCES,
		description: `Where ${name} titles are downloaded from. "cdn": Nintendo's cached CDN over plain HTTP (the cdnBase/systemCdnBase URLs, as NUSspli and WiiUDownloader use; no certificate needed). "ccs-https": the uncached HTTPS host (httpsBase), which only answers with a console client certificate set in upstream.clientCertFile.`
	});

	settingsModule.define(`downloader.cdnBase.${platform}`, {
		group: 'CDN downloader',
		default: DEFAULT_BASES[platform].cdn,
		description: `${name} eShop titles (games, updates, DLC, demos), source "cdn": files are fetched from <base>/<TITLEID>/<file>.`
	});

	settingsModule.define(`downloader.systemCdnBase.${platform}`, {
		group: 'CDN downloader',
		default: DEFAULT_BASES[platform].systemCdn,
		description: `${name} system titles, source "cdn": files are fetched from <base>/<TITLEID>/<file>.`
	});

	settingsModule.define(`downloader.httpsBase.${platform}`, {
		group: 'CDN downloader',
		default: DEFAULT_BASES[platform].https,
		description: `${name} titles (all kinds), source "ccs-https": Nintendo's uncached CCS host. Requires upstream.clientCertFile.`
	});
}

settingsModule.define('downloader.concurrency', {
	group: 'CDN downloader',
	default: 1,
	description: 'How many download jobs run at the same time (1-4). The files of one job are always downloaded one after another.'
});

settingsModule.define('downloader.timeoutSeconds', {
	group: 'CDN downloader',
	default: 60,
	description: 'A request to the CDN fails when the server sends nothing for this many seconds (5-3600).'
});

settingsModule.define('downloader.retries', {
	group: 'CDN downloader',
	default: 3,
	description: 'How often a file is retried after a network error or a server error (5xx) before the job fails (0-10). Partial files continue where they stopped.'
});

settingsModule.define('downloader.userAgent', {
	group: 'CDN downloader',
	default: 'SOAP-server-cdn-mirror/1.0',
	description: 'User-Agent sent to the CDN. A neutral string by default; this server never claims to be a console unless you enter a console User-Agent here. Empty = upstream.userAgent.'
});

settingsModule.define('downloader.paused', {
	group: 'CDN downloader',
	default: false,
	description: 'Do not start queued download jobs (running jobs continue).'
});

// ---- Constants ----------------------------------------------------------------------------

const STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'];
const FINISHED = ['done', 'failed', 'cancelled'];
const PROGRESS_INTERVAL_MS = 1000;
const MAX_TMD_BYTES = 4 * 1024 * 1024; // 0xB04 + 0x30 per content (65535 at most) + certificates
const MAX_CETK_BYTES = 256 * 1024;
const MAX_H3_BYTES = 1024 * 1024;
const MAX_TITLES_PER_REQUEST = 500;
// Only these names are ever written into a title folder
const SAFE_FILE = /^(title\.tmd|tmd\.\d{1,5}|cetk|[0-9a-f]{8}\.(app|h3))$/;
// Sent with every request so a CDN that is really this server (DNS pointing Nintendo's
// hostnames back at it) can recognise and refuse mirror requests.
const MIRROR_HEADER = 'X-SOAP-CDN-Mirror';

// Format inferred: Wii U hashed contents (TMD type bit 0x2) are 0x10000-byte blocks; one
// SHA-1 (20 bytes) in the .h3 file covers 16x16x16 blocks = 0x10000000 bytes of content
// (H0 per 0x400 chunk, H1 per block, H2 per 16 blocks, H3 per 256 MiB).
const H3_SPAN = 0x10000000;
const SHA1_SIZE = 20;

class DownloadError extends Error {
	/**
	 * @param {string} message
	 * @param {number} [status] HTTP status for the admin API (400 bad input, 404 unknown job, 409 wrong state)
	 */
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}

class CancelledError extends Error {
	constructor(reason) {
		super(reason === 'shutdown' ? 'The server is shutting down' : 'Cancelled');
		this.reason = reason;
	}
}

// ---- Helpers ------------------------------------------------------------------------------

function parseJson(text, fallback) {
	try {
		const value = JSON.parse(text);

		return value === null || value === undefined ? fallback : value;
	} catch {
		return fallback;
	}
}

function align16(size) {
	return Math.ceil(size / 16) * 16;
}

/**
 * Sizes accepted for an encrypted content file. The TMD records the content size;
 * Format inferred: contents are AES-128-CBC encrypted, so a CDN file may be padded
 * up to the next 16-byte boundary (JNUSLib treats the aligned size as the file size).
 */
function acceptedSizes(size) {
	return new Set([size, align16(size)]);
}

function expectedH3Size(contentSize) {
	return Math.max(1, Math.ceil(contentSize / H3_SPAN)) * SHA1_SIZE;
}

/** Updates (000x000E) and DLC (000x000C) share the base application's icon. */
function iconTitleId(platform, titleId) {
	const category = categoryForTitleId(platform, titleId);

	if (!category || category === 'system') {
		return null;
	}

	return category === 'patch' || category === 'aoc' ? `${titleId.substring(0, 4)}0000${titleId.substring(8)}` : titleId;
}

function isTlsError(error) {
	const code = String((error && error.code) || '');

	return /^(ERR_SSL|ERR_TLS|EPROTO|CERT_|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED)/.test(code) || /certificate|handshake|ssl|tls/i.test((error && error.message) || '');
}

/** Network errors, timeouts and 5xx answers are worth another try; 4xx answers and TLS failures are not. */
function isTransient(error) {
	if (error instanceof CancelledError || isTlsError(error)) {
		return false;
	}

	const status = error && error.status;

	if (!status) {
		return true;
	}

	return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 505);
}

function describeHttpError(error, what) {
	if (isTlsError(error)) {
		return `${what}: TLS failed (${error.message}). The ccs-https source needs a console client certificate in upstream.clientCertFile; the plain-HTTP "cdn" source needs none.`;
	}

	return `${what}: ${error.message}`;
}

function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new CancelledError(signal.reason));
			return;
		}

		const onAbort = () => {
			clearTimeout(timer);
			reject(new CancelledError(signal.reason));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);

		signal.addEventListener('abort', onAbort, { once: true });
	});
}

function fileSize(file) {
	try {
		const stat = fs.statSync(file);

		return stat.isFile() ? stat.size : null;
	} catch {
		return null;
	}
}

function sha1File(file) {
	return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

/** Write a small file atomically (via "<file>.part"). */
function writeAtomic(file, buffer) {
	const partial = `${file}.part`;

	fs.writeFileSync(partial, buffer, { flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW });
	fs.renameSync(partial, file);
}

/**
 * Parse title IDs from an array or from text (one per line; anything after the first
 * word of a line is ignored, so pasted "<TITLEID> <name>" lists work).
 * Returns { ids, invalid }.
 */
function parseTitleIdList(input) {
	const tokens = [];

	if (Array.isArray(input)) {
		for (const value of input) {
			tokens.push(typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
		}
	} else if (typeof input === 'string') {
		for (const line of input.split(/\r?\n/)) {
			const word = line.trim().split(/[\s,;]+/)[0];

			if (word && !word.startsWith('#')) {
				tokens.push(word);
			}
		}
	}

	const ids = [];
	const invalid = [];

	for (const token of tokens) {
		const id = normalizeTitleId(token);

		if (!id) {
			invalid.push(token);
		} else if (!ids.includes(id)) {
			ids.push(id);
		}
	}

	return { ids, invalid };
}

/** Job row -> API object. */
function publicJob(row) {
	if (!row) {
		return null;
	}

	const files = parseJson(row.files, []);
	const total = Number(row.total_bytes) || 0;
	const done = Number(row.done_bytes) || 0;

	return {
		id: row.id,
		platform: row.platform,
		title_id: row.title_id,
		category: categoryForTitleId(row.platform, row.title_id),
		version: row.version,
		title_version: row.title_version,
		include_cetk: Boolean(row.include_cetk),
		include_idbe: Boolean(row.include_idbe),
		status: row.status,
		source: row.source,
		total_bytes: total,
		done_bytes: done,
		progress: row.status === 'done' ? 1 : total > 0 ? Math.min(1, done / total) : 0,
		files,
		file_count: files.length,
		files_done: files.filter(file => ['done', 'present'].includes(file.status)).length,
		warnings: parseJson(row.warnings, []),
		error: row.error,
		created_by: row.created_by,
		created_at: row.created_at,
		started_at: row.started_at,
		finished_at: row.finished_at,
		updated_at: row.updated_at
	};
}

// ---- Service --------------------------------------------------------------------------------

function create(app) {
	const { db, settings, titles } = app;
	const running = new Map(); // job id -> { controller, promise }
	let stopped = false;
	let kickTimer = null;

	const log = (level, message) => {
		if (app.logger && typeof app.logger[level] === 'function') {
			app.logger[level](`[DOWNLOADER] ${message}`);
		}
	};

	const numberSetting = (key, min, max, fallback) => {
		const value = Number(settings.get(key));

		return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
	};

	const getRow = id => db.get('SELECT * FROM download_jobs WHERE id = ?', [id]);

	const service = {
		STATUSES,
		SOURCES,
		DEFAULT_BASES,
		MIRROR_HEADER,
		DownloadError,
		parseTitleIdList,
		publicJob,

		// ---- Configuration ------------------------------------------------------------------

		/** Every setting this area owns (plus the shared upstream ones it depends on). */
		settingKeys() {
			const own = settings.list().filter(entry => entry.key.startsWith('downloader.')).map(entry => entry.key);

			return [...own, 'upstream.clientCertFile', 'upstream.trustNintendoCa'];
		},

		sourceFor(platform) {
			const value = settings.get(`downloader.source.${platform}`);

			return SOURCES.includes(value) ? value : 'cdn';
		},

		/** Base URL a title is downloaded from: <base>/<TITLEID>/<file>. */
		baseUrl(platform, titleId) {
			if (!isPlatform(platform)) {
				throw new DownloadError(`Unknown platform ${platform}`);
			}

			const source = service.sourceFor(platform);
			const system = categoryForTitleId(platform, titleId) === 'system';
			const key = source === 'ccs-https' ? `downloader.httpsBase.${platform}` : system ? `downloader.systemCdnBase.${platform}` : `downloader.cdnBase.${platform}`;
			const value = String(settings.get(key) || '').trim().replace(/\/+$/, '');

			if (!/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(value)) {
				throw new DownloadError(`Setting ${key} is not an http:// or https:// URL`);
			}

			return value;
		},

		/**
		 * The configured client certificate (never its content):
		 * { configured, file, exists, hasCertificate, hasKey, error }
		 */
		describeClientCert() {
			const file = String(settings.get('upstream.clientCertFile') || '').trim();

			if (!file) {
				return { configured: false, file: '', exists: false, hasCertificate: false, hasKey: false, error: null };
			}

			const dataDir = path.resolve(app.config.paths.data);
			const absolute = path.resolve(dataDir, file);
			const result = { configured: true, file, exists: false, hasCertificate: false, hasKey: false, error: null };

			if (absolute === dataDir || !absolute.startsWith(dataDir + path.sep)) {
				result.error = 'upstream.clientCertFile must be a file inside the data folder';
				return result;
			}

			try {
				const text = fs.readFileSync(absolute, 'latin1');

				result.exists = true;
				result.hasCertificate = /-----BEGIN CERTIFICATE-----/.test(text);
				result.hasKey = /-----BEGIN (RSA |EC |ENCRYPTED )?PRIVATE KEY-----/.test(text);

				if (!result.hasCertificate || !result.hasKey) {
					result.error = 'The file must be PEM text holding both the certificate and its private key';
				}
			} catch (error) {
				result.error = error.code === 'ENOENT' ? 'The file does not exist in the data folder' : `Cannot read the file: ${error.message}`;
			}

			return result;
		},

		/** Per-platform source summary for the web UI. */
		describeSources() {
			const clientCert = service.describeClientCert();

			return PLATFORM_IDS.map(platform => {
				const source = service.sourceFor(platform);
				const urls = {};

				for (const [kind, key] of [['cdn', 'cdnBase'], ['systemCdn', 'systemCdnBase'], ['https', 'httpsBase']]) {
					urls[kind] = String(settings.get(`downloader.${key}.${platform}`) || '');
				}

				return {
					platform,
					name: PLATFORMS[platform].name,
					source,
					urls,
					// What a title is fetched from with the current source
					titleBase: source === 'ccs-https' ? urls.https : urls.cdn,
					systemBase: source === 'ccs-https' ? urls.https : urls.systemCdn,
					needsClientCert: source === 'ccs-https',
					ready: source !== 'ccs-https' || (clientCert.configured && !clientCert.error)
				};
			});
		},

		// ---- Jobs -----------------------------------------------------------------------------

		/**
		 * Validate a request and queue one job per title.
		 * @param {object} input { titleIds: array | text, platform?, version?, includeCetk = true, includeIdbe = false, createdBy }
		 * Returns { created: [jobs], existing: [jobs already queued/running for the same title] }.
		 */
		createJobs({ titleIds, platform = null, version = null, includeCetk = true, includeIdbe = false, createdBy = null } = {}) {
			const { ids, invalid } = parseTitleIdList(titleIds);

			if (invalid.length) {
				throw new DownloadError(`Invalid title ID(s): ${invalid.slice(0, 10).join(', ')}${invalid.length > 10 ? ` and ${invalid.length - 10} more` : ''} (16 hex digits expected)`);
			}

			if (!ids.length) {
				throw new DownloadError('Enter at least one title ID');
			}

			if (ids.length > MAX_TITLES_PER_REQUEST) {
				throw new DownloadError(`At most ${MAX_TITLES_PER_REQUEST} titles per request`);
			}

			if (platform !== null && platform !== undefined && platform !== '' && !isPlatform(platform)) {
				throw new DownloadError('platform must be wup or ctr');
			}

			if (version !== null && version !== undefined) {
				if (!Number.isInteger(version) || version < 0 || version > 0xFFFF) {
					throw new DownloadError('version must be a whole number from 0 to 65535');
				}

				if (ids.length > 1) {
					throw new DownloadError('A version can only be given for a single title');
				}
			} else {
				version = null;
			}

			const targets = ids.map(id => {
				const detected = platformForTitleId(id);

				if (!detected) {
					throw new DownloadError(`${id} is not a Wii U (0005...) or 3DS (0004...) title ID`);
				}

				if (platform && platform !== detected) {
					throw new DownloadError(`${id} is a ${PLATFORMS[detected].name} title, not ${PLATFORMS[platform].name}`);
				}

				return { platform: detected, titleId: id };
			});

			const created = [];
			const existing = [];
			const now = Date.now();

			db.transaction(() => {
				for (const target of targets) {
					const active = db.get(`SELECT * FROM download_jobs WHERE platform = :platform AND title_id = :titleId
						AND version IS :version AND status IN ('queued', 'running') ORDER BY id LIMIT 1`, { ...target, version });

					if (active) {
						existing.push(publicJob(active));
						continue;
					}

					const id = db.run(`INSERT INTO download_jobs (platform, title_id, version, include_cetk, include_idbe, status,
						source, created_by, created_at, updated_at)
						VALUES (:platform, :titleId, :version, :includeCetk, :includeIdbe, 'queued', :source, :createdBy, :now, :now)`, {
						...target,
						version,
						includeCetk: includeCetk !== false,
						includeIdbe: Boolean(includeIdbe),
						source: service.sourceFor(target.platform),
						createdBy,
						now
					}).lastInsertRowid;

					created.push(publicJob(getRow(id)));
				}
			});

			if (created.length) {
				log('info', `Queued ${created.length} download(s): ${created.map(job => `${job.platform} ${job.title_id}${job.version !== null ? ` v${job.version}` : ''}`).join(', ')}`);
				service.kick();
			}

			return { created, existing };
		},

		get(id) {
			return publicJob(getRow(id));
		},

		/**
		 * List jobs, newest first.
		 * @param {object} [options] { status: one of STATUSES or 'active' | 'finished', platform, limit, offset }
		 */
		list({ status, platform, limit = 100, offset = 0 } = {}) {
			const where = [];
			const params = {};

			if (status === 'active') {
				where.push('status IN (\'queued\', \'running\')');
			} else if (status === 'finished') {
				where.push('status IN (\'done\', \'failed\', \'cancelled\')');
			} else if (status) {
				if (!STATUSES.includes(status)) {
					throw new DownloadError(`status must be one of: ${[...STATUSES, 'active', 'finished'].join(', ')}`);
				}

				where.push('status = :status');
				params.status = status;
			}

			if (platform) {
				if (!isPlatform(platform)) {
					throw new DownloadError('platform must be wup or ctr');
				}

				where.push('platform = :platform');
				params.platform = platform;
			}

			const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
			const total = db.get(`SELECT COUNT(*) AS count FROM download_jobs ${clause}`, params).count;
			const rows = db.all(`SELECT * FROM download_jobs ${clause} ORDER BY id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset });

			return { items: rows.map(publicJob), total };
		},

		/** Number of jobs per status. */
		counts() {
			const counts = Object.fromEntries(STATUSES.map(status => [status, 0]));

			for (const row of db.all('SELECT status, COUNT(*) AS count FROM download_jobs GROUP BY status')) {
				counts[row.status] = row.count;
			}

			return counts;
		},

		/** Cancel a queued or running job (a running download is aborted; its partial file is kept for a retry). */
		cancel(id) {
			const row = getRow(id);

			if (!row) {
				throw new DownloadError('Unknown download job', 404);
			}

			if (FINISHED.includes(row.status)) {
				throw new DownloadError(`The job has already ${row.status === 'done' ? 'finished' : row.status === 'failed' ? 'failed' : 'been cancelled'}`, 409);
			}

			const active = running.get(id);

			if (active) {
				active.controller.abort('cancel');
			} else {
				const now = Date.now();
				db.run('UPDATE download_jobs SET status = \'cancelled\', error = :error, finished_at = :now, updated_at = :now WHERE id = :id AND status = \'queued\'',
					{ id, error: 'Cancelled before it started', now });
			}

			log('info', `Cancelled job ${id} (${row.platform} ${row.title_id})`);

			return service.get(id);
		},

		/** Queue a failed or cancelled job again (complete files are kept and skipped). */
		retry(id) {
			const row = getRow(id);

			if (!row) {
				throw new DownloadError('Unknown download job', 404);
			}

			if (row.status !== 'failed' && row.status !== 'cancelled') {
				throw new DownloadError('Only failed or cancelled jobs can be retried', 409);
			}

			const duplicate = db.get(`SELECT id FROM download_jobs WHERE platform = :platform AND title_id = :titleId AND version IS :version
				AND status IN ('queued', 'running') AND id != :id`, { platform: row.platform, titleId: row.title_id, version: row.version, id });

			if (duplicate) {
				throw new DownloadError(`Job ${duplicate.id} is already downloading this title`, 409);
			}

			db.run(`UPDATE download_jobs SET status = 'queued', error = NULL, warnings = '[]', started_at = NULL, finished_at = NULL,
				source = :source, updated_at = :now WHERE id = :id`, { id, source: service.sourceFor(row.platform), now: Date.now() });
			service.kick();

			return service.get(id);
		},

		/**
		 * Delete a finished job. With deleteFiles, also delete the files this job wrote
		 * (and leftover partial files); files that were already present are kept.
		 * Returns { deleted: true, removedFiles: [names] }.
		 */
		remove(id, { deleteFiles = false } = {}) {
			const row = getRow(id);

			if (!row) {
				throw new DownloadError('Unknown download job', 404);
			}

			if (!FINISHED.includes(row.status)) {
				throw new DownloadError('Cancel the job before deleting it', 409);
			}

			const removedFiles = [];

			if (deleteFiles) {
				const dir = titles.findTitleDir(row.platform, row.title_id);

				if (dir) {
					for (const entry of parseJson(row.files, [])) {
						if (!entry || typeof entry.name !== 'string' || !SAFE_FILE.test(entry.name)) {
							continue;
						}

						const target = safePath(dir, entry.name);

						for (const file of entry.downloaded ? [target, `${target}.part`] : [`${target}.part`]) {
							if (fileSize(file) !== null) {
								fs.rmSync(file, { force: true });
								removedFiles.push(path.basename(file));
							}
						}
					}

					// Remove the title folder when the job's files were all it held
					try {
						if (!fs.readdirSync(dir).length) {
							fs.rmdirSync(dir);
						}
					} catch {
						// keep the folder
					}
				}

				log('info', `Deleted job ${id} and ${removedFiles.length} file(s) of ${row.platform} ${row.title_id}`);
			}

			db.run('DELETE FROM download_jobs WHERE id = ?', [id]);

			return { deleted: true, removedFiles };
		},

		// ---- Queue --------------------------------------------------------------------------

		/** Start queued jobs while there are free slots (safe to call any time). */
		kick() {
			if (stopped) {
				return;
			}

			try {
				if (settings.get('downloader.paused')) {
					return;
				}

				const limit = numberSetting('downloader.concurrency', 1, 4, 1);

				while (running.size < limit) {
					// Two jobs for the same title (e.g. two versions) never run at once: they share files
					const busyTitles = new Set([...running.values()].map(entry => entry.title));
					const next = db.all('SELECT id, platform, title_id FROM download_jobs WHERE status = \'queued\' ORDER BY id LIMIT 200')
						.find(candidate => !running.has(candidate.id) && !busyTitles.has(`${candidate.platform}:${candidate.title_id}`));

					if (!next) {
						break;
					}

					const now = Date.now();
					const claimed = db.run('UPDATE download_jobs SET status = \'running\', started_at = :now, finished_at = NULL, error = NULL, updated_at = :now WHERE id = :id AND status = \'queued\'',
						{ id: next.id, now }).changes;

					if (!claimed) {
						continue;
					}

					const controller = new AbortController();
					const entry = { controller, promise: null, title: `${next.platform}:${next.title_id}` };
					running.set(next.id, entry);
					entry.promise = runJob(next.id, controller.signal).catch(error => {
						log('error', `Job ${next.id} stopped unexpectedly: ${error.stack || error.message}`);
					}).finally(() => {
						running.delete(next.id);

						if (!stopped) {
							// Let the next job start outside this promise chain
							setImmediate(() => service.kick());
						}
					});
				}
			} catch (error) {
				// The database may be closing (shutdown, tests): the queue simply stops
				log('warn', `Could not start queued downloads: ${error.message}`);
			}
		},

		/** IDs of jobs running in this process. */
		runningJobs() {
			return [...running.keys()];
		},

		/** True while jobs are running or (unless paused) queued. */
		isBusy() {
			try {
				return running.size > 0 || (!settings.get('downloader.paused') && Boolean(db.get('SELECT 1 AS one FROM download_jobs WHERE status = \'queued\' LIMIT 1')));
			} catch {
				return running.size > 0;
			}
		},

		/** Resolve with the job once it has finished (or reject after timeoutMs). */
		async waitForJob(id, timeoutMs = 30000) {
			const deadline = Date.now() + timeoutMs;

			for (;;) {
				const job = service.get(id);

				if (!job) {
					throw new DownloadError('Unknown download job', 404);
				}

				if (FINISHED.includes(job.status)) {
					return job;
				}

				if (Date.now() > deadline) {
					throw new Error(`Job ${id} did not finish within ${timeoutMs} ms (status ${job.status})`);
				}

				await new Promise(resolve => setTimeout(resolve, 25));
			}
		},

		/**
		 * Stop the queue: running downloads are aborted and queued again (they resume on the
		 * next start). Resolves once they have stopped.
		 */
		async stop() {
			stopped = true;
			clearTimeout(kickTimer);
			const active = [...running.values()];

			for (const entry of active) {
				entry.controller.abort('shutdown');
			}

			await Promise.allSettled(active.map(entry => entry.promise));
		},

		/** Restart the queue after stop(). */
		start() {
			stopped = false;
			service.kick();
		}
	};

	// ---- Paths --------------------------------------------------------------------------------

	/**
	 * Absolute path of a file inside a title folder. Only the fixed CDN names are allowed,
	 * so the name cannot leave the folder. The folder itself comes from
	 * app.titles.ensureTitleDir() and may be a symlink the operator made (title folders on
	 * another disk); files are opened with O_NOFOLLOW so a symlinked file is never written through.
	 */
	function safePath(dir, name) {
		if (!SAFE_FILE.test(name)) {
			throw new DownloadError(`Refusing to write ${name}`);
		}

		const absolute = path.join(path.resolve(dir), name);

		if (path.dirname(absolute) !== path.resolve(dir)) {
			throw new DownloadError(`Refusing to write ${name} outside the title folder`);
		}

		return absolute;
	}

	// ---- One job ------------------------------------------------------------------------------

	async function runJob(id, signal) {
		const row = getRow(id);

		if (!row) {
			return;
		}

		const job = {
			id,
			platform: row.platform,
			titleId: row.title_id,
			version: row.version,
			includeCetk: Boolean(row.include_cetk),
			includeIdbe: Boolean(row.include_idbe),
			previous: new Map(parseJson(row.files, []).filter(entry => entry && entry.name).map(entry => [entry.name, entry])),
			files: [],
			warnings: [],
			titleVersion: row.title_version,
			totalBytes: 0,
			doneBytes: 0,
			lastFlush: 0,
			source: service.sourceFor(row.platform)
		};

		log('info', `Job ${id}: downloading ${job.platform} ${job.titleId}${job.version !== null ? ` v${job.version}` : ''} (source ${job.source})`);

		try {
			await processJob(job, signal);
			finish(job, 'done', null);
			log('success', `Job ${id}: ${job.platform} ${job.titleId} v${job.titleVersion} is complete (${job.files.filter(file => file.status === 'done').length} file(s) downloaded)`);
		} catch (error) {
			const cancelled = error instanceof CancelledError || signal.aborted;

			if (cancelled && signal.reason === 'shutdown') {
				finish(job, 'queued', null);
			} else if (cancelled) {
				finish(job, 'cancelled', 'Cancelled by an administrator; partial files are kept, so a retry continues where it stopped');
			} else {
				finish(job, 'failed', error.message);
				log('warn', `Job ${id}: ${job.platform} ${job.titleId} failed: ${error.message}`);
			}
		}
	}

	function finish(job, status, error) {
		for (const entry of job.files) {
			if (entry.status === 'downloading') {
				entry.status = status === 'failed' ? 'failed' : 'pending';
			}
		}

		recount(job);

		try {
			const now = Date.now();
			db.run(`UPDATE download_jobs SET status = :status, error = :error, files = :files, warnings = :warnings,
				total_bytes = :total, done_bytes = :done, title_version = :titleVersion,
				finished_at = :finished, started_at = CASE WHEN :status = 'queued' THEN NULL ELSE started_at END, updated_at = :now
				WHERE id = :id`, {
				id: job.id,
				status,
				error,
				files: JSON.stringify(job.files),
				warnings: JSON.stringify(job.warnings),
				total: job.totalBytes,
				done: job.doneBytes,
				titleVersion: job.titleVersion,
				finished: status === 'queued' ? null : Date.now(),
				now
			});
		} catch (dbError) {
			log('error', `Job ${job.id}: could not record its result: ${dbError.message}`);
		}
	}

	function recount(job) {
		let total = 0;
		let done = 0;

		for (const entry of job.files) {
			const size = Number(entry.size) || 0;
			total += size;

			if (entry.status === 'done' || entry.status === 'present') {
				done += size;
			} else {
				done += Math.min(size, Number(entry.done) || 0);
			}
		}

		job.totalBytes = total;
		job.doneBytes = done;
	}

	/** Save progress to the database (at most once a second unless forced). */
	function flush(job, force = false) {
		const now = Date.now();

		if (!force && now - job.lastFlush < PROGRESS_INTERVAL_MS) {
			return;
		}

		job.lastFlush = now;
		recount(job);

		try {
			db.run(`UPDATE download_jobs SET files = :files, warnings = :warnings, total_bytes = :total, done_bytes = :done,
				title_version = :titleVersion, source = :source, updated_at = :now WHERE id = :id`, {
				id: job.id,
				source: job.source,
				files: JSON.stringify(job.files),
				warnings: JSON.stringify(job.warnings),
				total: job.totalBytes,
				done: job.doneBytes,
				titleVersion: job.titleVersion,
				now
			});
		} catch (error) {
			log('warn', `Job ${job.id}: could not save progress: ${error.message}`);
		}
	}

	function addEntry(job, entry) {
		const previous = job.previous.get(entry.name);
		const full = { done: 0, downloaded: Boolean(previous && previous.downloaded), message: null, ...entry };

		job.files.push(full);

		return full;
	}

	function warn(job, message) {
		job.warnings.push(message);
		log('warn', `Job ${job.id}: ${message}`);
	}

	function requestOptions(signal, extraHeaders = {}) {
		const userAgent = String(settings.get('downloader.userAgent') || '').trim();
		const headers = { [MIRROR_HEADER]: '1', ...extraHeaders };

		if (userAgent) {
			headers['User-Agent'] = userAgent;
		}

		return { timeoutMs: numberSetting('downloader.timeoutSeconds', 5, 3600, 60) * 1000, signal, headers };
	}

	/** Run fn with retries for transient failures (backoff 1 s, 2 s, 4 s...). */
	async function withRetries(signal, what, fn) {
		const retries = numberSetting('downloader.retries', 0, 10, 3);

		for (let attempt = 0; ; attempt++) {
			try {
				return await fn(attempt);
			} catch (error) {
				if (signal.aborted) {
					throw new CancelledError(signal.reason);
				}

				if (attempt >= retries || !isTransient(error)) {
					throw error;
				}

				log('warn', `${what}: ${error.message}; retrying (${attempt + 1}/${retries})`);
				await sleep(Math.min(30000, 1000 * (2 ** attempt)), signal);
			}
		}
	}

	async function fetchSmall(signal, url, maxBytes) {
		try {
			return await upstream.getBuffer(app, url, { ...requestOptions(signal), maxBytes });
		} catch (error) {
			if (signal.aborted) {
				throw new CancelledError(signal.reason);
			}

			throw error;
		}
	}

	async function processJob(job, signal) {
		const { platform, titleId } = job;

		if (!isPlatform(platform) || normalizeTitleId(titleId) !== titleId || platformForTitleId(titleId) !== platform) {
			throw new Error(`Invalid title ${platform} ${titleId}`);
		}

		if (job.source === 'ccs-https') {
			const cert = service.describeClientCert();

			if (!cert.configured || cert.error) {
				throw new Error(`The ccs-https source needs a console client certificate: ${cert.configured ? cert.error : 'set upstream.clientCertFile to a PEM file (certificate + private key) in the data folder'}. Switch to the "cdn" source to download without one.`);
			}
		}

		const base = `${service.baseUrl(platform, titleId)}/${titleId}`;
		const dir = titles.ensureTitleDir(platform, titleId);

		// ---- TMD
		const tmdName = job.version === null ? 'tmd' : `tmd.${job.version}`;
		const tmdUrl = `${base}/${tmdName}`;
		let tmdResponse;

		try {
			tmdResponse = await withRetries(signal, `${titleId}/${tmdName}`, async () => {
				const response = await fetchSmall(signal, tmdUrl, MAX_TMD_BYTES);

				if (response.status >= 500 || response.status === 408 || response.status === 429) {
					throw new upstream.UpstreamError(`${tmdUrl} answered HTTP ${response.status}`, response.status);
				}

				return response;
			});
		} catch (error) {
			if (error instanceof CancelledError) {
				throw error;
			}

			throw new Error(describeHttpError(error, `Could not download the TMD from ${tmdUrl}`));
		}

		// Format inferred: Nintendo's CDN (Akamai / S3 behind it) answers 404 or 403 for files it does not have
		if (tmdResponse.status === 404 || tmdResponse.status === 403) {
			throw new Error(`The CDN has no TMD for ${titleId}${job.version !== null ? ` version ${job.version}` : ''} (${tmdUrl} answered HTTP ${tmdResponse.status}). Check the title ID${job.version !== null ? ' and version' : ''}.`);
		}

		if (tmdResponse.status !== 200) {
			throw new Error(`${tmdUrl} answered HTTP ${tmdResponse.status}`);
		}

		const tmdBuffer = tmdResponse.body;
		let tmd;

		try {
			tmd = parseTmd(tmdBuffer, { platform });
		} catch (error) {
			throw new Error(`${tmdUrl} did not return a valid TMD: ${error.message}`);
		}

		if (tmd.titleId !== titleId) {
			throw new Error(`The TMD from ${tmdUrl} is for title ${tmd.titleId}, not ${titleId}`);
		}

		if (job.version !== null && tmd.titleVersion !== job.version) {
			throw new Error(`The TMD from ${tmdUrl} is for version ${tmd.titleVersion}, not ${job.version}`);
		}

		job.titleVersion = tmd.titleVersion;

		// ---- File list (TMD first, then every content with its .h3, then the optional extras)
		const versionedTmd = addEntry(job, { name: `tmd.${tmd.titleVersion}`, kind: 'tmd', size: tmdBuffer.length, status: 'pending' });
		const latestTmd = addEntry(job, { name: 'title.tmd', kind: 'tmd', size: tmdBuffer.length, status: 'pending' });
		const contentEntries = [];

		for (const content of tmd.contents) {
			const appEntry = addEntry(job, { name: `${content.file}.app`, kind: 'app', size: content.size, status: 'pending', contentId: content.file, index: content.index });
			const h3 = content.hasH3 ? addEntry(job, { name: `${content.file}.h3`, kind: 'h3', size: expectedH3Size(content.size), status: 'pending', contentId: content.file }) : null;

			contentEntries.push({ content, app: appEntry, h3 });
		}

		const cetkEntry = job.includeCetk ? addEntry(job, { name: 'cetk', kind: 'cetk', size: null, status: 'pending' }) : null;
		const idbeEntry = job.includeIdbe ? addEntry(job, { name: 'icon data (IDBE)', kind: 'idbe', size: null, status: 'pending' }) : null;

		// Mark what is already complete on disk (resume) before checking free space
		for (const { content, app: entry, h3 } of contentEntries) {
			const existing = existingContentFile(dir, content.file);

			if (existing && acceptedSizes(content.size).has(fileSize(existing))) {
				entry.status = 'present';
			}

			if (h3) {
				const existingH3 = existingFile(dir, `${content.file}.h3`);

				if (existingH3 && h3Matches(existingH3, content)) {
					h3.status = 'present';
					h3.size = fileSize(existingH3);
				}
			}
		}

		flush(job, true);
		checkFreeSpace(job, dir);

		// ---- Contents (one after another)
		for (const { content, app: entry, h3 } of contentEntries) {
			if (entry.status !== 'present') {
				await downloadContent(job, signal, dir, `${base}/${content.file}`, entry, content);
			}

			if (h3 && h3.status !== 'present') {
				await downloadH3(job, signal, dir, `${base}/${content.file}.h3`, h3, content);
			}
		}

		// ---- TMD files: written last, so consoles never get a TMD whose contents are still missing
		const versionedPath = safePath(dir, versionedTmd.name);
		writeAtomic(versionedPath, tmdBuffer);
		versionedTmd.status = 'done';
		versionedTmd.downloaded = true;

		const current = titles.readTmd(platform, titleId);

		if (job.version === null || !current || current.titleVersion <= tmd.titleVersion) {
			// title.tmd is the "latest" TMD the CDN serves for plain "tmd" requests
			const existingLatest = existingFile(dir, 'title.tmd');
			writeAtomic(existingLatest || safePath(dir, 'title.tmd'), tmdBuffer);
			latestTmd.status = 'done';
			latestTmd.downloaded = true;
		} else {
			latestTmd.status = 'skipped';
			latestTmd.size = 0;
			latestTmd.message = `title.tmd stays at the newer version ${current.titleVersion}`;
		}

		flush(job, true);

		// ---- Common ticket (only if the CDN publishes one)
		if (cetkEntry) {
			await fetchCetk(job, signal, dir, `${base}/cetk`, cetkEntry);
			flush(job, true);
		}

		// ---- Title database (titles/CDN area; optional)
		const titleDb = app.services.titleDb;

		if (titleDb && typeof titleDb.upsertFromDisk === 'function') {
			try {
				await titleDb.upsertFromDisk(platform, titleId);
			} catch (error) {
				warn(job, `Title database not updated: ${error.message}`);
			}
		}

		// ---- Icon data (IDBE area; optional)
		if (idbeEntry) {
			await mirrorIcon(job, signal, idbeEntry);
		}

		flush(job, true);
	}

	/**
	 * An existing file in the title folder, matched case-insensitively (as the CDN router
	 * does), or null. Refuses entries that lead outside the folder (symlinks).
	 */
	function existingFile(dir, name) {
		const entry = titles.findEntry(dir, name);

		if (!entry) {
			return null;
		}

		// entry comes from readdir (no separators); the folder may be an operator symlink
		const file = path.join(path.resolve(dir), entry);

		if (path.dirname(file) !== path.resolve(dir)) {
			throw new DownloadError(`Refusing to use ${entry} outside the title folder`);
		}

		return fileSize(file) !== null ? file : null;
	}

	/** An existing content file: "<id>.app" or "<id>" (both forms are served by the CDN router). */
	function existingContentFile(dir, contentFile) {
		return existingFile(dir, `${contentFile}.app`) || existingFile(dir, contentFile);
	}

	/**
	 * Format inferred: for hashed Wii U contents the TMD's hash field holds the SHA-1 of the
	 * .h3 file (zero-padded to 32 bytes), so the .h3 can be checked without decrypting anything.
	 */
	function h3Matches(file, content) {
		try {
			return fileSize(file) <= MAX_H3_BYTES && sha1File(file) === content.hash.substring(0, SHA1_SIZE * 2);
		} catch {
			return false;
		}
	}

	function checkFreeSpace(job, dir) {
		let needed = 0;

		for (const entry of job.files) {
			if (entry.kind === 'app' && entry.status !== 'present') {
				const partial = fileSize(`${safePath(dir, entry.name)}.part`) || 0;
				needed += Math.max(0, entry.size - partial);
			}
		}

		let free = null;

		try {
			const stats = fs.statfsSync(dir);
			free = Number(stats.bavail) * Number(stats.bsize);
		} catch {
			return;
		}

		if (needed > 0 && free !== null && free < needed) {
			throw new Error(`Not enough free space in the titles folder: ${formatBytes(needed)} needed, ${formatBytes(free)} free`);
		}
	}

	function formatBytes(bytes) {
		const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
		let value = bytes;
		let index = 0;

		while (value >= 1024 && index < units.length - 1) {
			value /= 1024;
			index++;
		}

		return `${index ? value.toFixed(1) : value} ${units[index]}`;
	}

	async function downloadContent(job, signal, dir, url, entry, content) {
		const target = safePath(dir, entry.name);
		const accepted = acceptedSizes(content.size);
		const maxSize = Math.max(...accepted);

		entry.status = 'downloading';
		entry.message = null;
		flush(job, true);

		try {
			await withRetries(signal, `${job.titleId}/${content.file}`, () => fetchToFile(job, signal, url, target, entry, maxSize, size => accepted.has(size)));
		} catch (error) {
			if (error instanceof CancelledError) {
				throw error;
			}

			Object.assign(entry, { status: 'failed', message: error.message });

			if (error.status === 404 || error.status === 403) {
				throw new Error(`Content ${content.file} is not on the CDN (${url} answered HTTP ${error.status}); the title cannot be mirrored completely`);
			}

			throw new Error(describeHttpError(error, `Content ${content.file} failed`));
		}

		const size = fileSize(target);

		if (!accepted.has(size)) {
			fs.rmSync(target, { force: true });
			Object.assign(entry, { status: 'failed', message: `size ${size}, TMD says ${content.size}` });
			throw new Error(`Content ${content.file} has the wrong size: ${size} bytes, the TMD says ${content.size}`);
		}

		Object.assign(entry, { status: 'done', done: entry.size, downloaded: true });
		flush(job, true);
	}

	async function downloadH3(job, signal, dir, url, entry, content) {
		const target = safePath(dir, entry.name);

		entry.status = 'downloading';
		flush(job, true);

		try {
			await withRetries(signal, `${job.titleId}/${content.file}.h3`, () => fetchToFile(job, signal, url, target, entry, MAX_H3_BYTES, () => false));
		} catch (error) {
			if (error instanceof CancelledError) {
				throw error;
			}

			Object.assign(entry, { status: 'failed', message: error.message });

			if (error.status === 404 || error.status === 403) {
				throw new Error(`Hash file ${content.file}.h3 is not on the CDN (${url} answered HTTP ${error.status})`);
			}

			throw new Error(describeHttpError(error, `Hash file ${content.file}.h3 failed`));
		}

		const size = fileSize(target);
		const matches = h3Matches(target, content);

		// A mismatch is not fatal: the check relies on an inferred format detail (see h3Matches)
		Object.assign(entry, { size, done: size, status: 'done', downloaded: true, message: matches ? null : 'SHA-1 does not match the TMD' });

		if (!matches) {
			warn(job, `${content.file}.h3 does not match the hash in the TMD (the console will verify it when installing)`);
		}

		flush(job, true);
	}

	/**
	 * Stream a URL into <target>.part and rename it to <target> when complete.
	 * An existing .part file is continued with an HTTP Range request; it is kept when the
	 * transfer is interrupted (network error, cancel, shutdown) so a retry can resume.
	 * isCompleteSize(size) says whether a leftover .part of that size is already the whole file.
	 */
	async function fetchToFile(job, signal, url, target, entry, maxSize, isCompleteSize) {
		const partial = `${target}.part`;
		let offset = fileSize(partial) || 0;

		if (offset > maxSize) {
			fs.rmSync(partial, { force: true });
			offset = 0;
		}

		const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
		let response;

		try {
			response = await upstream.get(app, url, requestOptions(signal, headers));
		} catch (error) {
			if (signal.aborted) {
				throw new CancelledError(signal.reason);
			}

			throw error;
		}

		const status = response.statusCode;

		if (status === 416 && offset > 0) {
			// Nothing after the partial file: it is either complete or not a prefix of this file
			response.resume();

			if (isCompleteSize(offset)) {
				fs.renameSync(partial, target);
				entry.done = offset;
				return offset;
			}

			fs.rmSync(partial, { force: true });
			throw new upstream.UpstreamError(`${url}: the partial download did not match; starting again`, 502);
		}

		if (status !== 200 && status !== 206) {
			response.resume();
			throw new upstream.UpstreamError(`${url} answered HTTP ${status}`, status);
		}

		let append = false;

		if (status === 206) {
			const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(response.headers['content-range'] || ''));

			if (!range || Number(range[1]) !== offset) {
				response.resume();
				fs.rmSync(partial, { force: true });
				throw new upstream.UpstreamError(`${url} answered with an unexpected range; starting again`, 502);
			}

			append = true;
		} else {
			// The server ignored the Range header: start from the beginning
			offset = 0;
		}

		const length = response.headers['content-length'] !== undefined ? Number(response.headers['content-length']) : NaN;
		const expectedEnd = Number.isFinite(length) ? offset + length : null;

		if (expectedEnd !== null && expectedEnd > maxSize) {
			response.resume();
			throw new upstream.UpstreamError(`${url} is ${expectedEnd} bytes, more than the ${maxSize} bytes expected`, 400);
		}

		let received = offset;
		let tooLarge = false;
		entry.done = offset;

		const counter = new Transform({
			transform(chunk, encoding, callback) {
				received += chunk.length;

				if (received > maxSize) {
					tooLarge = true;
					callback(new upstream.UpstreamError(`${url} sent more than the ${maxSize} bytes expected`, 400));
					return;
				}

				entry.done = received;
				flush(job);
				callback(null, chunk);
			}
		});

		try {
			await pipeline(response, counter, fs.createWriteStream(partial, { flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | (append ? fs.constants.O_APPEND : fs.constants.O_TRUNC) }));
		} catch (error) {
			if (tooLarge) {
				fs.rmSync(partial, { force: true });
				throw error;
			}

			if (signal.aborted) {
				throw new CancelledError(signal.reason);
			}

			throw new upstream.UpstreamError(`${url}: the connection was interrupted after ${received} bytes (${error.message})`, 502);
		}

		if (expectedEnd !== null && received !== expectedEnd) {
			throw new upstream.UpstreamError(`${url}: incomplete download (${received} of ${expectedEnd} bytes)`, 502);
		}

		fs.renameSync(partial, target);

		return received;
	}

	async function fetchCetk(job, signal, dir, url, entry) {
		entry.status = 'downloading';
		flush(job, true);

		let response;

		try {
			response = await withRetries(signal, `${job.titleId}/cetk`, async () => {
				const result = await fetchSmall(signal, url, MAX_CETK_BYTES);

				if (result.status >= 500 || result.status === 408 || result.status === 429) {
					throw new upstream.UpstreamError(`${url} answered HTTP ${result.status}`, result.status);
				}

				return result;
			});
		} catch (error) {
			if (error instanceof CancelledError) {
				throw error;
			}

			// The cetk is optional: the job still succeeds
			entry.status = 'failed';
			entry.message = error.message;
			warn(job, describeHttpError(error, 'Could not download the cetk'));
			return;
		}

		// Format inferred: as for the TMD, the CDN answers 404 (or 403) when it publishes no cetk
		if (response.status === 404 || response.status === 403) {
			entry.status = 'missing';
			entry.message = 'Not published (normal for paid titles): consoles need their own ticket in the ticket library';
			return;
		}

		if (response.status !== 200) {
			entry.status = 'failed';
			entry.message = `HTTP ${response.status}`;
			warn(job, `The cetk request answered HTTP ${response.status}`);
			return;
		}

		let info;

		try {
			info = parseTicket(response.body);
		} catch (error) {
			entry.status = 'failed';
			entry.message = `not a ticket (${error.message})`;
			warn(job, `The CDN's cetk for ${job.titleId} is not a valid ticket: ${error.message}`);
			return;
		}

		if (info.titleId !== job.titleId || info.kind !== 'common') {
			entry.status = 'failed';
			entry.message = info.titleId !== job.titleId ? `ticket is for ${info.titleId}` : 'not a common ticket';
			warn(job, `Ignored the cetk: it is ${info.titleId !== job.titleId ? `for title ${info.titleId}` : `a personal ticket (console ${info.consoleIdHex})`}, not a common ticket for ${job.titleId}`);
			return;
		}

		// Stored exactly as the CDN served it (ticket + certificate chain)
		writeAtomic(existingFile(dir, 'cetk') || safePath(dir, 'cetk'), response.body);
		entry.size = response.body.length;
		entry.done = response.body.length;
		entry.status = 'done';
		entry.downloaded = true;

		const tickets = app.services.tickets;

		if (tickets && typeof tickets.importTicket === 'function') {
			try {
				const { ticket, created } = tickets.importTicket(response.body, { platform: job.platform, source: 'cdn' });
				entry.message = created ? `common ticket ${ticket.ticket_id} added to the ticket library` : `common ticket ${ticket.ticket_id} was already in the ticket library`;
			} catch (error) {
				warn(job, `The cetk was saved but not added to the ticket library: ${error.message}`);
			}
		}
	}

	async function mirrorIcon(job, signal, entry) {
		const idbe = app.services.idbe;
		const target = iconTitleId(job.platform, job.titleId);

		if (!idbe || typeof idbe.mirror !== 'function') {
			entry.status = 'skipped';
			entry.message = 'The icon (IDBE) service is not available';
			warn(job, entry.message);
			return;
		}

		if (!target) {
			entry.status = 'skipped';
			entry.message = 'System titles have no icon data';
			return;
		}

		if (signal.aborted) {
			throw new CancelledError(signal.reason);
		}

		entry.status = 'downloading';
		flush(job, true);

		try {
			const stored = await idbe.mirror(job.platform, target);
			entry.status = 'done';
			entry.size = stored && Number.isFinite(stored.size) ? stored.size : null;
			entry.done = entry.size || 0;
			entry.message = target === job.titleId ? null : `icon of the base title ${target}`;
		} catch (error) {
			entry.status = error && error.code === 'not-found' ? 'missing' : 'failed';
			entry.message = error.message;
			warn(job, `Icon data not mirrored: ${error.message}`);
		}
	}

	// ---- Startup ------------------------------------------------------------------------------

	try {
		// Jobs that were running when the server stopped continue (their partial files resume)
		const requeued = db.run('UPDATE download_jobs SET status = \'queued\', started_at = NULL, updated_at = ? WHERE status = \'running\'', [Date.now()]).changes;

		if (requeued) {
			log('info', `Queued ${requeued} interrupted download job(s) again`);
		}
	} catch (error) {
		log('warn', `Could not recover interrupted download jobs: ${error.message}`);
	}

	kickTimer = setTimeout(() => service.kick(), 0);
	kickTimer.unref();

	return service;
}

module.exports = {
	create,
	publicJob,
	parseTitleIdList,
	acceptedSizes,
	expectedH3Size,
	iconTitleId,
	DownloadError,
	SOURCES,
	DEFAULT_BASES,
	MIRROR_HEADER
};
