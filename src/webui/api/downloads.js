// Admin API for the CDN downloader (src/services/downloader.js): queue titles to be
// mirrored from Nintendo's content CDN into the titles folder, watch their progress,
// cancel / retry / delete jobs, and change the downloader's settings.
// Mounted under <prefix>/api behind login + CSRF.
//
//   GET    /downloads/settings          downloader.* settings, sources per platform, client certificate status
//   PUT    /downloads/settings          change settings: { "downloader.concurrency": 2, ... }
//   GET    /downloads                   ?status=queued|running|done|failed|cancelled|active|finished&platform&limit&offset
//                                       -> { items, total, counts, paused }
//   POST   /downloads                   { title_ids: [..] or "one per line", platform?, version?, include_cetk = true, include_idbe = false }
//                                       -> 201 { items: created jobs, existing: jobs already queued for those titles, total }
//   GET    /downloads/:id               -> { job }
//   POST   /downloads/:id/cancel        -> { job }
//   POST   /downloads/:id/retry         -> { job }
//   DELETE /downloads/:id               finished jobs only; ?deleteFiles=1 also removes the files the job downloaded

const path = require('path');
const { HttpError, badRequest, intParam, pagination, optionalInt, optionalBool } = require('../http');
const { isPlatform } = require('../../lib/platforms');

const URL_PATTERN = /^https?:\/\/[^\s/]+(\/\S*)?$/i;
const NUMBER_LIMITS = {
	'downloader.concurrency': { min: 1, max: 4, integer: true },
	'downloader.timeoutSeconds': { min: 5, max: 3600, integer: false },
	'downloader.retries': { min: 0, max: 10, integer: true }
};

module.exports = function register(router, app) {
	const downloader = () => {
		const service = app.services.downloader;

		if (!service) {
			throw new HttpError(503, 'The downloader service is not available');
		}

		return service;
	};

	const settingsPayload = () => {
		const service = downloader();
		const keys = new Set(service.settingKeys());

		return {
			settings: app.settings.list().filter(entry => keys.has(entry.key)),
			sources: service.describeSources(),
			sourceOptions: service.SOURCES,
			clientCert: service.describeClientCert(),
			paused: Boolean(app.settings.get('downloader.paused'))
		};
	};

	const jobParam = request => {
		const id = intParam(request.params.id);
		const job = downloader().get(id);

		if (!job) {
			throw new HttpError(404, 'Unknown download job');
		}

		return job;
	};

	// ---- Settings (registered before /downloads/:id) -------------------------------------------

	router.get('/downloads/settings', (request, response) => {
		response.json(settingsPayload());
	});

	router.put('/downloads/settings', (request, response) => {
		const body = request.body;

		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw badRequest('Send an object of { "downloader.key": value }');
		}

		const allowed = new Set(downloader().settingKeys());
		const entries = Object.entries(body);

		if (!entries.length) {
			throw badRequest('Nothing to change');
		}

		const clean = [];

		for (const [key, raw] of entries) {
			if (!allowed.has(key)) {
				throw badRequest(`Unknown or non-downloader setting: ${key}`);
			}

			let value = typeof raw === 'string' ? raw.trim() : raw;

			if (/^downloader\.(cdnBase|systemCdnBase|httpsBase)\./.test(key)) {
				value = String(value || '').replace(/\/+$/, '');

				if (!URL_PATTERN.test(value)) {
					throw badRequest(`${key} must be an http:// or https:// URL`);
				}
			}

			if (NUMBER_LIMITS[key]) {
				const limits = NUMBER_LIMITS[key];
				const number = Number(value);

				if (value === '' || value === null || !Number.isFinite(number) || number < limits.min || number > limits.max || (limits.integer && !Number.isInteger(number))) {
					throw badRequest(`${key} must be ${limits.integer ? 'a whole number ' : ''}between ${limits.min} and ${limits.max}`);
				}

				value = number;
			}

			if (key === 'downloader.userAgent') {
				value = String(value || '');

				// Sent as an HTTP header: printable ASCII only (no CR/LF injection)
				if (value.length > 200 || !/^[\x20-\x7E]*$/.test(value)) {
					throw badRequest('downloader.userAgent must be at most 200 printable ASCII characters');
				}
			}

			if (key === 'upstream.clientCertFile') {
				value = String(value || '');

				if (value) {
					const dataDir = path.resolve(app.config.paths.data);
					const file = path.resolve(dataDir, value);

					if (path.isAbsolute(value) || value.includes('\0') || file === dataDir || !file.startsWith(dataDir + path.sep)) {
						throw badRequest('upstream.clientCertFile must be a path relative to the data folder (for example "certs/wiiu-client.pem")');
					}
				}
			}

			clean.push([key, value]);
		}

		try {
			app.db.transaction(() => {
				for (const [key, value] of clean) {
					app.settings.set(key, value);
				}
			});
		} catch (error) {
			throw badRequest(error.message);
		}

		app.logger.info(`[WEBUI] ${request.admin.username} changed downloader settings: ${clean.map(([key]) => key).join(', ')}`);

		// Concurrency or "paused" may have changed
		downloader().kick();
		response.json(settingsPayload());
	});

	// ---- Jobs -------------------------------------------------------------------------------

	router.get('/downloads', (request, response) => {
		const status = typeof request.query.status === 'string' && request.query.status ? request.query.status : undefined;
		const platform = typeof request.query.platform === 'string' && request.query.platform ? request.query.platform : undefined;

		if (platform && !isPlatform(platform)) {
			throw badRequest('platform must be wup or ctr');
		}

		const { limit, offset } = pagination(request.query, 50);
		const { items, total } = downloader().list({ status, platform, limit, offset });

		response.json({ items, total, counts: downloader().counts(), paused: Boolean(app.settings.get('downloader.paused')) });
	});

	router.post('/downloads', (request, response) => {
		const body = request.body || {};
		const titleIds = body.title_ids !== undefined ? body.title_ids : body.titleIds;

		if (titleIds === undefined || titleIds === null || (typeof titleIds !== 'string' && !Array.isArray(titleIds))) {
			throw badRequest('title_ids is required: a list of title IDs, or text with one title ID per line');
		}

		if (typeof titleIds === 'string' && titleIds.length > 200000) {
			throw badRequest('title_ids is too long');
		}

		let platform = body.platform;

		if (platform === undefined || platform === null || platform === '' || platform === 'auto') {
			platform = null;
		} else if (typeof platform !== 'string' || !isPlatform(platform)) {
			throw badRequest('platform must be wup, ctr or empty (detected from the title ID)');
		}

		const version = optionalInt(body, 'version', { min: 0, max: 0xFFFF });
		const includeCetk = optionalBool(body, 'include_cetk');
		const includeIdbe = optionalBool(body, 'include_idbe');

		const { created, existing } = downloader().createJobs({
			titleIds,
			platform,
			version: version === undefined ? null : version,
			includeCetk: includeCetk === undefined ? true : includeCetk,
			includeIdbe: includeIdbe === undefined ? false : includeIdbe,
			createdBy: request.admin.username
		});

		if (created.length) {
			app.logger.info(`[WEBUI] ${request.admin.username} queued ${created.length} CDN download(s)`);
		}

		response.status(created.length ? 201 : 200).json({ items: created, existing, total: created.length });
	});

	router.get('/downloads/:id', (request, response) => {
		response.json({ job: jobParam(request) });
	});

	router.post('/downloads/:id/cancel', (request, response) => {
		const job = jobParam(request);

		response.json({ job: downloader().cancel(job.id) });
	});

	router.post('/downloads/:id/retry', (request, response) => {
		const job = jobParam(request);

		response.json({ job: downloader().retry(job.id) });
	});

	router.delete('/downloads/:id', (request, response) => {
		const job = jobParam(request);
		const deleteFiles = ['1', 'true', 'yes'].includes(String(request.query.deleteFiles || '').toLowerCase());
		const result = downloader().remove(job.id, { deleteFiles });

		app.logger.info(`[WEBUI] ${request.admin.username} deleted download job ${job.id}${deleteFiles ? ` and ${result.removedFiles.length} file(s)` : ''}`);
		response.json(result);
	});
};
