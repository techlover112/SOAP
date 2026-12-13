// IAS (IdentityAuthenticationSOAP): eShop account registration, device tokens, IVS (movable.sed)
// backups, external accounts and system transfer (MoveAccount / AccountTransfer).
//
// Sources (research notes): cleaninty = the real 3DS client (ctr/soap/ias.py, "no IAS commands left to
// add"), Cemu = a real Wii U client (napi_ec.cpp: GetChallenge, GetRegistrationInfo), and replacement
// servers (shopdeck/ReviveShop/ReShop templates). AgreeEULA and IAS CheckECard appear in no client or
// server we have; their formats are marked "Format inferred" below.
//
// Tokens: GetRegistrationInfo / Register / AccountTransfer return the raw device token. Consoles send it
// back in <DeviceToken> as "ST-<token>" or "WT-<md5 hex of token>" (cleaninty manager.py:79-110).
// The 3DS uses (cleaninty §3.1):
//   no token     GetChallenge (sends WT when it has one; ignored), GetRegistrationInfo, Register,
//                AccountTransfer (signed with the device certificate instead)
//   WT           GetAccountAttributesByProfile
//   ST           every other method
// Both forms are accepted for every method (devices.checkToken): which form the Wii U sends to each
// IAS method is unknown (Cemu sends WT to ECS), and both prove possession of the same token.
//
// Signed calls (GetRegistrationInfo, Register, AccountTransfer, Unregister) carry DeviceCert, CertChain
// and an ECDSA Signature over "<Challenge>...</Challenge>[...]". The signature is not verified (the
// console's certificate chain would need Nintendo's CA); the Challenge is checked by
// devices.consumeChallenge (strict only with the ias.strictChallenge setting).

const crypto = require('crypto');
const settingsModule = require('../../database/settings');
const { soapError } = require('../errors');

settingsModule.define('ias.registerOnLookup', {
	group: 'IAS',
	default: true,
	description: 'Register an unregistered console when it calls GetRegistrationInfo (only when ias.autoRegister is on, or the device was added in the web UI). Lets Wii U consoles and emulators that only call GetRegistrationInfo get an account.'
});

// [ErrorCode, ErrorMessage]
const ERRORS = {
	// Observed: cleaninty ias.py:82 (GetRegistrationInfo), ecs.py:642 (GetAccountStatus)
	NOT_REGISTERED: [901, 'IAS - Device Id is not registered'],
	// Observed: Cemu napi.h ("IAS - Invalid Challenge"), returned for a stale/foreign challenge
	INVALID_CHALLENGE: [954, 'IAS - Invalid Challenge'],
	// The codes below are our own: no client or capture shows what Nintendo's servers send in these
	// cases. Consoles only show them as a generic error, so any non-zero value works.
	INVALID_DEVICE_ID: [904, 'IAS - Invalid DeviceId'],
	INVALID_PARAMETER: [905, 'IAS - Invalid parameter'],
	REGISTRATION_NOT_ALLOWED: [906, 'IAS - Registration is not allowed for this device'],
	INVALID_TRANSFER_TARGET: [907, 'IAS - Account transfer is not possible'],
	ECARD_UNAVAILABLE: [908, 'IAS - eCard service is not available'],
	ECARD_INVALID: [909, 'IAS - eCard is not valid'],
	ECARD_NOT_USABLE: [910, 'IAS - eCard cannot be used']
};

// Largest IVS blob accepted. 3DS: 0x130 bytes (0x10 CMAC + 0x120 encrypted movable.sed, cleaninty §3.4);
// Wii U: 16 bytes in the one known report (servers.md §3.5).
const MAX_IVS_BYTES = 16 * 1024;
const MAX_EXTERNAL_ACCOUNTS = 16;

function fail(ctx, [code, message], detail, fields) {
	ctx.fail(code, detail ? `${message}: ${detail}` : message, fields);
}

/** Trimmed text of a request element, clipped to max characters; undefined when absent/empty. */
function text(ctx, name, max = 256) {
	const value = ctx.get(name);

	if (value === undefined) {
		return undefined;
	}

	const trimmed = String(value).trim();

	return trimmed ? trimmed.slice(0, max) : undefined;
}

function parseBool(value) {
	return value !== undefined && /^(true|1)$/i.test(String(value).trim());
}

function normaliseCountry(value) {
	const code = String(value || '').trim().toUpperCase();

	return /^[A-Z]{2,3}$/.test(code) ? code : undefined;
}

function normaliseRegion(value) {
	const region = String(value || '').trim().toUpperCase();

	return /^[A-Z]{3}$/.test(region) ? region : undefined;
}

function normaliseLanguage(value) {
	const language = String(value || '').trim().toLowerCase();

	return /^[a-z]{2}$/.test(language) ? language : undefined;
}

/** Decode strict base64 (padding optional, whitespace ignored). Returns a Buffer or null. */
function decodeBase64(value) {
	const compact = String(value || '').replace(/\s+/g, '');

	if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
		return null;
	}

	const data = Buffer.from(compact, 'base64');

	return data.length ? data : null;
}

/** scrypt hash for SetExternalAccount passwords (the clear text is never stored). */
function hashPassword(password) {
	const salt = crypto.randomBytes(16);
	const hash = crypto.scryptSync(String(password), salt, 32);

	return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * Mask NewPassword in the request log. The endpoint stores the raw request XML in soap_log right after
 * the handler returns, so this runs once the response has finished. Best effort: a redaction hook in
 * the endpoint itself would be cleaner (reported as a shared change).
 */
function redactLoggedPasswords(ctx) {
	const response = ctx.request && ctx.request.res;

	if (!response || typeof response.once !== 'function') {
		return;
	}

	response.once('finish', () => {
		try {
			const rows = ctx.db.all(`SELECT id, request_xml FROM soap_log
				WHERE service = 'ias' AND action = 'SetExternalAccount' AND request_xml LIKE '%NewPassword>%'
				ORDER BY id DESC LIMIT 50`);

			for (const row of rows) {
				const redacted = row.request_xml.replace(/(<(?:[A-Za-z0-9_]+:)?NewPassword>)[^<]*(<\/(?:[A-Za-z0-9_]+:)?NewPassword>)/g, '$1[redacted]$2');

				if (redacted !== row.request_xml) {
					ctx.db.run('UPDATE soap_log SET request_xml = ? WHERE id = ?', [redacted, row.id]);
				}
			}
		} catch (error) {
			ctx.logger.warn(`[IAS] Could not redact NewPassword in the request log: ${error.message}`);
		}
	});
}

/** The shared devices service (src/services/devices.js). */
function devicesOf(ctx) {
	return ctx.services.devices;
}

/** Device row for the request (created on first contact) or ErrorCode 904. */
function requireDevice(ctx) {
	const device = devicesOf(ctx).fromRequest(ctx);

	if (!device) {
		fail(ctx, ERRORS.INVALID_DEVICE_ID);
	}

	return device;
}

/** Registered device whose AccountId/DeviceToken match, or ErrorCode 901/902/903. */
function requireAccount(ctx) {
	const { device, status } = devicesOf(ctx).authenticate(ctx);

	switch (status) {
		case 'ok':
			return device;
		case 'bad-account':
			throw soapError('ACCOUNT_NOT_REGISTERED');
		case 'bad-token':
			throw soapError('INVALID_DEVICE_TOKEN');
		default:
			return fail(ctx, ERRORS.NOT_REGISTERED);
	}
}

/** Consume the request's Challenge (single use). ErrorCode 954 when ias.strictChallenge rejects it. */
function checkChallenge(ctx, device) {
	if (!devicesOf(ctx).consumeChallenge(device, ctx.get('Challenge'))) {
		fail(ctx, ERRORS.INVALID_CHALLENGE);
	}
}

/** May this (unregistered) device get an account? ias.autoRegister, or added by an admin. */
function registrationAllowed(ctx, device) {
	return Boolean(ctx.settings.get('ias.autoRegister')) || device.created_by === 'admin';
}

/** The most recently set external account (GetRegistrationInfo returns a single ExtAccountId). */
function latestExternalAccount(ctx, device) {
	const accounts = devicesOf(ctx).externalAccounts(device);

	return accounts.reduce((latest, entry) => (!latest || (entry.updated_at || 0) >= (latest.updated_at || 0) ? entry : latest), null);
}

/**
 * Body of GetRegistrationInfo / Register / AccountTransfer responses.
 * Element order follows Cemu's field list (napi_ec.cpp L267-283) and the shopdeck template:
 * AccountId, DeviceToken, DeviceTokenExpired, Country, ExtAccountId, DeviceStatus, Currency.
 */
function registrationInfo(ctx, device) {
	const country = device.country || normaliseCountry(ctx.get('Country')) || '';
	const region = device.region || normaliseRegion(ctx.get('Region')) || '';
	const external = latestExternalAccount(ctx, device);

	ctx.accountId = device.account_id;

	return {
		AccountId: device.account_id,
		DeviceToken: device.device_token,
		DeviceTokenExpired: Boolean(device.device_token_expired),
		Country: country,
		ExtAccountId: external ? external.ExtAccountId : '',
		// Format inferred: cleaninty reads an optional DeviceCode (ias.py:96-104) but no sample shows its
		// position; it is only sent when one is known for the device.
		DeviceCode: device.device_code || undefined,
		DeviceStatus: device.status,
		Currency: device.currency || ctx.services.countries.currencyFor(country, region)
	};
}

/** Register (or re-register) a device with the values of a Register/AccountTransfer request. */
function registerFromRequest(ctx, device, status) {
	const devices = devicesOf(ctx);
	const deviceCode = text(ctx, 'DeviceCode', 64);

	if (deviceCode) {
		ctx.db.run('UPDATE devices SET device_code = ? WHERE id = ?', [deviceCode, device.id]);
	}

	return devices.register(device, {
		status,
		// Country and Language travel in the header (cleaninty §5 Register); the body has RegisterRegion
		country: normaliseCountry(ctx.get('Country')),
		region: normaliseRegion(ctx.get('RegisterRegion')) || normaliseRegion(ctx.get('Region')),
		language: normaliseLanguage(ctx.get('Language')),
		serialNo: text(ctx, 'SerialNumber', 32) || text(ctx, 'SerialNo', 32),
		deviceCert: text(ctx, 'DeviceCert', 8192)
	});
}

/** Move a balance between devices, through the ECS area's ledger when it is installed. */
function moveBalance(ctx, source, target, amount) {
	const ecs = ctx.services.ecs;

	if (ecs && typeof ecs.adjustBalance === 'function') {
		try {
			ctx.db.transaction(() => {
				ecs.adjustBalance(source, -amount, { type: 'transfer', note: `Account moved to device ${target.device_id}` });
				ecs.adjustBalance(target, amount, { type: 'transfer', note: `Account moved from device ${source.device_id}` });
			});

			return;
		} catch (error) {
			ctx.logger.warn(`[IAS] ecs.adjustBalance failed during an account transfer (${error.message}); moving the balance directly`);
		}
	}

	ctx.db.run('UPDATE devices SET balance = balance + ? WHERE id = ?', [amount, target.id]);
	ctx.db.run('UPDATE devices SET balance = 0 WHERE id = ?', [source.id]);
}

/** Merge account attributes by Name; later lists win. */
function mergeAttributes(...lists) {
	const merged = new Map();

	for (const list of lists) {
		for (const attribute of list) {
			if (attribute && attribute.Name !== undefined) {
				merged.set(String(attribute.Name), attribute);
			}
		}
	}

	return [...merged.values()];
}

/**
 * Complete a pending system transfer (target status P, set by the source's MoveAccount): the source's
 * purchases, balance, IVS data and account attributes move to the target, the source is unregistered,
 * and the target is registered with status T (cleaninty §3.5).
 */
function completeTransfer(ctx, target) {
	const { db } = ctx;
	const devices = devicesOf(ctx);
	const source = target.transfer_from_ref ? devices.findById(target.transfer_from_ref) : null;
	const now = Date.now();
	const moved = { purchases: 0, balance: 0, ivs: false };

	const registered = db.transaction(() => {
		if (source && source.id !== target.id) {
			moved.purchases = db.run('UPDATE purchases SET device_ref = ?, updated_at = ? WHERE device_ref = ?', [target.id, now, source.id]).changes;
			moved.balance = Number(source.balance) || 0;

			if (moved.balance) {
				moveBalance(ctx, source, target, moved.balance);
			}

			moved.ivs = Boolean(source.ivs_data);

			const attributes = mergeAttributes(devices.accountAttributes(target), devices.accountAttributes(source));
			const times = Math.max(Number(source.move_account_times) || 0, Number(target.move_account_times) || 0) + 1;

			db.run(`UPDATE devices SET
				ivs_data = CASE WHEN :ivs IS NULL THEN ivs_data ELSE :ivs END,
				ivs_updated_at = CASE WHEN :ivs IS NULL THEN ivs_updated_at ELSE :now END,
				ivs_sync_flag = CASE WHEN :ivs IS NULL THEN ivs_sync_flag ELSE 1 END,
				account_attributes = :attributes, move_account_times = :times, last_moved_at = :now, updated_at = :now
				WHERE id = :id`, {
				ivs: source.ivs_data || null,
				attributes: attributes.length ? JSON.stringify(attributes) : null,
				times,
				now,
				id: target.id
			});

			// The source keeps its AccountId (like any unregistered device) but loses what moved
			db.run(`UPDATE devices SET ivs_data = NULL, ivs_updated_at = NULL, ivs_sync_flag = 0, account_attributes = NULL,
				move_account_times = ?, last_moved_at = ?, transferred_to_ref = ?, updated_at = ? WHERE id = ?`, [
				times, now, target.id, now, source.id
			]);

			devices.unregister(devices.findById(source.id));
		}

		db.run('UPDATE devices SET transfer_from_ref = NULL WHERE id = ?', [target.id]);

		return registerFromRequest(ctx, devices.findById(target.id), 'T');
	});

	if (source) {
		ctx.logger.info(`[IAS] Account transfer ${source.device_id} -> ${target.device_id}: ${moved.purchases} purchase(s), balance ${moved.balance}${moved.ivs ? ', IVS data' : ''}`);

		if (moved.purchases) {
			ctx.logger.info(`[IAS] Personal tickets are bound to the console that bought them: add tickets dumped from ${target.device_id} for the moved titles`);
		}
	} else {
		ctx.logger.info(`[IAS] AccountTransfer for ${target.device_id} without a source device: registered with status T`);
	}

	return registered;
}

module.exports = {
	service: 'ias',
	standbyField: true,
	ERRORS,

	actions: {
		/**
		 * Unauthenticated. Request: header only. Response: Challenge (decimal, single use, bound to the
		 * DeviceId: Cemu napi_ec.cpp L190, cleaninty ias.py:46).
		 */
		async GetChallenge(ctx) {
			const device = requireDevice(ctx);

			return { Challenge: devicesOf(ctx).issueChallenge(device) };
		},

		/**
		 * Unauthenticated (signed). Request: DeviceCert, Signature, CertChain, Challenge.
		 * Response: registrationInfo(). Unregistered: 901, unless ias.registerOnLookup (and registration is
		 * allowed) registers the device: Wii U clients such as Cemu never call Register.
		 * The existing token is returned so consoles that lost it (ECS 902/903) can recover it.
		 */
		async GetRegistrationInfo(ctx) {
			const devices = devicesOf(ctx);
			const device = requireDevice(ctx);

			checkChallenge(ctx, device);

			const cert = text(ctx, 'DeviceCert', 8192);

			if (cert) {
				devices.saveDeviceCert(device, cert);
			}

			let current = devices.findById(device.id);

			if (current.status === 'U' || !current.account_id) {
				if (!ctx.settings.get('ias.registerOnLookup') || !registrationAllowed(ctx, current)) {
					return fail(ctx, ERRORS.NOT_REGISTERED);
				}

				current = registerFromRequest(ctx, current, current.status === 'U' ? 'R' : current.status);
				ctx.logger.info(`[IAS] Registered ${current.platform} device ${current.device_id} on GetRegistrationInfo (account ${current.account_id})`);
			} else if (!current.device_token) {
				current = devices.resetToken(current);
			}

			return registrationInfo(ctx, current);
		},

		/**
		 * Unauthenticated (signed). Request: DeviceCert, SerialNumber, RegisterRegion, Signature, CertChain,
		 * Challenge (cleaninty ias.py:157-162). Response: as GetRegistrationInfo.
		 * Registering again issues a new token and keeps the AccountId (and a pending transfer).
		 */
		async Register(ctx) {
			const device = requireDevice(ctx);

			checkChallenge(ctx, device);

			if (device.status === 'U' && !registrationAllowed(ctx, device)) {
				return fail(ctx, ERRORS.REGISTRATION_NOT_ALLOWED);
			}

			const registered = registerFromRequest(ctx, device, device.status === 'U' ? 'R' : device.status);
			ctx.logger.info(`[IAS] Registered ${registered.platform} device ${registered.device_id} (account ${registered.account_id})`);

			return registrationInfo(ctx, registered);
		},

		/**
		 * Unauthenticated (signed). Request: same as Register (cleaninty ias.py:251-266). Response: as Register.
		 * Called when GetAccountStatus reports P: completes the transfer started by the source's MoveAccount.
		 * Without a pending transfer it behaves like Register (our choice; the real server's answer is unknown).
		 */
		async AccountTransfer(ctx) {
			const device = requireDevice(ctx);

			checkChallenge(ctx, device);

			if (device.status === 'P') {
				return registrationInfo(ctx, completeTransfer(ctx, device));
			}

			if (device.status === 'U' && !registrationAllowed(ctx, device)) {
				return fail(ctx, ERRORS.REGISTRATION_NOT_ALLOWED);
			}

			return registrationInfo(ctx, registerFromRequest(ctx, device, device.status === 'U' ? 'R' : device.status));
		},

		/**
		 * ST token (signed). Request: DeviceCert, SerialNumber, Signature, CertChain, Challenge.
		 * Response: header only. The AccountId and purchases are kept for a later Register.
		 */
		async Unregister(ctx) {
			const devices = devicesOf(ctx);
			const device = requireAccount(ctx);

			checkChallenge(ctx, device);
			ctx.db.run('UPDATE devices SET transfer_from_ref = NULL WHERE id = ?', [device.id]);
			devices.unregister(devices.findById(device.id));
			ctx.logger.info(`[IAS] Unregistered ${device.platform} device ${device.device_id} (account ${device.account_id})`);

			return {};
		},

		/**
		 * ST token, called by the source console of a system transfer (cleaninty ias.py:328-341, §3.5).
		 * Request: TargetDeviceId, TargetAccountId, TargetDeviceToken (raw, no ST- prefix), [CheckOnly=true].
		 * Response: header only; a non-zero ErrorCode says why the transfer is not possible.
		 * CheckOnly only validates. Otherwise the target becomes P and completes it with AccountTransfer.
		 */
		async MoveAccount(ctx) {
			const devices = devicesOf(ctx);
			const source = requireAccount(ctx);
			const targetDeviceId = text(ctx, 'TargetDeviceId', 32);
			const targetAccountId = text(ctx, 'TargetAccountId', 32);
			const targetToken = text(ctx, 'TargetDeviceToken', 128);

			if (!targetDeviceId || !/^\d{1,20}$/.test(targetDeviceId)) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'TargetDeviceId');
			}

			if (source.status === 'P') {
				return fail(ctx, ERRORS.INVALID_TRANSFER_TARGET, 'this device is waiting for an incoming transfer');
			}

			const target = devices.findByDeviceId(BigInt(targetDeviceId).toString());

			if (!target) {
				return fail(ctx, ERRORS.INVALID_TRANSFER_TARGET, 'unknown target device');
			}

			if (target.id === source.id) {
				return fail(ctx, ERRORS.INVALID_TRANSFER_TARGET, 'source and target are the same device');
			}

			if (target.platform !== source.platform) {
				return fail(ctx, ERRORS.INVALID_TRANSFER_TARGET, 'target is a different platform');
			}

			const pendingFromSource = target.status === 'P' && target.transfer_from_ref === source.id;

			if (!['R', 'T'].includes(target.status) && !pendingFromSource) {
				return fail(ctx, ERRORS.INVALID_TRANSFER_TARGET, target.status === 'P' ? 'target already has a pending transfer' : 'target is not registered');
			}

			if (!targetAccountId || targetAccountId !== String(target.account_id)) {
				return fail(ctx, ERRORS.INVALID_TRANSFER_TARGET, 'target account does not match');
			}

			if (!target.device_token || devices.checkToken(target, targetToken) !== 'ok') {
				return fail(ctx, ERRORS.INVALID_TRANSFER_TARGET, 'target device token does not match');
			}

			if (parseBool(ctx.get('CheckOnly'))) {
				return {};
			}

			const now = Date.now();

			ctx.db.transaction(() => {
				// A source has at most one pending target: cancel older requests to other consoles
				ctx.db.run(`UPDATE devices SET status = 'R', transfer_from_ref = NULL, updated_at = ?
					WHERE transfer_from_ref = ? AND status = 'P' AND id != ?`, [now, source.id, target.id]);
				ctx.db.run('UPDATE devices SET status = \'P\', transfer_from_ref = ?, updated_at = ? WHERE id = ?', [source.id, now, target.id]);
			});

			ctx.logger.info(`[IAS] MoveAccount: ${source.device_id} -> ${target.device_id} pending (target completes it with AccountTransfer)`);

			return {};
		},

		/** ST token. Request: IVSData (base64; 0x130 bytes on 3DS). Response: header only (cleaninty ias.py:351). */
		async SetIVSData(ctx) {
			const device = requireAccount(ctx);
			const data = decodeBase64(ctx.get('IVSData'));

			if (!data) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'IVSData must be base64');
			}

			if (data.length > MAX_IVS_BYTES) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'IVSData is too large');
			}

			const now = Date.now();
			ctx.db.run('UPDATE devices SET ivs_data = ?, ivs_updated_at = ?, updated_at = ? WHERE id = ?', [data.toString('base64'), now, now, device.id]);

			return {};
		},

		/** ST token. Response: IVSData (base64), omitted when none is stored (cleaninty ias.py:377). */
		async GetIVSData(ctx) {
			const device = requireAccount(ctx);

			return { IVSData: device.ivs_data || undefined };
		},

		/** ST token. Response: header only. Clears the IVSSyncFlag that GetAccountStatus reports (cleaninty §3.4). */
		async ReportIVSSync(ctx) {
			const device = requireAccount(ctx);

			ctx.db.run('UPDATE devices SET ivs_sync_flag = 0, updated_at = ? WHERE id = ?', [Date.now(), device.id]);

			return {};
		},

		/**
		 * ST token. Request: CountryCode (the header Country already carries the new value,
		 * cleaninty ias.py:413-420). Response: header only.
		 */
		async SetCountry(ctx) {
			const device = requireAccount(ctx);
			const country = normaliseCountry(ctx.get('CountryCode')) || (ctx.has('CountryCode') ? undefined : normaliseCountry(ctx.get('Country')));

			if (!country) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'CountryCode');
			}

			ctx.db.run('UPDATE devices SET country = ?, updated_at = ? WHERE id = ?', [country, Date.now(), device.id]);

			return {};
		},

		/**
		 * ST token. Format inferred: no client or server shows this call. GetAccountStatus reports
		 * EulaVersion / LatestEulaVersion as integers (cleaninty ecs.py:619-620), so the request is assumed
		 * to carry the agreed version as <EulaVersion>; without it the latest known version is recorded.
		 * Response: header only.
		 */
		async AgreeEULA(ctx) {
			const device = requireAccount(ctx);
			let version = ctx.getInt('EulaVersion');

			if (version === undefined) {
				version = ctx.getInt('AgreedEulaVersion');
			}

			if (version === undefined) {
				// ecs.latestEulaVersion is the ECS area's setting, when it defines one
				const latest = ctx.settings.get('ecs.latestEulaVersion', null);
				const latestNumber = latest === null || latest === undefined || latest === '' ? NaN : Number(latest);
				version = Number.isInteger(latestNumber) && latestNumber >= 0 ? latestNumber : (device.eula_version || 0);
				ctx.logger.info(`[IAS] AgreeEULA from ${device.device_id} without <EulaVersion> (elements: ${Object.keys(ctx.fields).join(', ')}); recorded version ${version}`);
			}

			if (version < 0 || version > 0x7FFFFFFF) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'EulaVersion');
			}

			const now = Date.now();
			ctx.db.run('UPDATE devices SET eula_version = ?, eula_agreed_at = ?, updated_at = ? WHERE id = ?', [version, now, now, device.id]);

			return {};
		},

		/**
		 * ST token. Request: ExtAccountId, NewPassword (cleaninty ias.py:442-443). Response: header only.
		 * Only an scrypt hash of NewPassword is stored. GetRegistrationInfo returns the latest ExtAccountId.
		 */
		async SetExternalAccount(ctx) {
			redactLoggedPasswords(ctx);

			const devices = devicesOf(ctx);
			const device = requireAccount(ctx);
			const id = text(ctx, 'ExtAccountId', 256);

			if (!id) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'ExtAccountId');
			}

			const accounts = devices.externalAccounts(device);
			const existing = accounts.find(entry => entry.ExtAccountId === id);
			const others = accounts.filter(entry => entry.ExtAccountId !== id);

			if (!existing && others.length >= MAX_EXTERNAL_ACCOUNTS) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'too many external accounts');
			}

			const now = Date.now();
			let passwordHash = existing ? existing.password_hash || null : null;

			if (ctx.has('NewPassword')) {
				const password = ctx.get('NewPassword') || '';
				passwordHash = password ? hashPassword(password.slice(0, 1024)) : null;
			}

			others.push({
				ExtAccountId: id,
				password_hash: passwordHash,
				created_at: existing && existing.created_at ? existing.created_at : now,
				updated_at: now
			});

			ctx.db.run('UPDATE devices SET external_accounts = ?, updated_at = ? WHERE id = ?', [JSON.stringify(others), now, device.id]);

			return {};
		},

		/**
		 * ST token. Request: ExtAccountId (cleaninty ias.py:460). Response: header only.
		 * Deleting an unknown ID succeeds: consoles may still remember links made with Nintendo's servers.
		 */
		async DeleteExternalAccount(ctx) {
			const devices = devicesOf(ctx);
			const device = requireAccount(ctx);
			const id = text(ctx, 'ExtAccountId', 256);

			if (!id) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'ExtAccountId');
			}

			const accounts = devices.externalAccounts(device);
			const remaining = accounts.filter(entry => entry.ExtAccountId !== id);

			if (remaining.length !== accounts.length) {
				ctx.db.run('UPDATE devices SET external_accounts = ?, updated_at = ? WHERE id = ?', [
					remaining.length ? JSON.stringify(remaining) : null, Date.now(), device.id
				]);
			}

			return {};
		},

		/**
		 * WT token. Request: Profile. Response (cleaninty ias.py:487-492): AccountAttributes repeated
		 * {AttributeName, AttributeValue} (note the Attribute prefix, unlike ECS {Name, Value}) and
		 * AccountAttribits (u64, optional). MOVE_ACCT returns MoveAccountTimes and MoveAccountLastMovedDate
		 * (ms since epoch; cleaninty _main.py:194-203 reads an empty value as 0).
		 * Format inferred: other profiles return the device's account attributes, and the position of
		 * AccountAttribits (no sample exists; cleaninty does not depend on element order).
		 */
		async GetAccountAttributesByProfile(ctx) {
			const device = requireAccount(ctx);
			const profile = text(ctx, 'Profile', 64) || '';
			let attributes;

			if (profile.toUpperCase() === 'MOVE_ACCT') {
				attributes = [
					{ AttributeName: 'MoveAccountTimes', AttributeValue: String(device.move_account_times || 0) },
					{ AttributeName: 'MoveAccountLastMovedDate', AttributeValue: device.last_moved_at ? String(device.last_moved_at) : '' }
				];
			} else {
				attributes = devicesOf(ctx).accountAttributes(device).map(attribute => ({
					AttributeName: String(attribute.Name),
					AttributeValue: attribute.Value === undefined || attribute.Value === null ? '' : String(attribute.Value)
				}));
			}

			return {
				AccountAttributes: attributes,
				AccountAttribits: 0
			};
		},

		/**
		 * Format inferred: no client or server shows the IAS variant. It mirrors ECS CheckECard
		 * (cleaninty ecs.py:409-422): request ECardId (+ repeated ECardAttributes names), response
		 * ECardAttributes repeated {Name, Value}. The card lookup is done by the ECS area
		 * (app.services.ecs.checkECard). Registered devices must send their token; unregistered ones may
		 * check a card (e.g. before registering).
		 */
		async CheckECard(ctx) {
			const { device, status } = devicesOf(ctx).authenticate(ctx);

			if (status === 'bad-account') {
				throw soapError('ACCOUNT_NOT_REGISTERED');
			}

			if (status === 'bad-token') {
				throw soapError('INVALID_DEVICE_TOKEN');
			}

			const ecardId = text(ctx, 'ECardId', 64);

			if (!ecardId) {
				return fail(ctx, ERRORS.INVALID_PARAMETER, 'ECardId');
			}

			const ecs = ctx.services.ecs;

			if (!ecs || typeof ecs.checkECard !== 'function') {
				ctx.logger.warn('[IAS] CheckECard: the ECS eCard service (app.services.ecs.checkECard) is not installed');
				return fail(ctx, ERRORS.ECARD_UNAVAILABLE);
			}

			const result = await ecs.checkECard(ctx.platform, ecardId, device || null);
			const attributes = (result && Array.isArray(result.attributes) ? result.attributes : []).map(attribute => ({
				Name: String(attribute.Name),
				Value: attribute.Value === undefined || attribute.Value === null ? '' : String(attribute.Value)
			}));

			if (!result || !result.found) {
				return fail(ctx, ERRORS.ECARD_INVALID);
			}

			if (!result.usable) {
				// ECS CheckECard clients still read the attributes of an unusable card (cleaninty ecs.py:418-422)
				return fail(ctx, ERRORS.ECARD_NOT_USABLE, null, { ECardAttributes: attributes });
			}

			return { ECardAttributes: attributes };
		}
	}
};
