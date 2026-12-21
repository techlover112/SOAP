// Devices (consoles) and their eShop accounts, shared by IAS, ECS, CAS and the web UI.
//
// A row is created the first time a console talks to IAS/ECS (status U). IAS
// Register / GetRegistrationInfo assign an AccountId and a device token.
// Consoles send the token back as "ST-<token>" or "WT-<md5 hex of token>".

const crypto = require('crypto');
const settingsModule = require('../database/settings');
const { consoleIdFromDeviceId, deviceTypeFromDeviceId, platformForDeviceType } = require('../lib/platforms');

settingsModule.define('ias.autoRegister', {
	group: 'IAS',
	default: true,
	description: 'Let any console register an eShop account (IAS Register). When off, only devices added in the web UI can register.'
});

settingsModule.define('ias.verifyDeviceToken', {
	group: 'IAS',
	default: true,
	description: 'Require ECS/IAS/CAS requests from registered consoles to carry their device token (ST-/WT- form).'
});

settingsModule.define('ias.strictChallenge', {
	group: 'IAS',
	default: false,
	description: 'Reject signed IAS calls (Register, GetRegistrationInfo...) whose Challenge was not issued by GetChallenge in the last 10 minutes.'
});

settingsModule.define('ias.firstAccountId', {
	group: 'IAS',
	default: 100000001,
	description: 'AccountId given to the first registered console; later ones count up from the highest existing AccountId.'
});

settingsModule.define('ecs.defaultBalance', {
	group: 'ECS',
	default: 0,
	description: 'eShop balance (in the smallest currency unit) given to newly registered accounts.'
});

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const CHALLENGE_TTL = 10 * 60 * 1000;

function md5(text) {
	return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

/** 21-character alphanumeric device token (same shape as the official servers'). */
function generateToken() {
	const bytes = crypto.randomBytes(21);
	let token = '';

	for (const byte of bytes) {
		token += TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length];
	}

	return token;
}

/** Console ID (8 upper-case hex digits) from a SOAP DeviceId. */
function consoleIdHex(deviceId) {
	const id = consoleIdFromDeviceId(deviceId);

	return id === null ? null : id.toString(16).toUpperCase().padStart(8, '0');
}

/** Split a DeviceToken header value into { form: 'ST'|'WT'|'raw', value }. */
function parseTokenHeader(header) {
	if (!header) {
		return null;
	}

	const text = String(header).trim();

	if (text.startsWith('ST-')) {
		return { form: 'ST', value: text.slice(3) };
	}

	if (text.startsWith('WT-')) {
		return { form: 'WT', value: text.slice(3).toLowerCase() };
	}

	return { form: 'raw', value: text };
}

function create(app) {
	const { db, settings } = app;

	const service = {
		md5,
		generateToken,
		consoleIdHex,
		parseTokenHeader,

		findById(id) {
			return db.get('SELECT * FROM devices WHERE id = ?', [id]);
		},

		findByDeviceId(deviceId) {
			if (!deviceId) {
				return undefined;
			}

			return db.get('SELECT * FROM devices WHERE device_id = ?', [String(deviceId)]);
		},

		findByAccountId(accountId) {
			if (accountId === undefined || accountId === null || accountId === '') {
				return undefined;
			}

			return db.get('SELECT * FROM devices WHERE account_id = ?', [String(accountId)]);
		},

		/** Device whose 32-bit console ID matches (as stored in personal tickets). */
		findByConsoleId(platform, consoleId) {
			return db.get('SELECT * FROM devices WHERE platform = ? AND console_id = ? ORDER BY id LIMIT 1', [platform, consoleId]);
		},

		/**
		 * Find the device for a SOAP request, creating an unregistered row on first contact.
		 * Also records the last-seen time and the region/country/language/serial headers.
		 */
		fromRequest(ctx, { create: shouldCreate = true } = {}) {
			return ctx.memo('device', () => {
				const deviceId = ctx.deviceId;

				if (!deviceId || !/^\d{1,20}$/.test(deviceId)) {
					return null;
				}

				let device = service.findByDeviceId(deviceId);
				const now = Date.now();
				const region = ctx.get('Region') || ctx.get('RegionId');
				const country = ctx.get('Country') || ctx.get('CountryCode');
				const language = ctx.get('Language');
				const serial = ctx.get('SerialNo') || ctx.get('SerialNumber');

				if (!device) {
					if (!shouldCreate) {
						return null;
					}

					const platform = platformForDeviceType(deviceTypeFromDeviceId(deviceId)) || ctx.platform;

					db.run(`INSERT INTO devices (platform, device_id, console_id, status, region, country, language, serial_no,
						balance, created_at, updated_at, last_seen_at)
						VALUES (?, ?, ?, 'U', ?, ?, ?, ?, ?, ?, ?, ?)`, [
						platform, deviceId, consoleIdHex(deviceId), region || null, country || null, language || null,
						serial || null, Number(settings.get('ecs.defaultBalance')) || 0, now, now, now
					]);

					device = service.findByDeviceId(deviceId);
					app.logger.info(`[IAS] New ${platform} device ${deviceId}`);

					return device;
				}

				db.run(`UPDATE devices SET last_seen_at = ?,
					region = COALESCE(?, region), country = COALESCE(?, country),
					language = COALESCE(?, language), serial_no = COALESCE(?, serial_no)
					WHERE id = ?`, [now, region || null, country || null, language || null, serial || null, device.id]);

				return service.findById(device.id);
			});
		},

		/**
		 * Check the DeviceToken of a request against a device.
		 * Returns 'ok', 'missing' or 'invalid'. Devices without a token always pass.
		 */
		checkToken(device, header) {
			if (!device || !device.device_token) {
				return 'ok';
			}

			const token = parseTokenHeader(header);

			if (!token || !token.value) {
				return 'missing';
			}

			if (token.form === 'WT') {
				return token.value === (device.device_token_md5 || md5(device.device_token)) ? 'ok' : 'invalid';
			}

			return token.value === device.device_token ? 'ok' : 'invalid';
		},

		/**
		 * Authenticate a request for an account-level call. Returns
		 * { device, status } where status is one of:
		 *   'ok'             registered device with a valid token (or verification disabled)
		 *   'unregistered'   device unknown or status U   -> ErrorCode 901
		 *   'bad-account'    AccountId does not match     -> ErrorCode 902
		 *   'bad-token'      token missing or wrong       -> ErrorCode 903
		 */
		authenticate(ctx) {
			const device = service.fromRequest(ctx);

			if (!device || device.status === 'U') {
				return { device, status: 'unregistered' };
			}

			const accountId = ctx.get('AccountId');

			if (accountId && device.account_id && accountId !== String(device.account_id)) {
				return { device, status: 'bad-account' };
			}

			if (settings.get('ias.verifyDeviceToken') && service.checkToken(device, ctx.get('DeviceToken')) !== 'ok') {
				return { device, status: 'bad-token' };
			}

			if (device.account_id) {
				ctx.accountId = device.account_id;
			}

			return { device, status: 'ok' };
		},

		/** Create and store a fresh single-use challenge (decimal, fits in 32 bits). */
		issueChallenge(device) {
			const challenge = String(crypto.randomInt(1, 0x7FFFFFFF));

			db.run('UPDATE devices SET challenge = ?, challenge_expires_at = ? WHERE id = ?', [challenge, Date.now() + CHALLENGE_TTL, device.id]);

			return challenge;
		},

		/**
		 * Validate (and consume) a challenge. Returns true when it matches the last one
		 * issued, or when ias.strictChallenge is off.
		 */
		consumeChallenge(device, challenge) {
			const valid = Boolean(device && device.challenge && device.challenge === String(challenge) && device.challenge_expires_at >= Date.now());

			if (device) {
				db.run('UPDATE devices SET challenge = NULL, challenge_expires_at = NULL WHERE id = ?', [device.id]);
			}

			if (!valid && settings.get('ias.strictChallenge')) {
				return false;
			}

			return true;
		},

		nextAccountId() {
			const row = db.get('SELECT MAX(CAST(account_id AS INTEGER)) AS max FROM devices WHERE account_id IS NOT NULL');
			const first = Number(settings.get('ias.firstAccountId')) || 100000001;

			return String(Math.max(first, (row && row.max ? Number(row.max) : 0) + 1));
		},

		/**
		 * Register a device: give it an AccountId (kept if it already has one) and a new token.
		 * status: 'R' (Register) or 'T' (AccountTransfer).
		 */
		register(device, { status = 'R', country, region, language, serialNo, deviceCert } = {}) {
			const token = generateToken();
			const now = Date.now();
			const accountId = device.account_id || service.nextAccountId();

			db.run(`UPDATE devices SET status = ?, account_id = ?, device_token = ?, device_token_md5 = ?,
				device_token_expired = 0, registered_at = COALESCE(registered_at, ?), updated_at = ?,
				country = COALESCE(?, country), region = COALESCE(?, region), language = COALESCE(?, language),
				serial_no = COALESCE(?, serial_no), device_cert = COALESCE(?, device_cert)
				WHERE id = ?`, [
				status, accountId, token, md5(token), now, now,
				country || null, region || null, language || null, serialNo || null, deviceCert || null, device.id
			]);

			service.claimPurchases(service.findById(device.id));

			return service.findById(device.id);
		},

		/** Mark a device unregistered. Its AccountId and purchases are kept so re-registering restores them. */
		unregister(device) {
			db.run(`UPDATE devices SET status = 'U', device_token = NULL, device_token_md5 = NULL,
				device_token_expired = 0, updated_at = ? WHERE id = ?`, [Date.now(), device.id]);

			return service.findById(device.id);
		},

		/** Replace a device's token (e.g. from the web UI). */
		resetToken(device) {
			const token = generateToken();

			db.run('UPDATE devices SET device_token = ?, device_token_md5 = ?, device_token_expired = 0, updated_at = ? WHERE id = ?', [
				token, md5(token), Date.now(), device.id
			]);

			return service.findById(device.id);
		},

		/** Store the console's device certificate (base64) and derive its console ID when possible. */
		saveDeviceCert(device, deviceCertBase64) {
			if (!device || !deviceCertBase64) {
				return;
			}

			db.run('UPDATE devices SET device_cert = ?, updated_at = ? WHERE id = ?', [deviceCertBase64, Date.now(), device.id]);
		},

		/**
		 * Attach unowned purchase records whose ticket belongs to this console
		 * (ticket console ID == the device's console ID).
		 * Returns the number of records claimed.
		 */
		claimPurchases(device) {
			if (!device || !device.console_id) {
				return 0;
			}

			return db.run(`UPDATE OR IGNORE purchases SET device_ref = ?, updated_at = ?
				WHERE device_ref IS NULL AND platform = ? AND ticket_ref IN (
					SELECT id FROM tickets WHERE kind = 'personal' AND console_id = ?
				)`, [device.id, Date.now(), device.platform, device.console_id]).changes;
		},

		/** Parsed account_attributes ([{ Name, Value }]). */
		accountAttributes(device) {
			try {
				const value = JSON.parse(device && device.account_attributes ? device.account_attributes : '[]');

				return Array.isArray(value) ? value : [];
			} catch {
				return [];
			}
		},

		/** Parsed external_accounts ([{ ExtAccountId, ... }]). */
		externalAccounts(device) {
			try {
				const value = JSON.parse(device && device.external_accounts ? device.external_accounts : '[]');

				return Array.isArray(value) ? value : [];
			} catch {
				return [];
			}
		}
	};

	return service;
}

module.exports = {
	create,
	md5,
	generateToken,
	parseTokenHeader,
	consoleIdHex
};
