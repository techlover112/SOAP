// Admin API for NUS (NetUpdateSOAP): system update title lists per platform,
// console variant and region, TitleHash control, imports/exports and a preview
// of the exact GetSystemUpdate response. Mounted under <prefix>/api/nus/...
// behind login + CSRF. The logic lives in src/services/nus.js.
//
//   GET    /nus/lists                       platforms/variants/regions with counts and hashes
//   GET    /nus/settings, PUT /nus/settings every nus.* setting
//   GET    /nus/titles?platform&variant&region[&effective=1]
//   POST   /nus/titles                      { platform, variant, region, title_id, version?, ...sizes, enabled, notes }
//   GET    /nus/titles/:id, PUT /nus/titles/:id, DELETE /nus/titles/:id
//   DELETE /nus/titles?platform&variant&region   clear one scope
//   POST   /nus/import-system-folder        { platform, variant, region, mode }
//   POST   /nus/import-csv                  { platform, variant, region, mode, text } (or a text/csv body + query)
//   GET    /nus/export-csv?platform&variant&region[&effective=1]
//   GET    /nus/hash?platform&variant&region, PUT /nus/hash { ..., mode, value }, POST /nus/hash/regenerate
//   GET    /nus/preview?platform&variant&region[&action][&deviceId]

const { badRequest, notFound, optionalString, optionalBool, intParam } = require('../http');
const { buildResponse } = require('../../soap/endpoint');
const { childrenXml } = require('../../soap/xml');
const { NusError } = require('../../services/nus');
const nusHandler = require('../../soap/handlers/nus');

const MAX_CSV_BYTES = 2 * 1024 * 1024;

const PREVIEW_ACTIONS = ['GetSystemUpdate', 'GetSystemTitleHash'];

// Sample DeviceIds for the preview: (device type << 32) | device ID, with bit 31 set for New 3DS
const SAMPLE_DEVICE_IDS = {
	ctr: String((4n << 32n) | 0x01234567n),
	ktr: String((4n << 32n) | 0x81234567n),
	wup: String((5n << 32n) | 0x01234567n),
	vwii: String((5n << 32n) | 0x01234567n)
};

function scopeFrom(source) {
	return {
		platform: source.platform,
		variant: source.variant,
		region: source.region
	};
}

function nusSettings(app) {
	return app.settings.list().filter(entry => entry.key.startsWith('nus.'));
}

/** Read a small text body (text/csv, text/plain...) with a size cap. */
function readText(request, limit) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];

		request.on('data', chunk => {
			size += chunk.length;

			if (size > limit) {
				request.destroy();
				reject(badRequest('The CSV file is too large (2 MB max)'));
				return;
			}

			chunks.push(chunk);
		});
		request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		request.on('error', reject);
	});
}

/** The soap_overrides row the SOAP endpoint would apply (same query as src/soap/endpoint.js). */
function findOverride(db, platform, action) {
	try {
		return db.get(`SELECT * FROM soap_overrides
			WHERE enabled = 1 AND service = 'nus' AND action = ? AND (platform = ? OR platform = '*')
			ORDER BY CASE WHEN platform = '*' THEN 1 ELSE 0 END, id
			LIMIT 1`, [action, platform]) || null;
	} catch {
		return null;
	}
}

module.exports = function register(router, app) {
	const nus = () => app.services.nus;

	// ---- Overview and settings -------------------------------------------------------

	router.get('/nus/lists', (request, response) => {
		const domains = app.services.domains;
		const overview = nus().overview();

		response.json({
			...overview,
			urls: Object.fromEntries(overview.platforms.map(({ platform }) => [platform, {
				ContentPrefixURL: domains.url(platform, 'nusCdn', '/ccs/download'),
				UncachedContentPrefixURL: domains.url(platform, 'ccs', '/ccs/download'),
				NusURL: domains.url(platform, 'nus', '/nus/services/NetUpdateSOAP')
			}])),
			standby: Boolean(app.settings.get('nus.standbyMode'))
		});
	});

	router.get('/nus/settings', (request, response) => {
		const items = nusSettings(app);
		response.json({ items, total: items.length });
	});

	router.put('/nus/settings', (request, response) => {
		const body = request.body;

		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw badRequest('Send an object of { "nus.setting": value }');
		}

		const allowed = new Set(nusSettings(app).map(entry => entry.key));
		const entries = Object.entries(body);

		if (!entries.length) {
			throw badRequest('Nothing to change');
		}

		for (const [key] of entries) {
			if (!allowed.has(key)) {
				throw badRequest(`Unknown or non-NUS setting: ${key}`);
			}
		}

		try {
			app.db.transaction(() => {
				for (const [key, value] of entries) {
					app.settings.set(key, value);
				}
			});
		} catch (error) {
			throw badRequest(error.message);
		}

		app.logger.info(`[WEBUI] ${request.admin.username} changed NUS settings: ${entries.map(([key]) => key).join(', ')}`);

		const items = nusSettings(app);
		response.json({ items, total: items.length });
	});

	// ---- Title lists -------------------------------------------------------------

	router.get('/nus/titles', (request, response) => {
		const effective = optionalBool(request.query, 'effective') || false;
		const scope = nus().normalizeScope(scopeFrom(request.query), { concrete: effective });
		const rows = effective ? nus().effectiveRows(scope) : nus().listRows(scope);
		const contents = request.query.contents !== '0';
		const items = rows.map(row => nus().describeRow(row, { contents }));

		response.json({
			items,
			total: items.length,
			scope,
			effective,
			sizeFields: nus().SIZE_FIELDS[scope.platform]
		});
	});

	router.post('/nus/titles', (request, response) => {
		const body = request.body || {};
		const row = nus().createRow({
			...scopeFrom(body),
			title_id: body.title_id,
			version: body.version,
			fs_size: body.fs_size,
			ticket_size: body.ticket_size,
			tmd_size: body.tmd_size,
			raw_size: body.raw_size,
			enabled: optionalBool(body, 'enabled'),
			notes: optionalString(body, 'notes', { max: 2000 })
		});

		app.logger.info(`[WEBUI] ${request.admin.username} added ${row.title_id} v${row.version} to NUS ${row.platform}/${row.variant}/${row.region}`);
		response.status(201).json({ item: nus().describeRow(row) });
	});

	router.get('/nus/titles/:id', (request, response) => {
		const row = nus().getRow(intParam(request.params.id));

		if (!row) {
			throw notFound('NUS title not found');
		}

		response.json({ item: nus().describeRow(row) });
	});

	router.put('/nus/titles/:id', (request, response) => {
		const body = request.body || {};
		const row = nus().updateRow(intParam(request.params.id), {
			variant: body.variant,
			region: body.region,
			version: body.version,
			fs_size: body.fs_size,
			ticket_size: body.ticket_size,
			tmd_size: body.tmd_size,
			raw_size: body.raw_size,
			enabled: optionalBool(body, 'enabled'),
			notes: optionalString(body, 'notes', { max: 2000 })
		});

		response.json({ item: nus().describeRow(row) });
	});

	router.delete('/nus/titles/:id', (request, response) => {
		const id = intParam(request.params.id);
		const row = nus().getRow(id);

		if (!row) {
			throw notFound('NUS title not found');
		}

		nus().deleteRow(id);
		app.logger.info(`[WEBUI] ${request.admin.username} removed ${row.title_id} from NUS ${row.platform}/${row.variant}/${row.region}`);
		response.json({ deleted: 1 });
	});

	// Clear a whole scope; platform, variant and region must all be named ('*' included)
	router.delete('/nus/titles', (request, response) => {
		for (const key of ['platform', 'variant', 'region']) {
			if (typeof request.query[key] !== 'string' || !request.query[key]) {
				throw badRequest(`${key} is required to clear a list`);
			}
		}

		const scope = nus().normalizeScope(scopeFrom(request.query));
		const deleted = nus().clearScope(scope);

		app.logger.info(`[WEBUI] ${request.admin.username} cleared NUS ${scope.platform}/${scope.variant}/${scope.region} (${deleted} titles)`);
		response.json({ deleted });
	});

	// ---- Import / export ---------------------------------------------------------

	router.post('/nus/import-system-folder', (request, response) => {
		const body = request.body || {};
		const scope = nus().normalizeScope(scopeFrom(body));
		const result = nus().importFromSystemFolder(scope.platform, scope.variant, scope.region, { mode: body.mode || 'merge' });

		app.logger.info(`[WEBUI] ${request.admin.username} imported NUS ${scope.platform}/${scope.variant}/${scope.region} from the system folder (+${result.added}, ~${result.updated})`);
		response.json({ scope, ...result });
	});

	router.post('/nus/import-csv', async (request, response) => {
		let text;
		let source;

		if (request.is('application/json')) {
			source = request.body || {};
			text = source.text;
		} else {
			source = request.query;
			text = await readText(request, MAX_CSV_BYTES);
		}

		if (typeof text !== 'string' || !text.trim()) {
			throw badRequest('text (the CSV content) is required');
		}

		if (Buffer.byteLength(text) > MAX_CSV_BYTES) {
			throw badRequest('The CSV file is too large (2 MB max)');
		}

		const scope = nus().normalizeScope(scopeFrom(source));
		const result = nus().importCsv(scope, text, { mode: source.mode || 'merge' });

		app.logger.info(`[WEBUI] ${request.admin.username} imported a CSV into NUS ${scope.platform}/${scope.variant}/${scope.region} (+${result.added}, ~${result.updated})`);
		response.json({ scope, ...result });
	});

	router.get('/nus/export-csv', (request, response) => {
		const effective = optionalBool(request.query, 'effective') || false;
		const scope = nus().normalizeScope(scopeFrom(request.query), { concrete: effective });
		const csv = nus().exportCsv(scope, { effective });

		response.set('Content-Type', 'text/csv; charset=utf-8');
		response.set('Content-Disposition', `attachment; filename="${nus().csvFileName(scope)}"`);
		response.send(csv);
	});

	// ---- TitleHash ---------------------------------------------------------------

	router.get('/nus/hash', (request, response) => {
		response.json(nus().describeHash(scopeFrom(request.query)));
	});

	router.put('/nus/hash', (request, response) => {
		const body = request.body || {};
		const result = nus().setHash(scopeFrom(body), { mode: body.mode, value: body.value });

		app.logger.info(`[WEBUI] ${request.admin.username} set the NUS TitleHash of ${result.platform}/${result.variant}/${result.region} to ${result.mode}`);
		response.json(result);
	});

	router.post('/nus/hash/regenerate', (request, response) => {
		const result = nus().regenerateHash(scopeFrom(request.body || {}));

		app.logger.info(`[WEBUI] ${request.admin.username} regenerated the NUS TitleHash of ${result.platform}/${result.variant}/${result.region}`);
		response.json(result);
	});

	// ---- Response preview --------------------------------------------------------

	// The exact response a console of this scope receives (including an active SOAP override;
	// only MessageId/TimeStamp and the echoed DeviceId differ from a real request)
	router.get('/nus/preview', (request, response) => {
		const scope = nus().normalizeScope(scopeFrom(request.query), { concrete: true });
		const action = request.query.action ? String(request.query.action) : 'GetSystemUpdate';

		if (!PREVIEW_ACTIONS.includes(action)) {
			throw badRequest(`action must be ${PREVIEW_ACTIONS.join(' or ')}`);
		}

		let deviceId = SAMPLE_DEVICE_IDS[scope.variant];

		if (request.query.deviceId !== undefined && request.query.deviceId !== '') {
			if (!/^\d{1,20}$/.test(String(request.query.deviceId))) {
				throw badRequest('deviceId must be a decimal DeviceId');
			}

			deviceId = String(request.query.deviceId);
		}

		const ctx = { version: '1.0', deviceId, messageId: `EC-${deviceId}-0` };
		const override = findOverride(app.db, scope.platform, action);
		let errorCode = 0;
		let errorMessage = null;
		let body;

		if (override && override.mode === 'replace') {
			errorCode = override.error_code || 0;
			errorMessage = override.error_message || null;
			body = override.xml || '';
		} else {
			try {
				body = action === 'GetSystemUpdate' ? nus().systemUpdateBody(scope) : { TitleHash: nus().titleHash(scope) };
			} catch (error) {
				if (!(error instanceof NusError)) {
					throw error;
				}

				errorCode = error.code;
				errorMessage = error.message;
				body = {};
			}

			if (override) {
				if (override.error_code !== null) {
					errorCode = override.error_code;
					errorMessage = override.error_message || errorMessage;
				}

				body = childrenXml(body) + (override.xml || '');
			}
		}

		const xml = buildResponse({
			service: 'nus',
			action,
			ctx,
			errorCode,
			errorMessage,
			standby: Boolean(app.settings.get('nus.standbyMode')),
			standbyField: nusHandler.standbyField === true,
			body
		});

		response.json({
			...scope,
			action,
			deviceId,
			override: override ? { id: override.id, mode: override.mode, notes: override.notes } : null,
			xml
		});
	});
};
