// Admin API for CAS (CatalogingSOAP): overview, settings, the catalogue tables (generic CRUD),
// "create items from the title database", the ListTitles view and a response preview.
// Mounted under <prefix>/api/cas/... behind login + CSRF.
//
//   GET    /cas/overview                      counts, methods, error codes
//   GET    /cas/settings, PUT /cas/settings   every cas.* setting
//   GET    /cas/<table>                       list ({ items, total }; ?search, ?limit, ?offset, filters)
//   POST   /cas/<table>                       create (201)
//   GET    /cas/<table>/:id                   one row
//   PATCH  /cas/<table>/:id (or PUT)          change the given fields
//   DELETE /cas/<table>/:id                   delete
//   POST   /cas/items/from-titles             one free item per enabled title without one
//   GET    /cas/dlc/:titleId                  contents, packs, tickets and uncovered pack combinations
//   POST   /cas/dlc/:titleId/packs            { packs: [...] } split a DLC title into packs
//   GET    /cas/titles                        what ListTitles(Ex) lists for a platform
//   GET    /cas/preview                       response XML for a sample request
// Validation happens in the CAS service (errors carry status 400 / 404 / 409).

const { badRequest, notFound, intParam } = require('../http');
const { PLATFORMS, PLATFORM_IDS } = require('../../lib/platforms');
const { SoapContext, buildResponse } = require('../../soap/endpoint');
const { parseEnvelope } = require('../../soap/request');
const { escapeText } = require('../../soap/xml');
const { SoapError } = require('../../soap/errors');
const casHandler = require('../../soap/handlers/cas');
const { ENTITIES } = require('../../services/cas');

// URL path -> service entity
const TABLES = {
	items: 'items',
	'title-attributes': 'titleAttributes',
	'content-sets': 'contentSets',
	'content-set-groups': 'groups',
	messages: 'messages',
	'points-pricings': 'pointsPricings',
	'cash-replenish-amounts': 'replenishAmounts',
	'ecard-items': 'ecardItems',
	'ecard-item-pricings': 'ecardPricings',
	'country-migrate-attributes': 'migrateAttributes'
};

const PREVIEW_USER_AGENTS = {
	wup: 'EVL EC 040800 Sep 18 2012 20:20:02',
	ctr: 'CTR EC 040600 Mar 14 2012 13:32:39'
};

const ELEMENT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_PREVIEW_FIELDS_BYTES = 32 * 1024;

function casSettings(app) {
	return app.settings.list().filter(entry => entry.key.startsWith('cas.'));
}

/**
 * Request fields (as a console would send them) rendered as cas:-prefixed elements.
 * Values: text/number/boolean, arrays (repeated element), objects (nested elements).
 */
function fieldsXml(fields, depth = 0) {
	if (depth > 4) {
		throw badRequest('Request fields are nested too deeply');
	}

	let out = '';

	for (const [name, value] of Object.entries(fields)) {
		if (!ELEMENT_NAME.test(name)) {
			throw badRequest(`Invalid element name ${JSON.stringify(name).slice(0, 70)}`);
		}

		for (const item of Array.isArray(value) ? value : [value]) {
			if (item === undefined) {
				continue;
			}

			if (item !== null && typeof item === 'object') {
				if (Array.isArray(item)) {
					throw badRequest(`${name} may not contain nested lists`);
				}

				out += `<cas:${name}>${fieldsXml(item, depth + 1)}</cas:${name}>`;
			} else {
				out += `<cas:${name}>${item === null ? '' : escapeText(String(item))}</cas:${name}>`;
			}
		}
	}

	return out;
}

/** Build the console-style request envelope for a preview. */
function previewRequestXml(action, fields) {
	return '<?xml version="1.0" encoding="UTF-8"?>\n'
		+ '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" '
		+ 'xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" '
		+ 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
		+ 'xmlns:xsd="http://www.w3.org/2001/XMLSchema" '
		+ 'xmlns:cas="urn:cas.wsapi.broadon.com">'
		+ '<SOAP-ENV:Body>'
		+ `<cas:${action} xsi:type="cas:${action}RequestType">`
		+ fieldsXml(fields)
		+ `</cas:${action}>`
		+ '</SOAP-ENV:Body>'
		+ '</SOAP-ENV:Envelope>';
}

/** Parse the preview's "query" parameter: a JSON object of extra request fields. */
function previewFields(text) {
	if (text === undefined || text === null || String(text).trim() === '') {
		return {};
	}

	if (String(text).length > MAX_PREVIEW_FIELDS_BYTES) {
		throw badRequest('query is too long');
	}

	let value;

	try {
		value = JSON.parse(String(text));
	} catch {
		throw badRequest('query must be a JSON object of request fields, e.g. { "TitleId": "0005000010101A00" }');
	}

	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw badRequest('query must be a JSON object of request fields');
	}

	return value;
}

module.exports = function register(router, app) {
	const cas = () => app.services.cas;

	// ---- Overview and settings ------------------------------------------------------------

	router.get('/cas/overview', (request, response) => {
		response.json({
			counts: cas().counts(),
			standby: Boolean(app.settings.get('cas.standbyMode')),
			platforms: PLATFORM_IDS.map(platform => ({
				platform,
				name: PLATFORMS[platform].name,
				casUrl: app.services.domains ? app.services.domains.url(platform, 'cas', '/cas/services/CatalogingSOAP') : null
			})),
			methods: Object.keys(casHandler.actions),
			licenseKinds: cas().LICENSE_KINDS,
			limitKinds: cas().LIMIT_KINDS,
			errors: Object.entries(casHandler.ERRORS).map(([key, [code, message]]) => ({ key, code, message }))
		});
	});

	router.get('/cas/settings', (request, response) => {
		const items = casSettings(app);
		response.json({ items, total: items.length });
	});

	router.put('/cas/settings', (request, response) => {
		const body = request.body;

		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw badRequest('Send an object of { "setting.key": value }');
		}

		const allowed = new Set(casSettings(app).map(entry => entry.key));
		const entries = Object.entries(body);

		if (!entries.length) {
			throw badRequest('Nothing to change');
		}

		for (const [key, value] of entries) {
			if (!allowed.has(key)) {
				throw badRequest(`Unknown or non-CAS setting: ${key}`);
			}

			if (key === 'cas.maxListResults' && (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 100000)) {
				throw badRequest('cas.maxListResults must be between 1 and 100000');
			}

			if (key === 'cas.maxCashBalance' && (!Number.isInteger(Number(value)) || Number(value) < 0)) {
				throw badRequest('cas.maxCashBalance must be a whole number (smallest currency unit)');
			}

			if (key === 'cas.applicationTins') {
				const pairs = typeof value === 'string' ? (() => {
					try {
						return JSON.parse(value);
					} catch {
						return null;
					}
				})() : value;

				if (!pairs || typeof pairs !== 'object' || Array.isArray(pairs)
					|| Object.entries(pairs).some(([id, tin]) => !/^[0-9a-fA-F]{16}$/.test(id) || !/^\d{1,10}$/.test(String(tin)))) {
					throw badRequest('cas.applicationTins must be an object like { "0004013000002c02": "1234" }');
				}
			}
		}

		// All or nothing: one invalid value rolls back the others
		try {
			app.db.transaction(() => {
				for (const [key, value] of entries) {
					app.settings.set(key, value);
				}
			});
		} catch (error) {
			throw badRequest(error.message);
		}

		app.logger.info(`[WEBUI] ${request.admin.username} changed CAS settings: ${entries.map(([key]) => key).join(', ')}`);

		const items = casSettings(app);
		response.json({ items, total: items.length });
	});

	// ---- Items from the title database (before the generic routes) ------------------------

	router.post('/cas/items/from-titles', (request, response) => {
		const body = request.body || {};
		const result = cas().createItemsFromTitles(body.platform, {
			categories: body.categories,
			price_amount: body.price_amount,
			currency: body.currency
		});

		app.logger.info(`[WEBUI] ${request.admin.username} created ${result.created.length} ${body.platform} CAS item(s) from the title database (${result.skipped} title(s) already had one)`);

		response.status(result.created.length ? 201 : 200).json({ items: result.created, total: result.created.length, skipped: result.skipped });
	});

	// ---- DLC packs ---------------------------------------------------------------------------

	router.get('/cas/dlc/:titleId', (request, response) => {
		response.json(app.services.dlc.describe('wup', request.params.titleId));
	});

	router.post('/cas/dlc/:titleId/packs', (request, response) => {
		const items = app.services.dlc.createPacks('wup', request.params.titleId, (request.body || {}).packs);
		app.logger.info(`[WEBUI] ${request.admin.username} created ${items.length} DLC pack(s) for ${request.params.titleId}`);

		response.status(201).json({ items, total: items.length });
	});

	// ---- ListTitles view ---------------------------------------------------------------------

	router.get('/cas/titles', (request, response) => {
		const platform = request.query.platform || 'wup';

		if (!PLATFORM_IDS.includes(platform)) {
			throw badRequest('Invalid platform');
		}

		const search = typeof request.query.search === 'string' ? request.query.search.trim().toLowerCase() : '';
		const limit = Math.min(500, Math.max(1, Number(request.query.limit) || 100));
		const offset = Math.max(0, Number(request.query.offset) || 0);
		const extras = new Map(app.db.all('SELECT id, title_id FROM cas_title_attributes WHERE platform = ?', [platform]).map(row => [row.title_id, row.id]));
		const itemCounts = new Map(app.db.all('SELECT title_id, COUNT(*) AS count FROM cas_items WHERE platform = ? AND visible = 1 GROUP BY title_id', [platform])
			.map(row => [row.title_id, row.count]));
		const titles = cas().catalogTitles(platform).filter(title => !search
			|| title.title_id.toLowerCase().includes(search) || String(title.name || '').toLowerCase().includes(search));

		response.json({
			items: titles.slice(offset, offset + limit).map(title => ({
				...title,
				platform,
				items: itemCounts.get(title.title_id) || 0,
				title_attributes_id: extras.get(title.title_id) || null
			})),
			total: titles.length
		});
	});

	// ---- Preview -------------------------------------------------------------------------------

	router.get('/cas/preview', async (request, response) => {
		const action = String(request.query.action || '');
		const platform = String(request.query.platform || 'wup');

		if (!Object.prototype.hasOwnProperty.call(casHandler.actions, action)) {
			throw badRequest(`action must be one of ${Object.keys(casHandler.actions).join(', ')}`);
		}

		if (!PLATFORM_IDS.includes(platform)) {
			throw badRequest('Invalid platform');
		}

		const deviceId = request.query.deviceId ? String(request.query.deviceId) : String(BigInt(PLATFORMS[platform].deviceType) << 32n);

		if (!/^\d{1,20}$/.test(deviceId)) {
			throw badRequest('deviceId must be a decimal DeviceId');
		}

		const fields = { Version: '2.0', DeviceId: deviceId, MessageId: `EC-${deviceId}-preview` };

		for (const [key, element, pattern] of [['country', 'Country', /^[A-Za-z]{2}$/], ['language', 'Language', /^[A-Za-z]{2}$/], ['region', 'Region', /^[A-Za-z]{3}$/]]) {
			const value = request.query[key];

			if (value !== undefined && value !== '') {
				if (!pattern.test(String(value))) {
					throw badRequest(`Invalid ${key}`);
				}

				fields[element] = key === 'language' ? String(value).toLowerCase() : String(value).toUpperCase();
			}
		}

		if (request.query.titleId) {
			fields.TitleId = String(request.query.titleId);
		}

		Object.assign(fields, previewFields(request.query.query));

		const requestXml = previewRequestXml(action, fields);
		let parsed;

		try {
			parsed = parseEnvelope(requestXml, `urn:cas.wsapi.broadon.com/${action}`);
		} catch (error) {
			throw badRequest(`The sample request is not valid: ${error.message}`);
		}

		const fakeRequest = {
			ip: request.ip,
			hostname: request.hostname,
			get: name => (String(name).toLowerCase() === 'user-agent' ? PREVIEW_USER_AGENTS[platform] : undefined)
		};
		const ctx = new SoapContext({ app, request: fakeRequest, service: 'cas', platform, action, fields: parsed.fields });
		ctx.preview = true;

		let errorCode = 0;
		let errorMessage = null;
		let body = {};

		try {
			body = (await casHandler.actions[action](ctx)) || {};
		} catch (error) {
			if (!(error instanceof SoapError)) {
				throw error;
			}

			errorCode = error.code;
			errorMessage = error.message;
			body = error.fields || {};
		}

		const responseXml = buildResponse({
			service: 'cas',
			action,
			ctx,
			errorCode,
			errorMessage,
			standby: Boolean(app.settings.get('cas.standbyMode')),
			standbyField: casHandler.standbyField !== false,
			body
		});
		const override = app.db.get(`SELECT id, mode, platform FROM soap_overrides
			WHERE enabled = 1 AND service = 'cas' AND action = ? AND (platform = ? OR platform = '*')
			ORDER BY CASE WHEN platform = '*' THEN 1 ELSE 0 END, id LIMIT 1`, [action, platform]) || null;

		response.json({ action, platform, request: requestXml, response: responseXml, errorCode, errorMessage, override });
	});

	// ---- Generic CRUD for every catalogue table -----------------------------------------------

	for (const [path, entity] of Object.entries(TABLES)) {
		const label = ENTITIES[entity].label;

		router.get(`/cas/${path}`, (request, response) => {
			response.json(cas().list(entity, request.query));
		});

		router.post(`/cas/${path}`, (request, response) => {
			const row = cas().create(entity, request.body);
			app.logger.info(`[WEBUI] ${request.admin.username} created CAS ${label.toLowerCase()} ${row.id}`);

			response.status(201).json(row);
		});

		router.get(`/cas/${path}/:id`, (request, response) => {
			const row = cas().get(entity, intParam(request.params.id));

			if (!row) {
				throw notFound(`${label} not found`);
			}

			response.json(row);
		});

		const update = (request, response) => {
			const row = cas().update(entity, intParam(request.params.id), request.body);

			response.json(row);
		};

		router.patch(`/cas/${path}/:id`, update);
		router.put(`/cas/${path}/:id`, update);

		router.delete(`/cas/${path}/:id`, (request, response) => {
			const id = intParam(request.params.id);

			if (!cas().remove(entity, id)) {
				throw notFound(`${label} not found`);
			}

			app.logger.info(`[WEBUI] ${request.admin.username} deleted CAS ${label.toLowerCase()} ${id}`);
			response.json({ ok: true });
		});
	}
};
