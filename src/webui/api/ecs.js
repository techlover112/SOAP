// Admin API for ECS (ECommerceSOAP): overview, settings, eCards, balances,
// transactions and taxes. Mounted under <prefix>/api/ecs/... behind login + CSRF.

const { badRequest, notFound, optionalString, optionalInt, intParam, pagination } = require('../http');
const { PLATFORMS, PLATFORM_IDS, SERVICES } = require('../../lib/platforms');
const { EcsError } = require('../../services/ecs');

// Tax settings have their own endpoint (/ecs/taxes); every other "ecs.*" setting is editable on /ecs/settings
const TAX_KEYS = {
	taxRate: 'ecs.taxRate',
	taxRatesByCountry: 'ecs.taxRatesByCountry',
	taxIncluded: 'ecs.taxIncluded',
	taxType: 'ecs.taxType',
	taxCategory: 'ecs.taxCategory',
	taxLocationId: 'ecs.taxLocationId'
};

const TAX_SETTING_KEYS = new Set(Object.values(TAX_KEYS));

function ecsSettings(app) {
	return app.settings.list().filter(entry => entry.key.startsWith('ecs.') && !TAX_SETTING_KEYS.has(entry.key));
}

/** Run a service call; its validation errors (EcsError or plain Error) become HTTP 400. */
function asBadRequest(fn) {
	try {
		return fn();
	} catch (error) {
		if (error instanceof EcsError || (error && error.constructor === Error && !error.code)) {
			throw badRequest(error.message);
		}

		throw error;
	}
}

/** WHERE clause for eCard listings/exports (alias e). */
function ecardFilters(ecs, query) {
	const where = [];
	const params = {};
	const search = typeof query.search === 'string' ? query.search.trim() : '';

	if (search) {
		const escape = text => text.replace(/[\\%_]/g, character => `\\${character}`);
		where.push('(e.code LIKE :code ESCAPE \'\\\' OR e.notes LIKE :search ESCAPE \'\\\' OR e.title_id LIKE :search ESCAPE \'\\\')');
		params.search = `%${escape(search)}%`;
		params.code = `%${escape(search.toUpperCase().replace(/[\s-]/g, ''))}%`;
	}

	for (const [key, list] of [['status', ecs.ECARD_STATUSES], ['type', ecs.ECARD_TYPES], ['platform', ecs.ECARD_PLATFORMS]]) {
		const value = query[key];

		if (value !== undefined && value !== '') {
			if (!list.includes(value)) {
				throw badRequest(`Invalid ${key}`);
			}

			// key comes from the fixed list above
			where.push(`e.${key} = :${key}`);
			params[key] = value;
		}
	}

	return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/** eCard row for JSON (with a readable value). */
function ecardJson(ecs, row) {
	if (!row) {
		return row;
	}

	const state = ecs.ecardState(row, {});

	return {
		...row,
		state: state.state,
		usable: state.usable,
		amount_text: row.type === 'points' && row.amount ? `${ecs.formatAmount(row.amount, row.currency || 'USD')}${row.currency ? ` ${row.currency}` : ''}` : null
	};
}

/** eCard fields from a request body (only known keys; validation happens in the service). */
function ecardBody(body) {
	const values = {};

	for (const key of ['code', 'platform', 'type', 'amount', 'currency', 'title_id', 'item_id', 'max_uses', 'expires_at', 'notes', 'status']) {
		if (body && body[key] !== undefined) {
			values[key] = body[key];
		}
	}

	return values;
}

function csvCell(value) {
	const text = value === null || value === undefined ? '' : String(value);

	return /[",\n\r]/.test(text) || /^[=+\-@]/.test(text) ? `"${text.replace(/"/g, '""').replace(/^([=+\-@])/, '\'$1')}"` : text;
}

module.exports = function register(router, app) {
	const ecs = () => app.services.ecs;

	// ---- Overview ------------------------------------------------------------------

	router.get('/ecs/overview', (request, response) => {
		const domains = app.services.domains;

		response.json({
			platforms: PLATFORM_IDS.map(platform => ({
				platform,
				name: PLATFORMS[platform].name,
				serviceUrls: domains.serviceUrls(platform),
				countryAttribits: ecs().countryAttribits(platform),
				certs: app.services.tickets.getCerts(platform).length
			})),
			standby: Object.fromEntries(SERVICES.map(service => [service, Boolean(app.settings.get(`${service}.standbyMode`))])),
			eula: {
				latestEulaVersion: app.settings.get('ecs.latestEulaVersion')
			},
			counts: ecs().counts(),
			errors: Object.entries(ecs().ERRORS).map(([key, [code, message]]) => ({ key, code, message }))
		});
	});

	// ---- Settings (every ecs.* setting except taxes) -----------------------------

	router.get('/ecs/settings', (request, response) => {
		const items = ecsSettings(app);
		response.json({ items, total: items.length });
	});

	router.put('/ecs/settings', (request, response) => {
		const body = request.body;

		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw badRequest('Send an object of { "setting.key": value }');
		}

		const allowed = new Set(ecsSettings(app).map(entry => entry.key));
		const entries = Object.entries(body);

		if (!entries.length) {
			throw badRequest('Nothing to change');
		}

		for (const [key] of entries) {
			if (!allowed.has(key)) {
				throw badRequest(`Unknown or non-ECS setting: ${key}`);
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

		app.logger.info(`[WEBUI] ${request.admin.username} changed ECS settings: ${entries.map(([key]) => key).join(', ')}`);

		const items = ecsSettings(app);
		response.json({ items, total: items.length });
	});

	// ---- eCards --------------------------------------------------------------------

	router.get('/ecs/ecards', (request, response) => {
		const { limit, offset } = pagination(request.query, 50);
		const { clause, params } = ecardFilters(ecs(), request.query);
		const total = app.db.get(`SELECT COUNT(*) AS count FROM ecs_ecards e ${clause}`, params).count;
		const rows = app.db.all(`SELECT e.*, d.device_id AS redeemed_device_id FROM ecs_ecards e
			LEFT JOIN devices d ON d.id = e.redeemed_by
			${clause} ORDER BY e.id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset });

		response.json({ items: rows.map(row => ecardJson(ecs(), row)), total });
	});

	// Download the codes (CSV) matching the same filters as the list
	router.get('/ecs/ecards/export', (request, response) => {
		const { clause, params } = ecardFilters(ecs(), request.query);
		const rows = app.db.all(`SELECT e.* FROM ecs_ecards e ${clause} ORDER BY e.id`, params);
		const columns = ['code', 'type', 'platform', 'amount', 'currency', 'title_id', 'item_id', 'uses', 'max_uses', 'status', 'expires_at', 'notes'];
		const lines = [columns.join(',')].concat(rows.map(row => columns.map(column => csvCell(row[column])).join(',')));

		response.set('Content-Type', 'text/csv; charset=utf-8');
		response.set('Content-Disposition', 'attachment; filename="ecards.csv"');
		response.send(`${lines.join('\r\n')}\r\n`);
	});

	router.post('/ecs/ecards/generate', (request, response) => {
		const body = request.body || {};
		const options = {
			...ecardBody(body),
			count: optionalInt(body, 'count', { min: 1, max: 1000 }),
			prefix: optionalString(body, 'prefix', { max: 12 }),
			length: optionalInt(body, 'length', { min: 8, max: 32 }),
			alphabet: optionalString(body, 'alphabet', { max: 20 })
		};

		delete options.code;

		if (options.count === undefined || options.count === null) {
			throw badRequest('count is required');
		}

		if (options.alphabet && !ecs().CODE_ALPHABETS[options.alphabet]) {
			throw badRequest(`alphabet must be one of ${Object.keys(ecs().CODE_ALPHABETS).join(', ')}`);
		}

		const rows = asBadRequest(() => ecs().generateECards(options));
		app.logger.info(`[WEBUI] ${request.admin.username} generated ${rows.length} ${options.type || 'points'} eCard(s)`);

		response.status(201).json({ items: rows.map(row => ecardJson(ecs(), row)), total: rows.length });
	});

	router.post('/ecs/ecards', (request, response) => {
		const row = asBadRequest(() => ecs().createECard(ecardBody(request.body)));
		app.logger.info(`[WEBUI] ${request.admin.username} created eCard ${row.code}`);

		response.status(201).json(ecardJson(ecs(), row));
	});

	router.get('/ecs/ecards/:id', (request, response) => {
		const row = ecs().getECard(intParam(request.params.id));

		if (!row) {
			throw notFound('eCard not found');
		}

		const transactions = app.db.all('SELECT * FROM ecs_transactions WHERE ecard_ref = ? ORDER BY created_at DESC LIMIT 100', [row.id]);

		response.json({ ...ecardJson(ecs(), row), transactions });
	});

	router.patch('/ecs/ecards/:id', (request, response) => {
		const id = intParam(request.params.id);

		if (!ecs().getECard(id)) {
			throw notFound('eCard not found');
		}

		const values = ecardBody(request.body);

		if (!Object.keys(values).length) {
			throw badRequest('Nothing to change');
		}

		const row = asBadRequest(() => ecs().updateECard(id, values));

		response.json(ecardJson(ecs(), row));
	});

	router.delete('/ecs/ecards/:id', (request, response) => {
		const id = intParam(request.params.id);
		const row = ecs().getECard(id);

		if (!row) {
			throw notFound('eCard not found');
		}

		ecs().deleteECard(id);
		app.logger.info(`[WEBUI] ${request.admin.username} deleted eCard ${row.code}`);

		response.json({ ok: true });
	});

	// ---- Balances and transactions --------------------------------------------------

	router.get('/ecs/balances', (request, response) => {
		const { limit, offset } = pagination(request.query, 50);
		const where = [];
		const params = {};
		const search = typeof request.query.search === 'string' ? request.query.search.trim() : '';

		if (search) {
			where.push('(device_id LIKE :search ESCAPE \'\\\' OR account_id LIKE :search ESCAPE \'\\\' OR serial_no LIKE :search ESCAPE \'\\\' OR notes LIKE :search ESCAPE \'\\\')');
			params.search = `%${search.replace(/[\\%_]/g, character => `\\${character}`)}%`;
		}

		if (request.query.platform) {
			if (!PLATFORM_IDS.includes(request.query.platform)) {
				throw badRequest('Invalid platform');
			}

			where.push('platform = :platform');
			params.platform = request.query.platform;
		}

		if (request.query.registered === 'true' || request.query.registered === '1') {
			where.push('status != \'U\'');
		}

		const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
		const total = app.db.get(`SELECT COUNT(*) AS count FROM devices ${clause}`, params).count;
		const rows = app.db.all(`SELECT id, platform, device_id, account_id, status, country, region, serial_no, balance, currency, last_seen_at
			FROM devices ${clause} ORDER BY COALESCE(last_seen_at, created_at) DESC, id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset });

		response.json({
			items: rows.map(row => {
				const balance = ecs().balanceElement(row);

				return { ...row, balance_text: balance.Amount, balance_currency: balance.Currency };
			}),
			total
		});
	});

	router.post('/ecs/devices/:id/balance', (request, response) => {
		const id = intParam(request.params.id);
		const device = app.services.devices.findById(id);

		if (!device) {
			throw notFound('Device not found');
		}

		const delta = optionalInt(request.body, 'delta', { min: -1e9, max: 1e9 });
		const note = optionalString(request.body, 'note', { max: 1000 });

		if (delta === undefined || delta === null || delta === 0) {
			throw badRequest('delta must be a non-zero whole number (smallest currency unit)');
		}

		const result = asBadRequest(() => ecs().applyBalanceChange(device, delta, {
			type: 'ADJUST',
			note: note || `Adjusted by ${request.admin.username}`
		}));

		app.logger.info(`[WEBUI] ${request.admin.username} adjusted the balance of device ${device.device_id} by ${delta} (now ${result.balance})`);

		const updated = app.services.devices.findById(id);
		const balance = ecs().balanceElement(updated);

		response.json({ balance: result.balance, balance_text: balance.Amount, currency: balance.Currency, transaction: result.transaction });
	});

	router.get('/ecs/transactions', (request, response) => {
		const { limit, offset } = pagination(request.query, 50);
		let deviceRef;

		if (request.query.device_ref !== undefined && request.query.device_ref !== '') {
			deviceRef = intParam(request.query.device_ref, 'device_ref');
		}

		const type = request.query.type ? String(request.query.type).toUpperCase() : undefined;

		if (type && !/^[A-Z]{1,16}$/.test(type)) {
			throw badRequest('Invalid type');
		}

		const result = ecs().listTransactions({ deviceRef, type, limit, offset });

		response.json({
			items: result.items.map(row => ({ ...row, amount_text: ecs().formatAmount(row.amount, row.currency), balance_text: ecs().formatAmount(row.balance_after, row.currency) })),
			total: result.total
		});
	});

	// ---- Taxes ------------------------------------------------------------------------

	const taxSettings = () => Object.fromEntries(Object.entries(TAX_KEYS).map(([name, key]) => [name, app.settings.get(key)]));

	router.get('/ecs/taxes', (request, response) => {
		response.json({ settings: taxSettings() });
	});

	router.put('/ecs/taxes', (request, response) => {
		const body = request.body || {};
		const changes = [];

		for (const [name, key] of Object.entries(TAX_KEYS)) {
			if (body[name] !== undefined) {
				changes.push([name, key, body[name]]);
			}
		}

		if (!changes.length) {
			throw badRequest('Nothing to change');
		}

		for (const [name, , value] of changes) {
			if (name === 'taxRate' && (!Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 100)) {
				throw badRequest('taxRate must be between 0 and 100');
			}

			if (name === 'taxRatesByCountry') {
				if (!value || typeof value !== 'object' || Array.isArray(value)) {
					throw badRequest('taxRatesByCountry must be an object like { "DE": 19 }');
				}

				for (const [country, rate] of Object.entries(value)) {
					if (!/^[A-Z]{2}$/.test(country) || !Number.isFinite(Number(rate)) || Number(rate) < 0 || Number(rate) > 100) {
						throw badRequest(`Invalid tax rate for ${country}`);
					}
				}
			}

			if ((name === 'taxType' || name === 'taxCategory') && (typeof value !== 'string' || !/^[A-Za-z0-9_ -]{0,32}$/.test(value))) {
				throw badRequest(`${name} must be a short text`);
			}

			if (name === 'taxLocationId' && (!Number.isInteger(Number(value)) || Number(value) < 0)) {
				throw badRequest('taxLocationId must be a whole number');
			}

			if (name === 'taxIncluded' && typeof value !== 'boolean') {
				throw badRequest('taxIncluded must be true or false');
			}
		}

		for (const [name, key, value] of changes) {
			const clean = name === 'taxRatesByCountry'
				? Object.fromEntries(Object.entries(value).map(([country, rate]) => [country, Number(rate)]))
				: value;

			app.settings.set(key, clean);
		}

		app.logger.info(`[WEBUI] ${request.admin.username} changed tax settings: ${changes.map(([name]) => name).join(', ')}`);

		response.json({ settings: taxSettings() });
	});

	// What GetTaxes would answer for a country and a price
	router.get('/ecs/taxes/preview', (request, response) => {
		const country = String(request.query.country || '').toUpperCase();
		const amount = Number(request.query.amount);

		if (!/^[A-Z]{2}$/.test(country)) {
			throw badRequest('country must be a 2-letter code');
		}

		if (!Number.isInteger(amount) || amount < 0 || amount > 1e9) {
			throw badRequest('amount must be a whole number (smallest currency unit)');
		}

		const currency = app.services.countries.currencyFor(country);
		const taxes = ecs().computeTaxes(country, [{ itemId: 0, amount }], currency);

		response.json({
			...taxes,
			text: {
				pre: ecs().formatTaxAmount(taxes.totals.pre, currency),
				tax: ecs().formatTaxAmount(taxes.totals.tax, currency),
				after: ecs().formatTaxAmount(taxes.totals.after, currency)
			}
		});
	});
};
