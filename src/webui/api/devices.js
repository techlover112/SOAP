// Admin API: consoles (devices) and their eShop accounts.
//
//   GET    /devices?platform&status&q&limit&offset   { items, total } (q: DeviceId, AccountId, console ID, serial)
//   POST   /devices                                   pre-create: { device_id } or { platform, console_id (hex) }
//   GET    /devices/:id                               detail (:id = row id, or the full decimal DeviceId)
//   PUT    /devices/:id                               edit country, region, language, serial_no, status, balance,
//                                                     eula_version, account_attributes, notes
//   POST   /devices/:id/register                      register / re-register (returns the new token once)
//   POST   /devices/:id/unregister
//   POST   /devices/:id/reset-token                   returns the new token once
//   POST   /devices/:id/claim-purchases               attach unowned purchases whose ticket has this console ID
//   DELETE /devices/:id                               purchases become unassigned
//   GET    /devices/:id/ivs                           download the stored IVS blob
//   DELETE /devices/:id/ivs
//
// Device tokens, token hashes, challenges and external-account password hashes are never returned
// (except a freshly issued token in the register/reset-token responses).

const { badRequest, notFound, conflict, optionalString, optionalInt, pagination, updateRow } = require('../http');
const { PLATFORMS, isPlatform, deviceTypeFromDeviceId, platformForDeviceType } = require('../../lib/platforms');

const STATUSES = ['U', 'R', 'T', 'P'];
const MAX_DEVICE_ID = (1n << 64n) - 1n;
// Row ids are small; anything at or above 2^32 is a SOAP DeviceId (device type in the upper 32 bits)
const DEVICE_ID_THRESHOLD = 1n << 32n;
const MAX_ATTRIBUTES = 100;
const SOAP_LOG_ROWS = 25;
// Tables that may hold balance transactions (created by the ECS area) and the column linking them to a device
const TRANSACTION_TABLES = ['transactions', 'ecs_transactions', 'balance_transactions'];

function escapeLike(text) {
	return text.replace(/[\\%_]/g, character => `\\${character}`);
}

// Columns never sent to the browser as-is: secrets (tokens, challenge) and blobs/JSON returned separately
const HIDDEN_COLUMNS = new Set([
	'device_token', 'device_token_md5', 'challenge', 'challenge_expires_at',
	'device_cert', 'ivs_data', 'account_attributes', 'external_accounts'
]);

/** A device row without secrets or large blobs. */
function publicDevice(row) {
	const out = {};

	for (const [key, value] of Object.entries(row)) {
		if (!HIDDEN_COLUMNS.has(key)) {
			out[key] = value;
		}
	}

	out.token_set = Boolean(row.device_token);
	out.device_cert_present = Boolean(row.device_cert);
	out.ivs_present = Boolean(row.ivs_data);

	return out;
}

/** Quote an SQL identifier (table/column names read from the schema). */
function quoteIdent(name) {
	return `"${String(name).replace(/"/g, '""')}"`;
}

function summary(row) {
	return row ? { id: row.id, device_id: row.device_id, platform: row.platform, account_id: row.account_id, status: row.status } : null;
}

// ---- Input validation ------------------------------------------------------------

function countryField(body) {
	const value = optionalString(body, 'country', { max: 3 });

	if (!value) {
		return value;
	}

	if (!/^[A-Za-z]{2,3}$/.test(value)) {
		throw badRequest('country must be a 2-letter country code');
	}

	return value.toUpperCase();
}

function regionField(body, regions) {
	const value = optionalString(body, 'region', { max: 3 });

	if (!value) {
		return value;
	}

	const region = value.toUpperCase();

	if (!regions.includes(region)) {
		throw badRequest(`region must be one of ${regions.join(', ')}`);
	}

	return region;
}

function languageField(body) {
	const value = optionalString(body, 'language', { max: 2 });

	if (!value) {
		return value;
	}

	if (!/^[A-Za-z]{2}$/.test(value)) {
		throw badRequest('language must be a 2-letter language code');
	}

	return value.toLowerCase();
}

function serialField(body) {
	const value = optionalString(body, 'serial_no', { max: 32 });

	if (value && !/^[\x20-\x7E]+$/.test(value)) {
		throw badRequest('serial_no must be printable ASCII');
	}

	return value ? value.trim() : value;
}

/** account_attributes: undefined (unchanged), null (clear) or [{ Name, Value }] as JSON text. */
function attributesField(body) {
	const value = body ? body.account_attributes : undefined;

	if (value === undefined) {
		return undefined;
	}

	if (value === null || value === '') {
		return null;
	}

	if (!Array.isArray(value) || value.length > MAX_ATTRIBUTES) {
		throw badRequest(`account_attributes must be an array of at most ${MAX_ATTRIBUTES} { Name, Value } objects`);
	}

	const attributes = value.map(entry => {
		if (!entry || typeof entry !== 'object' || typeof entry.Name !== 'string' || !entry.Name.trim() || entry.Name.length > 128) {
			throw badRequest('Every account attribute needs a Name (string, up to 128 characters)');
		}

		const attributeValue = entry.Value === undefined || entry.Value === null ? '' : entry.Value;

		if (!['string', 'number', 'boolean'].includes(typeof attributeValue) || String(attributeValue).length > 4096) {
			throw badRequest(`Account attribute ${entry.Name} has an invalid Value`);
		}

		return { Name: entry.Name.trim(), Value: String(attributeValue) };
	});

	return attributes.length ? JSON.stringify(attributes) : null;
}

/** Full DeviceId (decimal string) from { device_id } or { platform, console_id }. */
function deviceIdFromBody(body) {
	const raw = body.device_id;

	if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
		const text = String(raw).trim();

		if (!/^\d{1,20}$/.test(text) || BigInt(text) > MAX_DEVICE_ID) {
			throw badRequest('device_id must be the decimal SOAP DeviceId (device type << 32 | console ID)');
		}

		return BigInt(text).toString();
	}

	if (!isPlatform(body.platform)) {
		throw badRequest('Give device_id, or platform (wup or ctr) and console_id');
	}

	const consoleId = String(body.console_id === undefined || body.console_id === null ? '' : body.console_id).trim().replace(/^0x/i, '');

	if (!/^[0-9a-fA-F]{1,8}$/.test(consoleId)) {
		throw badRequest('console_id must be up to 8 hex digits (the low 32 bits of the DeviceId)');
	}

	return ((BigInt(PLATFORMS[body.platform].deviceType) << 32n) | BigInt(`0x${consoleId}`)).toString();
}

module.exports = function register(router, app) {
	const { db } = app;
	const devices = () => app.services.devices;
	const regions = () => (app.services.countries ? app.services.countries.REGIONS : ['JPN', 'USA', 'EUR', 'KOR', 'TWN', 'CHN']);

	function tableColumns(table) {
		try {
			return db.all(`PRAGMA table_info(${quoteIdent(table)})`).map(column => column.name);
		} catch {
			return [];
		}
	}

	function loadDevice(value) {
		const text = String(value || '');

		if (!/^\d{1,20}$/.test(text)) {
			throw badRequest('Invalid device id');
		}

		const number = BigInt(text);
		const row = number < DEVICE_ID_THRESHOLD ? devices().findById(Number(number)) : devices().findByDeviceId(number.toString());

		if (!row) {
			throw notFound('Device not found');
		}

		return row;
	}

	/** Number of balance transactions for a device, or null when no transaction table exists. */
	function transactionCount(device) {
		const existing = new Set(db.tables());

		for (const table of TRANSACTION_TABLES) {
			if (!existing.has(table)) {
				continue;
			}

			const columns = tableColumns(table);

			if (columns.includes('device_ref')) {
				return db.get(`SELECT COUNT(*) AS count FROM ${quoteIdent(table)} WHERE device_ref = ?`, [device.id]).count;
			}

			if (columns.includes('device_id')) {
				return db.get(`SELECT COUNT(*) AS count FROM ${quoteIdent(table)} WHERE device_id = ?`, [device.device_id]).count;
			}
		}

		return null;
	}

	function detail(row) {
		const device = devices().findById(row.id);
		const purchases = db.get(`SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
			FROM purchases WHERE device_ref = ?`, [device.id]);
		const ivsBytes = device.ivs_data ? Buffer.from(device.ivs_data, 'base64').length : 0;
		const countries = app.services.countries;

		return {
			device: {
				...publicDevice(device),
				currency: device.currency || (countries ? countries.currencyFor(device.country, device.region) : null)
			},
			stats: {
				purchases: purchases.total || 0,
				active_purchases: purchases.active || 0,
				transactions: transactionCount(device)
			},
			ivs: {
				present: Boolean(device.ivs_data),
				size: ivsBytes,
				updated_at: device.ivs_updated_at,
				sync_flag: Boolean(device.ivs_sync_flag)
			},
			account_attributes: devices().accountAttributes(device),
			// Never the password hash: only whether a password was set
			external_accounts: devices().externalAccounts(device).map(entry => ({
				ExtAccountId: entry.ExtAccountId,
				password_set: Boolean(entry.password_hash),
				created_at: entry.created_at || null,
				updated_at: entry.updated_at || null
			})),
			transfer: {
				from: summary(device.transfer_from_ref ? devices().findById(device.transfer_from_ref) : null),
				to: summary(device.transferred_to_ref ? devices().findById(device.transferred_to_ref) : null),
				pending_targets: db.all('SELECT * FROM devices WHERE transfer_from_ref = ? AND status = \'P\' ORDER BY id', [device.id]).map(summary)
			},
			soap_log: db.all(`SELECT id, created_at, platform, service, action, account_id, error_code, error_message,
				http_status, duration_ms, ip, user_agent, handled
				FROM soap_log WHERE device_id = ? ORDER BY id DESC LIMIT ?`, [device.device_id, SOAP_LOG_ROWS])
		};
	}

	/** Clear references to a device from tables whose foreign key would block deleting it. */
	function detachReferences(device) {
		for (const table of db.tables()) {
			if (table === 'devices' || table === 'purchases') {
				continue;
			}

			let keys = [];

			try {
				keys = db.all(`PRAGMA foreign_key_list(${quoteIdent(table)})`);
			} catch {
				continue;
			}

			const columns = new Map(db.all(`PRAGMA table_info(${quoteIdent(table)})`).map(column => [column.name, column]));

			for (const key of keys) {
				const column = columns.get(key.from);

				if (key.table !== 'devices' || !/^(NO ACTION|RESTRICT)$/i.test(key.on_delete) || !column || column.notnull) {
					continue;
				}

				db.run(`UPDATE ${quoteIdent(table)} SET ${quoteIdent(key.from)} = NULL WHERE ${quoteIdent(key.from)} = ?`, [device.id]);
			}
		}
	}

	router.get('/devices', (request, response) => {
		const { limit, offset } = pagination(request.query, 50);
		const where = [];
		const params = {};
		const platform = request.query.platform ? String(request.query.platform) : '';
		const status = request.query.status ? String(request.query.status).toUpperCase() : '';
		let q = request.query.q ? String(request.query.q).trim().slice(0, 64) : '';

		if (platform) {
			if (!isPlatform(platform)) {
				throw badRequest('platform must be wup or ctr');
			}

			where.push('d.platform = :platform');
			params.platform = platform;
		}

		if (status) {
			if (!STATUSES.includes(status)) {
				throw badRequest(`status must be one of ${STATUSES.join(', ')}`);
			}

			where.push('d.status = :status');
			params.status = status;
		}

		if (q) {
			q = q.replace(/^0x(?=[0-9a-f]+$)/i, '');
			where.push(`(d.device_id LIKE :q ESCAPE '\\' OR d.account_id LIKE :q ESCAPE '\\'
				OR d.console_id LIKE :q ESCAPE '\\' OR d.serial_no LIKE :q ESCAPE '\\')`);
			params.q = `%${escapeLike(q)}%`;
		}

		const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
		const total = db.get(`SELECT COUNT(*) AS count FROM devices d ${clause}`, params).count;
		const rows = db.all(`SELECT d.*,
			(SELECT COUNT(*) FROM purchases p WHERE p.device_ref = d.id AND p.status = 'active') AS purchases_count
			FROM devices d ${clause}
			ORDER BY COALESCE(d.last_seen_at, d.created_at) DESC, d.id DESC
			LIMIT :limit OFFSET :offset`, { ...params, limit, offset });

		response.json({ items: rows.map(publicDevice), total });
	});

	router.post('/devices', (request, response) => {
		const body = request.body || {};
		const deviceId = deviceIdFromBody(body);
		const platform = platformForDeviceType(deviceTypeFromDeviceId(deviceId));

		if (!platform) {
			throw badRequest('This DeviceId is not a Wii U (device type 5) or 3DS (device type 4) console');
		}

		if (body.platform && body.platform !== platform) {
			throw badRequest(`This DeviceId belongs to ${PLATFORMS[platform].name}, not ${isPlatform(body.platform) ? PLATFORMS[body.platform].name : body.platform}`);
		}

		if (devices().findByDeviceId(deviceId)) {
			throw conflict('A device with this DeviceId already exists');
		}

		const values = {
			country: countryField(body),
			region: regionField(body, regions()),
			language: languageField(body),
			serial_no: serialField(body),
			notes: optionalString(body, 'notes', { max: 10000 })
		};
		const now = Date.now();
		const id = db.run(`INSERT INTO devices (platform, device_id, console_id, status, country, region, language, serial_no,
			notes, balance, created_by, created_at, updated_at)
			VALUES (:platform, :device_id, :console_id, 'U', :country, :region, :language, :serial_no,
			:notes, :balance, 'admin', :now, :now)`, {
			platform,
			device_id: deviceId,
			console_id: devices().consoleIdHex(deviceId),
			country: values.country || null,
			region: values.region || null,
			language: values.language || null,
			serial_no: values.serial_no || null,
			notes: values.notes || null,
			balance: Number(app.settings.get('ecs.defaultBalance')) || 0,
			now
		}).lastInsertRowid;

		app.logger.info(`[WEBUI] ${request.admin.username} added ${platform} device ${deviceId}`);
		response.status(201).json(detail({ id }));
	});

	router.get('/devices/:id', (request, response) => {
		response.json(detail(loadDevice(request.params.id)));
	});

	router.put('/devices/:id', (request, response) => {
		const device = loadDevice(request.params.id);
		const body = request.body || {};
		const status = body.status === undefined || body.status === null || body.status === '' ? undefined : String(body.status).toUpperCase();
		const balance = optionalInt(body, 'balance', { min: 0, max: Number.MAX_SAFE_INTEGER });

		if (status !== undefined && !STATUSES.includes(status)) {
			throw badRequest(`status must be one of ${STATUSES.join(', ')}`);
		}

		const values = {
			country: countryField(body),
			region: regionField(body, regions()),
			language: languageField(body),
			serial_no: serialField(body),
			eula_version: optionalInt(body, 'eula_version', { min: 0, max: 0x7FFFFFFF }),
			account_attributes: attributesField(body),
			notes: optionalString(body, 'notes', { max: 10000 })
		};

		db.transaction(() => {
			updateRow(db, 'devices', device.id, values);

			// Balance changes go through the ECS ledger when it is installed (records a transaction)
			if (balance !== undefined && balance !== null && balance !== device.balance) {
				const ecs = app.services.ecs;

				if (ecs && typeof ecs.adjustBalance === 'function') {
					ecs.adjustBalance(devices().findById(device.id), balance - device.balance, { type: 'admin', note: `Set by ${request.admin.username} in the web UI` });
				} else {
					db.run('UPDATE devices SET balance = ? WHERE id = ?', [balance, device.id]);
				}
			}

			if (status !== undefined && status !== device.status) {
				const current = devices().findById(device.id);

				if (status === 'U') {
					devices().unregister(current);
				} else if (current.status === 'U' || !current.account_id || !current.device_token) {
					// Registering assigns an AccountId and a token
					devices().register(current, { status });
				} else {
					db.run('UPDATE devices SET status = ?, updated_at = ? WHERE id = ?', [status, Date.now(), device.id]);
				}

				// Leaving P cancels a pending system transfer
				if (status !== 'P') {
					db.run('UPDATE devices SET transfer_from_ref = NULL WHERE id = ?', [device.id]);
				}
			}
		});

		response.json(detail(device));
	});

	router.post('/devices/:id/register', (request, response) => {
		const device = loadDevice(request.params.id);
		const registered = devices().register(device, { status: device.status === 'U' ? 'R' : device.status });

		app.logger.info(`[WEBUI] ${request.admin.username} registered device ${device.device_id} (account ${registered.account_id})`);
		response.json({ ...detail(device), token: registered.device_token, token_md5: registered.device_token_md5 });
	});

	router.post('/devices/:id/unregister', (request, response) => {
		const device = loadDevice(request.params.id);

		db.run('UPDATE devices SET transfer_from_ref = NULL WHERE id = ?', [device.id]);
		devices().unregister(device);
		app.logger.info(`[WEBUI] ${request.admin.username} unregistered device ${device.device_id}`);
		response.json(detail(device));
	});

	router.post('/devices/:id/reset-token', (request, response) => {
		const device = loadDevice(request.params.id);

		if (device.status === 'U') {
			throw conflict('The device is not registered (register it to issue a token)');
		}

		const updated = devices().resetToken(device);

		app.logger.info(`[WEBUI] ${request.admin.username} reset the device token of ${device.device_id}`);
		response.json({ ...detail(device), token: updated.device_token, token_md5: updated.device_token_md5 });
	});

	router.post('/devices/:id/claim-purchases', (request, response) => {
		const device = loadDevice(request.params.id);
		const claimed = devices().claimPurchases(device);

		response.json({ ...detail(device), claimed });
	});

	router.delete('/devices/:id', (request, response) => {
		const device = loadDevice(request.params.id);
		let unassigned = 0;

		db.transaction(() => {
			unassigned = db.run('UPDATE purchases SET device_ref = NULL, updated_at = ? WHERE device_ref = ?', [Date.now(), device.id]).changes;
			detachReferences(device);
			db.run('DELETE FROM devices WHERE id = ?', [device.id]);
		});

		app.logger.info(`[WEBUI] ${request.admin.username} deleted device ${device.device_id} (${unassigned} purchase(s) unassigned)`);
		response.json({ ok: true, unassigned_purchases: unassigned });
	});

	router.get('/devices/:id/ivs', (request, response) => {
		const device = loadDevice(request.params.id);

		if (!device.ivs_data) {
			throw notFound('No IVS data is stored for this device');
		}

		const data = Buffer.from(device.ivs_data, 'base64');

		response.set('Content-Type', 'application/octet-stream');
		response.set('Content-Disposition', `attachment; filename="ivs-${device.device_id}.bin"`);
		response.send(data);
	});

	router.delete('/devices/:id/ivs', (request, response) => {
		const device = loadDevice(request.params.id);

		db.run('UPDATE devices SET ivs_data = NULL, ivs_updated_at = NULL, ivs_sync_flag = 0, updated_at = ? WHERE id = ?', [Date.now(), device.id]);
		response.json(detail(device));
	});
};
