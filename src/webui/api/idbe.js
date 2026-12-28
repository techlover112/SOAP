// Admin API for IDBE icon files (titles/<platform>/idbe/*.idbe), the icon editor
// and downloads from the upstream IDBE servers (Nintendo's by default).
// Mounted under <prefix>/api/idbe/... behind login + CSRF.
//
//   GET    /idbe?platform=                         stored icons { items, total }
//   GET    /idbe/config                            languages, key types, sizes, URLs, settings
//   PUT    /idbe/settings                          change idbe.* settings
//   POST   /idbe/parse?platform=                   decode an uploaded .idbe (octet-stream) without storing it
//   POST   /idbe/build                             build (and store) a file from JSON (editor)
//   POST   /idbe/mirror                            batch download { titleIds | text | all } -> job
//   GET    /idbe/jobs, /idbe/jobs/:id              batch progress; POST /idbe/jobs/:id/cancel
//   GET    /idbe/:platform/:titleId?version=       full decode (every language, icon RGBA; &raw=1 adds the file)
//   GET    /idbe/:platform/:titleId/icon.png       decoded icon (?size=small for the 3DS 24x24 one)
//   GET    /idbe/:platform/:titleId/download       the .idbe file
//   PUT    /idbe/:platform/:titleId?version=       upload a raw .idbe (validated)
//   POST   /idbe/:platform/:titleId/mirror         download one icon { version, store }
//   POST   /idbe/:platform/:titleId/apply-names    copy names to the title database
//   DELETE /idbe/:platform/:titleId?version=
//
// An update or DLC title ID stands for its base title, whose icon it uses. Only DELETE takes the
// ID literally, so deleting "the update's icon" never removes the game's.

const { HttpError, badRequest, notFound, optionalBool } = require('../http');
const { PLATFORMS, PLATFORM_IDS, isPlatform, normalizeTitleId } = require('../../lib/platforms');
const png = require('../../lib/png');

const MAX_IDBE_BYTES = 1024 * 1024;
const MAX_ICON_SIDE = 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function platformParam(value) {
	if (!isPlatform(value)) {
		throw badRequest('platform must be wup or ctr');
	}

	return value;
}

function titleIdParam(value) {
	const id = normalizeTitleId(value);

	if (!id) {
		throw badRequest('Title ID must be 16 hex digits');
	}

	return id;
}

/** Optional storage version from a query string or body (decimal, 0..2^32-1); null when absent. */
function versionParam(value) {
	if (value === undefined || value === null || value === '') {
		return null;
	}

	const text = String(value).trim();

	if (!/^\d{1,10}$/.test(text) || Number(text) > 0xFFFFFFFF) {
		throw badRequest('version must be an integer between 0 and 4294967295');
	}

	return Number(text);
}

/** Decode a base64 field (an optional data: URL prefix is accepted). */
function base64Field(body, key, { maxBytes }) {
	const value = body[key];

	if (value === undefined || value === null || value === '') {
		return null;
	}

	if (typeof value !== 'string') {
		throw badRequest(`${key} must be a base64 string`);
	}

	const clean = value.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');

	if (!BASE64_PATTERN.test(clean) || clean.length % 4 === 1) {
		throw badRequest(`${key} is not valid base64`);
	}

	const buffer = Buffer.from(clean, 'base64');

	if (buffer.length > maxBytes) {
		throw badRequest(`${key} is too large`);
	}

	return buffer;
}

/** Read a raw request body into a Buffer (small files only). */
function readBody(request, maxBytes) {
	return new Promise((resolve, reject) => {
		const declared = Number(request.get('content-length'));

		if (declared > maxBytes) {
			reject(new HttpError(413, `The file is too large (at most ${maxBytes} bytes)`));
			request.resume();
			return;
		}

		const chunks = [];
		let size = 0;
		let failed = false;

		request.on('data', chunk => {
			if (failed) {
				return;
			}

			size += chunk.length;

			if (size > maxBytes) {
				failed = true;
				reject(new HttpError(413, `The file is too large (at most ${maxBytes} bytes)`));
				return;
			}

			chunks.push(chunk);
		});
		request.on('end', () => {
			if (!failed) {
				resolve(Buffer.concat(chunks));
			}
		});
		request.on('error', reject);
	});
}

function requireOctetStream(request) {
	if (!request.is('application/octet-stream')) {
		throw badRequest('Send the .idbe file as Content-Type: application/octet-stream');
	}
}

function imageJson(image) {
	return image ? { width: image.width, height: image.height, rgba: image.data.toString('base64') } : null;
}

/** Full JSON view of a parse result. */
function detailJson(parsed, extra = {}) {
	return {
		platform: parsed.platform,
		titleId: parsed.titleId,
		version: parsed.version,
		keyType: parsed.keyType,
		formatVersion: parsed.formatVersion,
		size: parsed.size,
		hash: parsed.hash,
		hashOk: parsed.hashOk,
		header: parsed.header,
		trailing: parsed.trailing,
		names: parsed.names,
		icon: imageJson(parsed.icon),
		smallIcon: imageJson(parsed.smallIcon),
		iconError: parsed.iconError,
		tga: parsed.tga || null,
		...extra
	};
}

/** IdbeError (from the service) -> HTTP error the admin can read, including upstream (502) failures. */
function sendServiceError(response, error) {
	if (error && error.status && error.status >= 400 && error.status < 600 && error.code) {
		response.status(error.status).json({ error: error.message, code: error.code });
		return true;
	}

	return false;
}

/** Title IDs from an array or from pasted text (any 16-hex-digit tokens, one per line or separated by spaces/commas). */
function titleIdsFromBody(body) {
	if (Array.isArray(body.titleIds)) {
		return body.titleIds.map(value => String(value));
	}

	const text = typeof body.titleIds === 'string' ? body.titleIds : typeof body.text === 'string' ? body.text : null;

	if (text === null) {
		return null;
	}

	if (text.length > 1024 * 1024) {
		throw badRequest('The list is too long');
	}

	return [...text.matchAll(/(?:^|[^0-9A-Za-z])(?:0x)?([0-9A-Fa-f]{16})(?![0-9A-Za-z])/g)].map(match => match[1]);
}

/** Icon input of POST /idbe/build: raw RGBA (from the editor's canvas) or a PNG. */
function iconFromBody(body, prefix, label) {
	const rgba = base64Field(body, `${prefix}Rgba`, { maxBytes: MAX_ICON_SIDE * MAX_ICON_SIDE * 4 });

	if (rgba) {
		const width = Number(body[`${prefix}Width`]);
		const height = Number(body[`${prefix}Height`]);

		if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_ICON_SIDE || height > MAX_ICON_SIDE) {
			throw badRequest(`${prefix}Width and ${prefix}Height must be between 1 and ${MAX_ICON_SIDE}`);
		}

		if (rgba.length !== width * height * 4) {
			throw badRequest(`${label} RGBA data must be ${width * height * 4} bytes for ${width}x${height}, got ${rgba.length}`);
		}

		return { width, height, data: rgba };
	}

	const pngData = base64Field(body, `${prefix}Png`, { maxBytes: 16 * 1024 * 1024 });

	if (pngData) {
		try {
			return png.decodePng(pngData);
		} catch (error) {
			throw badRequest(`${label}: ${error.message}`);
		}
	}

	return null;
}

function namesFromBody(body) {
	if (body.names === undefined || body.names === null) {
		return [];
	}

	if (!Array.isArray(body.names) || body.names.length > 16) {
		throw badRequest('names must be an array of at most 16 { language, shortName, longName, publisher } entries');
	}

	return body.names.map(entry => {
		if (!entry || typeof entry !== 'object') {
			throw badRequest('names entries must be objects');
		}

		const clean = { language: entry.language };

		for (const key of ['shortName', 'longName', 'publisher']) {
			if (entry[key] !== undefined && entry[key] !== null && typeof entry[key] !== 'string') {
				throw badRequest(`names[].${key} must be a string`);
			}

			clean[key] = entry[key];
		}

		return clean;
	});
}

function idbeSettings(app) {
	return app.settings.list().filter(entry => entry.key.startsWith('idbe.'));
}

module.exports = function register(router, app) {
	const idbe = () => {
		const service = app.services.idbe;

		if (!service) {
			throw new HttpError(503, 'The IDBE service is not available');
		}

		return service;
	};

	const summaryFor = (platform, titleId, version) => {
		const file = idbe().filePath(platform, titleId, version);

		return idbe().list(platform).find(item => item.file === app.titles.relative(file)) || null;
	};

	const parseStored = (platform, titleId, version, options) => {
		const buffer = idbe().read(platform, titleId, version);

		if (!buffer) {
			throw notFound(`No icon stored for ${titleId}${version !== null ? ` version ${version}` : ''}`);
		}

		return idbe().parse(buffer, platform, options);
	};

	/** :titleId of a stored icon, mapped to the base title for updates and DLC. */
	const storedIdParam = (platform, value, version) => idbe().storedTitleId(platform, titleIdParam(value), version);

	// ---- Listing and configuration ----------------------------------------------------------

	router.get('/idbe', (request, response) => {
		const platform = request.query.platform ? platformParam(request.query.platform) : null;
		const search = typeof request.query.search === 'string' ? request.query.search.trim().toLowerCase() : '';
		let items = idbe().list(platform);

		if (search) {
			items = items.filter(item => [item.titleId, item.names.shortName, item.names.longName, item.publisher]
				.some(value => value && value.toLowerCase().includes(search)));
		}

		response.json({ items, total: items.length });
	});

	router.get('/idbe/config', (request, response) => {
		const service = idbe();
		const domains = app.services.domains;

		response.json({
			languages: service.LANGUAGES,
			keyTypes: service.KEY_TYPES,
			platforms: PLATFORM_IDS.map(platform => {
				const layout = service.LAYOUTS[platform];
				let upstream = null;

				try {
					upstream = service.upstreamBase(platform);
				} catch {
					upstream = null;
				}

				return {
					platform,
					name: PLATFORMS[platform].name,
					icon: { width: layout.icon.width, height: layout.icon.height },
					smallIcon: layout.small ? { width: layout.small.width, height: layout.small.height } : null,
					fileSize: 2 + layout.dataSize,
					publicUrl: domains ? domains.url(platform, 'idbe', '/icondata/<id>/<TITLEID>.idbe') : null,
					upstream
				};
			}),
			settings: idbeSettings(app)
		});
	});

	router.put('/idbe/settings', (request, response) => {
		const body = request.body;

		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw badRequest('Send an object of { "idbe.key": value }');
		}

		const allowed = new Set(idbeSettings(app).map(entry => entry.key));
		const entries = Object.entries(body);

		if (!entries.length) {
			throw badRequest('Nothing to change');
		}

		for (const [key, value] of entries) {
			if (!allowed.has(key)) {
				throw badRequest(`Unknown or non-IDBE setting: ${key}`);
			}

			if ((key === 'idbe.upstreamWup' || key === 'idbe.upstreamCtr') && !/^https?:\/\/[^/\s]+[^\s]*$/i.test(String(value || '').trim())) {
				throw badRequest(`${key} must be an http:// or https:// URL`);
			}

			if (key === 'idbe.batchConcurrency' && !(Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 8)) {
				throw badRequest('idbe.batchConcurrency must be between 1 and 8');
			}

			if (key === 'idbe.upstreamTimeoutSeconds' && !(Number(value) >= 1 && Number(value) <= 600)) {
				throw badRequest('idbe.upstreamTimeoutSeconds must be between 1 and 600');
			}
		}

		try {
			app.db.transaction(() => {
				for (const [key, value] of entries) {
					app.settings.set(key, typeof value === 'string' ? value.trim() : value);
				}
			});
		} catch (error) {
			throw badRequest(error.message);
		}

		app.logger.info(`[WEBUI] ${request.admin.username} changed IDBE settings: ${entries.map(([key]) => key).join(', ')}`);
		response.json({ settings: idbeSettings(app) });
	});

	// ---- Editor helpers ---------------------------------------------------------------------

	router.post('/idbe/parse', async (request, response) => {
		requireOctetStream(request);
		const platform = request.query.platform ? platformParam(request.query.platform) : null;
		const buffer = await readBody(request, MAX_IDBE_BYTES);
		let parsed;

		try {
			parsed = idbe().parse(buffer, platform);
		} catch (error) {
			throw badRequest(`Not a valid IDBE file: ${error.message}`);
		}

		response.json(detailJson(parsed));
	});

	router.post('/idbe/build', (request, response) => {
		const body = request.body || {};
		const platform = platformParam(body.platform);
		const baseFile = base64Field(body, 'baseFile', { maxBytes: MAX_IDBE_BYTES });
		const store = body.store === undefined ? true : optionalBool(body, 'store');
		const storeVersion = versionParam(body.storeVersion);
		const icon = iconFromBody(body, 'icon', 'Icon');
		const smallIcon = iconFromBody(body, 'smallIcon', 'Small icon');
		const titleId = body.titleId === undefined || body.titleId === null || body.titleId === ''
			? null : idbe().iconTitleId(platform, titleIdParam(body.titleId));

		if (!titleId && !baseFile) {
			throw badRequest('titleId is required');
		}

		if (body.fit !== undefined && !['fit', 'fill', 'stretch'].includes(body.fit)) {
			throw badRequest('fit must be fit, fill or stretch');
		}

		if (body.keyType !== undefined && body.keyType !== null && body.keyType !== '' && !idbe().KEY_TYPES.includes(Number(body.keyType))) {
			throw badRequest('keyType must be 0, 1, 2 or 3');
		}

		let file;

		try {
			file = idbe().build(platform, {
				titleId,
				version: body.version,
				keyType: body.keyType === undefined || body.keyType === null || body.keyType === '' ? undefined : Number(body.keyType),
				names: namesFromBody(body),
				icon,
				smallIcon,
				fit: body.fit,
				background: body.background,
				base: baseFile
			});
		} catch (error) {
			throw badRequest(error.message);
		}

		const parsed = idbe().parse(file, platform, { icons: false });
		let stored = null;

		if (store) {
			stored = idbe().store(platform, parsed.titleId, storeVersion, file);
			app.logger.info(`[WEBUI] ${request.admin.username} saved IDBE ${platform} ${stored.file}`);
		}

		response.json({
			stored: stored ? { file: stored.file, size: stored.size, titleId: stored.titleId, version: stored.version } : null,
			item: stored ? summaryFor(platform, stored.titleId, stored.version) : null,
			titleId: parsed.titleId,
			version: parsed.version,
			keyType: parsed.keyType,
			size: file.length,
			file: !store || optionalBool(body, 'returnFile') ? file.toString('base64') : undefined
		});
	});

	// ---- Batch downloads --------------------------------------------------------------------

	router.post('/idbe/mirror', (request, response) => {
		const body = request.body || {};
		const platform = body.platform ? platformParam(body.platform) : null;
		const all = optionalBool(body, 'all') || false;
		const titleIds = all ? null : titleIdsFromBody(body);

		if (!all && (!titleIds || !titleIds.length)) {
			throw badRequest('Give titleIds (an array or pasted text with 16-digit title IDs) or all: true');
		}

		try {
			const job = idbe().startBatch({
				platform,
				titleIds,
				all,
				skipExisting: body.skipExisting === undefined ? all : optionalBool(body, 'skipExisting'),
				applyNames: optionalBool(body, 'applyNames') || false
			});

			app.logger.info(`[WEBUI] ${request.admin.username} started IDBE batch download ${job.id} (${job.total} title(s))`);
			response.status(202).json({ job });
		} catch (error) {
			if (!sendServiceError(response, error)) {
				throw error;
			}
		}
	});

	router.get('/idbe/jobs', (request, response) => {
		const items = idbe().listJobs();

		response.json({ items, total: items.length });
	});

	router.get('/idbe/jobs/:jobId', (request, response) => {
		const job = idbe().getJob(request.params.jobId);

		if (!job) {
			throw notFound('No such job');
		}

		response.json({ job });
	});

	router.post('/idbe/jobs/:jobId/cancel', (request, response) => {
		const job = idbe().cancelJob(request.params.jobId);

		if (!job) {
			throw notFound('No such job');
		}

		response.json({ job });
	});

	// ---- One title ------------------------------------------------------------------------------

	router.get('/idbe/:platform/:titleId', (request, response) => {
		const platform = platformParam(request.params.platform);
		const version = versionParam(request.query.version);
		const titleId = storedIdParam(platform, request.params.titleId, version);
		const buffer = idbe().read(platform, titleId, version);

		if (!buffer) {
			throw notFound(`No icon stored for ${titleId}${version !== null ? ` version ${version}` : ''}`);
		}

		const summary = summaryFor(platform, titleId, version);

		response.json(detailJson(idbe().parse(buffer, platform), {
			storedVersion: version,
			file: summary ? summary.file : null,
			modifiedAt: summary ? summary.modifiedAt : null,
			// ?raw=1: the file itself (base64), so the editor can send it back as baseFile
			raw: optionalBool(request.query, 'raw') ? buffer.toString('base64') : undefined
		}));
	});

	router.get('/idbe/:platform/:titleId/icon.png', (request, response) => {
		const platform = platformParam(request.params.platform);
		const version = versionParam(request.query.version);
		const titleId = storedIdParam(platform, request.params.titleId, version);
		const parsed = parseStored(platform, titleId, version);
		const image = request.query.size === 'small' ? parsed.smallIcon : parsed.icon;

		if (!image) {
			throw notFound(parsed.iconError ? `The icon could not be decoded: ${parsed.iconError}` : 'This file has no icon of that size');
		}

		response.type('image/png').send(image === parsed.icon ? parsed.iconPng : png.encodePng(image));
	});

	router.get('/idbe/:platform/:titleId/download', (request, response) => {
		const platform = platformParam(request.params.platform);
		const version = versionParam(request.query.version);
		const titleId = storedIdParam(platform, request.params.titleId, version);
		const buffer = idbe().read(platform, titleId, version);

		if (!buffer) {
			throw notFound('No icon stored for this title');
		}

		const name = idbe().fileName(titleId, version);

		response.set('Content-Type', 'application/octet-stream');
		response.set('Content-Disposition', `attachment; filename="${name}"`);
		response.send(buffer);
	});

	router.put('/idbe/:platform/:titleId', async (request, response) => {
		const platform = platformParam(request.params.platform);
		const titleId = idbe().iconTitleId(platform, titleIdParam(request.params.titleId));
		const version = versionParam(request.query.version);

		requireOctetStream(request);

		const buffer = await readBody(request, MAX_IDBE_BYTES);
		let stored;

		try {
			stored = idbe().store(platform, titleId, version, buffer);
		} catch (error) {
			if (error instanceof idbe().IdbeError) {
				throw badRequest(`Not a valid IDBE file for ${titleId}: ${error.message}`);
			}

			throw error;
		}

		app.logger.info(`[WEBUI] ${request.admin.username} uploaded IDBE ${platform} ${stored.file}`);
		response.json({ stored: { file: stored.file, size: stored.size, titleId, version }, item: summaryFor(platform, titleId, version) });
	});

	router.post('/idbe/:platform/:titleId/mirror', async (request, response) => {
		const platform = platformParam(request.params.platform);
		const titleId = idbe().iconTitleId(platform, titleIdParam(request.params.titleId));
		const body = request.body || {};
		const version = versionParam(body.version !== undefined ? body.version : request.query.version);
		const store = body.store === undefined ? true : optionalBool(body, 'store');

		try {
			if (store) {
				const result = await idbe().mirror(platform, titleId, version);

				app.logger.info(`[WEBUI] ${request.admin.username} downloaded IDBE ${platform} ${result.file} from ${result.url}`);
				response.json({
					stored: { file: result.file, size: result.size, titleId, version },
					url: result.url,
					item: summaryFor(platform, titleId, version)
				});
			} else {
				const { buffer, url } = await idbe().fetchUpstream(platform, titleId, version);

				response.json({ url, detail: detailJson(idbe().parse(buffer, platform)), file: buffer.toString('base64') });
			}
		} catch (error) {
			if (!sendServiceError(response, error)) {
				throw error;
			}
		}
	});

	router.post('/idbe/:platform/:titleId/apply-names', (request, response) => {
		const platform = platformParam(request.params.platform);
		const titleId = titleIdParam(request.params.titleId);
		const body = request.body || {};
		const version = versionParam(body.version !== undefined ? body.version : request.query.version);

		try {
			const result = idbe().applyNamesToTitleDb(platform, titleId, { version, overwrite: body.overwrite === undefined ? true : optionalBool(body, 'overwrite') });

			app.logger.info(`[WEBUI] ${request.admin.username} applied IDBE names of ${platform} ${titleId} to the title database`);
			response.json(result);
		} catch (error) {
			if (!sendServiceError(response, error)) {
				throw error;
			}
		}
	});

	router.delete('/idbe/:platform/:titleId', (request, response) => {
		const platform = platformParam(request.params.platform);
		const titleId = titleIdParam(request.params.titleId);
		const version = versionParam(request.query.version);

		if (!idbe().delete(platform, titleId, version)) {
			throw notFound('No icon stored for this title');
		}

		app.logger.info(`[WEBUI] ${request.admin.username} deleted IDBE ${platform} ${idbe().fileName(titleId, version)}`);
		response.json({ deleted: true });
	});
};
