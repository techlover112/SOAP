const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startTestApp, DEVICE_IDS } = require('./helpers');

// Second 3DS console (system transfer target) and a second Wii U
const CTR_TARGET = String((4n << 32n) | 0x11112222n);
const WUP_OTHER = String((5n << 32n) | 0x0BADF00Dn);

// Signed-call blobs: the server stores DeviceCert but does not verify signatures
const DEVICE_CERT = Buffer.alloc(0x180, 0x11).toString('base64');
const SIGNATURE = Buffer.alloc(60, 0x22).toString('base64');
const CERT_CHAIN = Buffer.alloc(0x180, 0x33).toString('base64');

const HEADERS = {
	ctr: { Region: 'USA', Country: 'US', Language: 'en' },
	wup: { Region: 'EUR', Country: 'DE' }
};

const COMMON = ['Version', 'DeviceId', 'MessageId', 'TimeStamp', 'ErrorCode'];
const COMMON_OK = [...COMMON, 'ServiceStandbyMode'];

const md5 = text => crypto.createHash('md5').update(text).digest('hex');

/** Names of the direct children of <ActionResponse>, in wire order. */
function topLevelNames(xml, action) {
	const start = xml.indexOf(`<${action}Response`);
	const inner = xml.slice(xml.indexOf('>', start) + 1, xml.lastIndexOf(`</${action}Response>`));
	const names = [];
	let depth = 0;

	for (const match of inner.matchAll(/<(\/?)([A-Za-z0-9_]+)[^>]*?(\/?)>/g)) {
		if (match[1]) {
			depth--;
		} else {
			if (depth === 0) {
				names.push(match[2]);
			}

			if (!match[3]) {
				depth++;
			}
		}
	}

	return names;
}

function asArray(value) {
	if (value === undefined || value === null) {
		return [];
	}

	return Array.isArray(value) ? value : [value];
}

function deviceRow(t, deviceId) {
	return t.app.db.get('SELECT * FROM devices WHERE device_id = ?', [deviceId]);
}

async function getChallenge(t, platform, deviceId = DEVICE_IDS[platform]) {
	const response = await t.soap('ias', 'GetChallenge', { DeviceId: deviceId, ...HEADERS[platform] }, { platform });

	assert.equal(response.body.ErrorCode, '0', response.xml);

	return response.body.Challenge;
}

/** 3DS Register exactly as cleaninty sends it (ias.py:157-162). */
async function register3ds(t, { deviceId = DEVICE_IDS.ctr, serial = 'CW40000001', action = 'Register', challenge } = {}) {
	const value = challenge === undefined ? await getChallenge(t, 'ctr', deviceId) : challenge;

	return t.soap('ias', action, {
		DeviceId: deviceId,
		...HEADERS.ctr,
		DeviceCert: DEVICE_CERT,
		SerialNumber: serial,
		RegisterRegion: 'USA',
		Signature: SIGNATURE,
		CertChain: CERT_CHAIN,
		Challenge: value
	}, { platform: 'ctr' });
}

/** Wii U GetRegistrationInfo exactly as Cemu sends it (napi_ec.cpp L209-241). */
async function registrationInfoWup(t, { deviceId = DEVICE_IDS.wup, challenge } = {}) {
	const value = challenge === undefined ? await getChallenge(t, 'wup', deviceId) : challenge;

	return t.soap('ias', 'GetRegistrationInfo', {
		DeviceId: deviceId,
		...HEADERS.wup,
		Challenge: value,
		Signature: SIGNATURE,
		CertChain: CERT_CHAIN,
		DeviceCert: DEVICE_CERT
	}, { platform: 'wup' });
}

/** Header fields of an account-level call (3DS order: DeviceToken, AccountId, Region, Country, Language). */
function account(registration, { form = 'ST', deviceId = DEVICE_IDS.ctr } = {}) {
	const token = form === 'WT' ? `WT-${md5(registration.DeviceToken)}` : `ST-${registration.DeviceToken}`;

	return { DeviceId: deviceId, DeviceToken: token, AccountId: registration.AccountId, ...HEADERS.ctr };
}

test('GetChallenge creates the device and returns a decimal challenge', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const response = await app.soap('ias', 'GetChallenge', { ...HEADERS.wup }, { platform: 'wup' });

	assert.equal(response.status, 200);
	assert.match(response.xml, /^<\?xml version="1.0" encoding="utf-8"\?>/);
	assert.match(response.xml, /<GetChallengeResponse xmlns="urn:ias.wsapi.broadon.com">/);
	assert.deepEqual(topLevelNames(response.xml, 'GetChallenge'), [...COMMON_OK, 'Challenge']);
	assert.equal(response.body.ErrorCode, '0');
	assert.equal(response.body.DeviceId, DEVICE_IDS.wup);
	assert.match(response.body.Challenge, /^\d+$/);

	const device = deviceRow(app, DEVICE_IDS.wup);
	assert.equal(device.platform, 'wup');
	assert.equal(device.status, 'U');
	assert.equal(device.challenge, response.body.Challenge);
	assert.equal(device.region, 'EUR');

	const invalid = await app.soap('ias', 'GetChallenge', { DeviceId: 'not-a-number' }, { platform: 'wup' });
	assert.equal(invalid.body.ErrorCode, '904');
	assert.equal(invalid.body.ErrorMessage, 'IAS - Invalid DeviceId');
});

test('Wii U: GetChallenge -> GetRegistrationInfo registers the console (Cemu flow)', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const first = await registrationInfoWup(app);

	assert.equal(first.body.ErrorCode, '0', first.xml);
	assert.deepEqual(topLevelNames(first.xml, 'GetRegistrationInfo'), [
		...COMMON_OK, 'AccountId', 'DeviceToken', 'DeviceTokenExpired', 'Country', 'ExtAccountId', 'DeviceStatus', 'Currency'
	]);
	assert.equal(first.body.AccountId, '100000001');
	assert.match(first.body.DeviceToken, /^[A-Za-z0-9]{21}$/);
	assert.equal(first.body.DeviceTokenExpired, 'false');
	assert.equal(first.body.Country, 'DE');
	assert.equal(first.body.ExtAccountId, '');
	assert.equal(first.body.DeviceStatus, 'R');
	assert.equal(first.body.Currency, 'EUR');
	assert.match(first.xml, /<ExtAccountId><\/ExtAccountId>/);

	const device = deviceRow(app, DEVICE_IDS.wup);
	assert.equal(device.status, 'R');
	assert.equal(device.device_cert, DEVICE_CERT);
	assert.equal(device.challenge, null, 'the challenge is single use');

	// Asking again returns the same account and token (how a console recovers a lost token)
	const second = await registrationInfoWup(app);
	assert.equal(second.body.AccountId, first.body.AccountId);
	assert.equal(second.body.DeviceToken, first.body.DeviceToken);

	// The Wii U sends the WT form (md5 of the token) to the account-level calls
	const ivs = await app.soap('ias', 'GetIVSData', {
		DeviceToken: `WT-${md5(first.body.DeviceToken)}`, AccountId: first.body.AccountId, ...HEADERS.wup
	}, { platform: 'wup' });
	assert.equal(ivs.body.ErrorCode, '0', ivs.xml);

	// A second console gets the next AccountId
	const other = await registrationInfoWup(app, { deviceId: WUP_OTHER });
	assert.equal(other.body.AccountId, '100000002');
});

test('GetRegistrationInfo answers 901 for unregistered consoles unless registration on lookup applies', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { settings } = app.app;

	settings.set('ias.registerOnLookup', false);
	let response = await registrationInfoWup(app);
	assert.equal(response.body.ErrorCode, '901');
	assert.equal(response.body.ErrorMessage, 'IAS - Device Id is not registered');
	assert.equal(response.body.AccountId, undefined);
	assert.deepEqual(topLevelNames(response.xml, 'GetRegistrationInfo'), [...COMMON, 'ErrorMessage', 'ServiceStandbyMode']);

	settings.set('ias.registerOnLookup', true);
	settings.set('ias.autoRegister', false);
	response = await registrationInfoWup(app);
	assert.equal(response.body.ErrorCode, '901', 'autoRegister off: only admin-created devices may register');

	// Devices added in the web UI may register even with ias.autoRegister off
	app.app.db.run('UPDATE devices SET created_by = \'admin\' WHERE device_id = ?', [DEVICE_IDS.wup]);
	response = await registrationInfoWup(app);
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.equal(response.body.DeviceStatus, 'R');
});

test('3DS: GetChallenge -> Register -> GetRegistrationInfo (cleaninty flow)', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const registered = await register3ds(app);

	assert.equal(registered.body.ErrorCode, '0', registered.xml);
	assert.deepEqual(topLevelNames(registered.xml, 'Register'), [
		...COMMON_OK, 'AccountId', 'DeviceToken', 'DeviceTokenExpired', 'Country', 'ExtAccountId', 'DeviceStatus', 'Currency'
	]);
	assert.equal(registered.body.Country, 'US');
	assert.equal(registered.body.Currency, 'USD');
	assert.equal(registered.body.DeviceStatus, 'R');

	const device = deviceRow(app, DEVICE_IDS.ctr);
	assert.equal(device.platform, 'ctr');
	assert.equal(device.status, 'R');
	assert.equal(device.account_id, registered.body.AccountId);
	assert.equal(device.serial_no, 'CW40000001');
	assert.equal(device.region, 'USA');
	assert.equal(device.language, 'en');
	assert.equal(device.device_cert, DEVICE_CERT);
	assert.equal(device.console_id, '0ABCDEF0');

	// ECS answered 902/903 -> the 3DS asks GetRegistrationInfo for its token (cleaninty §3.3)
	const lookup = await app.soap('ias', 'GetRegistrationInfo', {
		...HEADERS.ctr, DeviceCert: DEVICE_CERT, Signature: SIGNATURE, CertChain: CERT_CHAIN, Challenge: await getChallenge(app, 'ctr')
	}, { platform: 'ctr' });
	assert.equal(lookup.body.ErrorCode, '0');
	assert.equal(lookup.body.DeviceToken, registered.body.DeviceToken);
	assert.equal(lookup.body.AccountId, registered.body.AccountId);

	// Registering again issues a new token and keeps the AccountId
	const again = await register3ds(app);
	assert.equal(again.body.AccountId, registered.body.AccountId);
	assert.notEqual(again.body.DeviceToken, registered.body.DeviceToken);

	// With automatic registration off, unknown consoles cannot register
	app.app.settings.set('ias.autoRegister', false);
	const refused = await register3ds(app, { deviceId: CTR_TARGET });
	assert.equal(refused.body.ErrorCode, '906');
	assert.equal(deviceRow(app, CTR_TARGET).status, 'U');
});

test('strict challenge: unknown, reused and foreign challenges get 954', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	// Off (default): any Challenge value is accepted
	assert.equal((await registrationInfoWup(app, { challenge: '1' })).body.ErrorCode, '0');

	app.app.settings.set('ias.strictChallenge', true);

	const wrong = await registrationInfoWup(app, { challenge: '12345' });
	assert.equal(wrong.body.ErrorCode, '954');
	assert.equal(wrong.body.ErrorMessage, 'IAS - Invalid Challenge');

	const challenge = await getChallenge(app, 'wup');
	assert.equal((await registrationInfoWup(app, { challenge })).body.ErrorCode, '0');
	assert.equal((await registrationInfoWup(app, { challenge })).body.ErrorCode, '954', 'a challenge works once');

	// A challenge is bound to the DeviceId it was issued to
	const foreign = await getChallenge(app, 'wup', WUP_OTHER);
	assert.equal((await registrationInfoWup(app, { challenge: foreign })).body.ErrorCode, '954');

	// Expired challenges are refused too
	const late = await getChallenge(app, 'wup');
	app.app.db.run('UPDATE devices SET challenge_expires_at = ? WHERE device_id = ?', [Date.now() - 1, DEVICE_IDS.wup]);
	assert.equal((await registrationInfoWup(app, { challenge: late })).body.ErrorCode, '954');

	// Register and AccountTransfer are checked the same way
	assert.equal((await register3ds(app, { challenge: '999' })).body.ErrorCode, '954');
	assert.equal((await register3ds(app, { challenge: '999', action: 'AccountTransfer' })).body.ErrorCode, '954');
	assert.equal((await register3ds(app)).body.ErrorCode, '0');
});

test('account-level calls check the AccountId and accept ST and WT tokens', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	// Unregistered console
	const unregistered = await app.soap('ias', 'GetIVSData', { ...HEADERS.ctr }, { platform: 'ctr' });
	assert.equal(unregistered.body.ErrorCode, '901');

	const registration = (await register3ds(app)).body;
	const call = (action, fields, options) => app.soap('ias', action, fields, { platform: 'ctr', ...options });

	const noToken = await call('GetIVSData', { AccountId: registration.AccountId, ...HEADERS.ctr });
	assert.equal(noToken.body.ErrorCode, '903');
	assert.equal(noToken.body.ErrorMessage, 'IAS - Invalid device token');

	const badToken = await call('GetIVSData', { ...account(registration), DeviceToken: 'ST-wrongtoken' });
	assert.equal(badToken.body.ErrorCode, '903');

	const badWt = await call('GetIVSData', { ...account(registration), DeviceToken: `WT-${md5('wrong')}` });
	assert.equal(badWt.body.ErrorCode, '903');

	const badAccount = await call('GetIVSData', { ...account(registration), AccountId: '42' });
	assert.equal(badAccount.body.ErrorCode, '902');

	// 3DS token forms per method (cleaninty §3.1): ST for most calls, WT for GetAccountAttributesByProfile
	assert.equal((await call('GetIVSData', account(registration))).body.ErrorCode, '0');
	assert.equal((await call('GetAccountAttributesByProfile', { ...account(registration, { form: 'WT' }), Profile: 'MOVE_ACCT' })).body.ErrorCode, '0');
	// ...and both forms are accepted everywhere
	assert.equal((await call('GetIVSData', account(registration, { form: 'WT' }))).body.ErrorCode, '0');
	assert.equal((await call('GetAccountAttributesByProfile', { ...account(registration), Profile: 'MOVE_ACCT' })).body.ErrorCode, '0');

	// GetChallenge ignores whatever token is sent
	assert.equal((await call('GetChallenge', { ...account(registration, { form: 'WT' }), DeviceToken: 'WT-garbage' })).body.ErrorCode, '0');

	app.app.settings.set('ias.verifyDeviceToken', false);
	assert.equal((await call('GetIVSData', { ...HEADERS.ctr })).body.ErrorCode, '0', 'token check can be disabled');

	// The request log shows the account
	const logged = app.app.db.get('SELECT account_id FROM soap_log WHERE action = \'GetIVSData\' AND error_code = 0 ORDER BY id DESC LIMIT 1');
	assert.equal(logged.account_id, registration.AccountId);
});

test('IVS data round trip (SetIVSData, GetIVSData, ReportIVSSync)', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const registration = (await register3ds(app)).body;
	const call = (action, fields = {}) => app.soap('ias', action, { ...account(registration), ...fields }, { platform: 'ctr' });

	const empty = await call('GetIVSData');
	assert.equal(empty.body.ErrorCode, '0');
	assert.equal(empty.body.IVSData, undefined, 'IVSData is omitted when none is stored');
	assert.deepEqual(topLevelNames(empty.xml, 'GetIVSData'), COMMON_OK);

	// 0x130 bytes: 0x10 CMAC + 0x120 encrypted movable.sed (cleaninty §3.4)
	const blob = crypto.randomBytes(0x130);
	const set = await call('SetIVSData', { IVSData: blob.toString('base64') });
	assert.equal(set.body.ErrorCode, '0');
	assert.deepEqual(topLevelNames(set.xml, 'SetIVSData'), COMMON_OK);
	assert.ok(deviceRow(app, DEVICE_IDS.ctr).ivs_updated_at > 0);

	const got = await call('GetIVSData');
	assert.deepEqual(topLevelNames(got.xml, 'GetIVSData'), [...COMMON_OK, 'IVSData']);
	assert.deepEqual(Buffer.from(got.body.IVSData, 'base64'), blob);

	assert.equal((await call('SetIVSData', { IVSData: 'not base64!' })).body.ErrorCode, '905');
	assert.equal((await call('SetIVSData', {})).body.ErrorCode, '905');
	assert.equal((await call('SetIVSData', { IVSData: Buffer.alloc(32 * 1024).toString('base64') })).body.ErrorCode, '905');

	app.app.db.run('UPDATE devices SET ivs_sync_flag = 1 WHERE device_id = ?', [DEVICE_IDS.ctr]);
	const sync = await call('ReportIVSSync');
	assert.equal(sync.body.ErrorCode, '0');
	assert.deepEqual(topLevelNames(sync.xml, 'ReportIVSSync'), COMMON_OK);
	assert.equal(deviceRow(app, DEVICE_IDS.ctr).ivs_sync_flag, 0);
});

test('system transfer: MoveAccount + AccountTransfer move purchases, balance, IVS data and attributes', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { services, db } = app.app;

	const source = (await register3ds(app, { serial: 'CW40000001' })).body;
	const target = (await register3ds(app, { deviceId: CTR_TARGET, serial: 'CW40000002' })).body;
	const sourceRow = deviceRow(app, DEVICE_IDS.ctr);
	const targetRow = deviceRow(app, CTR_TARGET);

	services.purchases.create({ platform: 'ctr', ticket_id: '1125899906842625', title_id: '0004000000030800', device_ref: sourceRow.id });
	services.purchases.create({ platform: 'ctr', ticket_id: '1125899906842626', title_id: '0004000000030900', device_ref: sourceRow.id });
	services.purchases.create({ platform: 'ctr', ticket_id: '1125899906842627', title_id: '0004000000031000', device_ref: targetRow.id });
	db.run('UPDATE devices SET balance = 500, account_attributes = ? WHERE id = ?', [JSON.stringify([{ Name: 'SOURCE_ATTR', Value: '1' }]), sourceRow.id]);
	db.run('UPDATE devices SET balance = 25, account_attributes = ? WHERE id = ?', [JSON.stringify([{ Name: 'TARGET_ATTR', Value: '2' }]), targetRow.id]);

	const ivs = crypto.randomBytes(0x130).toString('base64');
	const call = (action, fields = {}) => app.soap('ias', action, { ...account(source), ...fields }, { platform: 'ctr' });
	assert.equal((await call('SetIVSData', { IVSData: ivs })).body.ErrorCode, '0');

	const move = fields => call('MoveAccount', {
		TargetDeviceId: CTR_TARGET, TargetAccountId: target.AccountId, TargetDeviceToken: target.DeviceToken, ...fields
	});

	// Validation failures
	assert.equal((await move({ TargetDeviceToken: 'wrong' })).body.ErrorCode, '907');
	assert.equal((await move({ TargetAccountId: '1' })).body.ErrorCode, '907');
	assert.equal((await move({ TargetDeviceId: String((4n << 32n) | 0x99n) })).body.ErrorCode, '907');
	assert.equal((await move({ TargetDeviceId: DEVICE_IDS.ctr, TargetAccountId: source.AccountId, TargetDeviceToken: source.DeviceToken })).body.ErrorCode, '907');
	assert.equal((await move({ TargetDeviceId: 'abc' })).body.ErrorCode, '905');

	// Dry run (cleaninty sends CheckOnly=true first)
	const check = await move({ CheckOnly: 'true' });
	assert.equal(check.body.ErrorCode, '0', check.xml);
	assert.deepEqual(topLevelNames(check.xml, 'MoveAccount'), COMMON_OK);
	assert.equal(deviceRow(app, CTR_TARGET).status, 'R', 'CheckOnly changes nothing');

	const moved = await move();
	assert.equal(moved.body.ErrorCode, '0');
	let targetNow = deviceRow(app, CTR_TARGET);
	assert.equal(targetNow.status, 'P');
	assert.equal(targetNow.transfer_from_ref, sourceRow.id);
	assert.equal((await move()).body.ErrorCode, '0', 'repeating the call for the same target is fine');

	// Target: GetAccountStatus says P -> GetChallenge + AccountTransfer -> T
	const transfer = await register3ds(app, { deviceId: CTR_TARGET, serial: 'CW40000002', action: 'AccountTransfer' });
	assert.equal(transfer.body.ErrorCode, '0', transfer.xml);
	assert.deepEqual(topLevelNames(transfer.xml, 'AccountTransfer'), [
		...COMMON_OK, 'AccountId', 'DeviceToken', 'DeviceTokenExpired', 'Country', 'ExtAccountId', 'DeviceStatus', 'Currency'
	]);
	assert.equal(transfer.body.DeviceStatus, 'T');
	assert.equal(transfer.body.AccountId, target.AccountId);

	targetNow = deviceRow(app, CTR_TARGET);
	const sourceNow = deviceRow(app, DEVICE_IDS.ctr);
	assert.equal(targetNow.status, 'T');
	assert.equal(targetNow.transfer_from_ref, null);
	assert.equal(targetNow.balance, 525);
	assert.equal(targetNow.ivs_data, ivs);
	assert.equal(targetNow.ivs_sync_flag, 1);
	assert.equal(targetNow.move_account_times, 1);
	assert.ok(targetNow.last_moved_at > 0);
	assert.deepEqual(services.devices.accountAttributes(targetNow).map(entry => entry.Name).sort(), ['SOURCE_ATTR', 'TARGET_ATTR']);
	assert.equal(db.get('SELECT COUNT(*) AS c FROM purchases WHERE device_ref = ?', [targetRow.id]).c, 3);
	assert.equal(db.get('SELECT COUNT(*) AS c FROM purchases WHERE device_ref = ?', [sourceRow.id]).c, 0);

	assert.equal(sourceNow.status, 'U');
	assert.equal(sourceNow.device_token, null);
	assert.equal(sourceNow.balance, 0);
	assert.equal(sourceNow.ivs_data, null);
	assert.equal(sourceNow.transferred_to_ref, targetRow.id);

	// The source's old token no longer works
	assert.equal((await call('GetIVSData')).body.ErrorCode, '901');

	// The target sees the move and pulls the IVS data (IVSSyncFlag flow, cleaninty §3.4)
	const targetAccount = { ...account(transfer.body, { deviceId: CTR_TARGET }) };
	const attributes = await app.soap('ias', 'GetAccountAttributesByProfile', {
		...account(transfer.body, { form: 'WT', deviceId: CTR_TARGET }), Profile: 'MOVE_ACCT'
	}, { platform: 'ctr' });
	const values = Object.fromEntries(asArray(attributes.body.AccountAttributes).map(entry => [entry.AttributeName, entry.AttributeValue]));
	assert.equal(values.MoveAccountTimes, '1');
	assert.equal(values.MoveAccountLastMovedDate, String(targetNow.last_moved_at));

	const pulled = await app.soap('ias', 'GetIVSData', targetAccount, { platform: 'ctr' });
	assert.equal(pulled.body.IVSData, ivs);
	assert.equal((await app.soap('ias', 'ReportIVSSync', targetAccount, { platform: 'ctr' })).body.ErrorCode, '0');
	assert.equal(deviceRow(app, CTR_TARGET).ivs_sync_flag, 0);
});

test('Unregister keeps the AccountId and purchases for a later Register', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { services, db } = app.app;

	const registration = (await register3ds(app)).body;
	const device = deviceRow(app, DEVICE_IDS.ctr);
	services.purchases.create({ platform: 'ctr', ticket_id: '1125899906842700', title_id: '0004000000030800', device_ref: device.id });

	const response = await app.soap('ias', 'Unregister', {
		...account(registration), DeviceCert: DEVICE_CERT, SerialNumber: 'CW40000001', Signature: SIGNATURE,
		CertChain: CERT_CHAIN, Challenge: await getChallenge(app, 'ctr')
	}, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(topLevelNames(response.xml, 'Unregister'), COMMON_OK);

	const after = deviceRow(app, DEVICE_IDS.ctr);
	assert.equal(after.status, 'U');
	assert.equal(after.device_token, null);
	assert.equal(after.account_id, registration.AccountId);
	assert.equal(db.get('SELECT device_ref FROM purchases WHERE ticket_id = ?', ['1125899906842700']).device_ref, device.id);

	assert.equal((await app.soap('ias', 'GetIVSData', account(registration), { platform: 'ctr' })).body.ErrorCode, '901');

	const again = await register3ds(app);
	assert.equal(again.body.AccountId, registration.AccountId);
});

test('SetCountry and AgreeEULA update the account', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const registration = (await register3ds(app)).body;
	// SetCountry: the header already carries the new country (cleaninty ias.py:413-420)
	const country = await app.soap('ias', 'SetCountry', { ...account(registration), Country: 'GB', CountryCode: 'GB' }, { platform: 'ctr' });
	assert.equal(country.body.ErrorCode, '0');
	assert.deepEqual(topLevelNames(country.xml, 'SetCountry'), COMMON_OK);
	assert.equal(deviceRow(app, DEVICE_IDS.ctr).country, 'GB');
	assert.equal((await app.soap('ias', 'SetCountry', { ...account(registration), CountryCode: '1!' }, { platform: 'ctr' })).body.ErrorCode, '905');

	const eula = await app.soap('ias', 'AgreeEULA', { ...account(registration), EulaVersion: '3' }, { platform: 'ctr' });
	assert.equal(eula.body.ErrorCode, '0');
	assert.deepEqual(topLevelNames(eula.xml, 'AgreeEULA'), COMMON_OK);
	let device = deviceRow(app, DEVICE_IDS.ctr);
	assert.equal(device.eula_version, 3);
	assert.ok(device.eula_agreed_at > 0);

	// Without a version element the agreement is still recorded
	assert.equal((await app.soap('ias', 'AgreeEULA', account(registration), { platform: 'ctr' })).body.ErrorCode, '0');
	device = deviceRow(app, DEVICE_IDS.ctr);
	assert.equal(device.eula_version, 3);
});

test('external accounts: the password is never stored or returned in clear text', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { db } = app.app;
	const password = 'hunter2-super-secret';

	const registration = (await register3ds(app)).body;
	const call = (action, fields) => app.soap('ias', action, { ...account(registration), ...fields }, { platform: 'ctr' });

	const set = await call('SetExternalAccount', { ExtAccountId: 'nnid-user', NewPassword: password });
	assert.equal(set.body.ErrorCode, '0', set.xml);
	assert.deepEqual(topLevelNames(set.xml, 'SetExternalAccount'), COMMON_OK);
	await new Promise(resolve => setTimeout(resolve, 20));

	const stored = deviceRow(app, DEVICE_IDS.ctr).external_accounts;
	assert.ok(!stored.includes(password));
	assert.match(JSON.parse(stored)[0].password_hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);

	const logged = db.all('SELECT request_xml FROM soap_log WHERE action = \'SetExternalAccount\'');
	assert.equal(logged.length, 1);
	assert.ok(!logged[0].request_xml.includes(password), 'the request log does not keep the password');
	assert.match(logged[0].request_xml, /NewPassword>\[redacted\]</);

	assert.equal((await call('SetExternalAccount', { ExtAccountId: 'second' })).body.ErrorCode, '0');
	assert.equal((await call('SetExternalAccount', {})).body.ErrorCode, '905');

	// GetRegistrationInfo reports the latest external account
	const lookup = await app.soap('ias', 'GetRegistrationInfo', {
		...HEADERS.ctr, DeviceCert: DEVICE_CERT, Signature: SIGNATURE, CertChain: CERT_CHAIN, Challenge: await getChallenge(app, 'ctr')
	}, { platform: 'ctr' });
	assert.equal(lookup.body.ExtAccountId, 'second');
	assert.ok(!lookup.xml.includes(password));

	// The admin API shows only whether a password is set
	const admin = await app.admin();
	const detail = await admin.get(`devices/${deviceRow(app, DEVICE_IDS.ctr).id}`);
	assert.equal(detail.status, 200);
	assert.deepEqual(detail.data.external_accounts.map(entry => [entry.ExtAccountId, entry.password_set]), [['nnid-user', true], ['second', false]]);
	assert.ok(!JSON.stringify(detail.data).includes('scrypt'));
	assert.ok(!JSON.stringify(detail.data).includes(password));

	const removed = await call('DeleteExternalAccount', { ExtAccountId: 'second' });
	assert.equal(removed.body.ErrorCode, '0');
	assert.deepEqual(topLevelNames(removed.xml, 'DeleteExternalAccount'), COMMON_OK);
	assert.equal((await call('DeleteExternalAccount', { ExtAccountId: 'never-linked' })).body.ErrorCode, '0', 'unknown IDs are ignored');
	assert.equal((await call('DeleteExternalAccount', {})).body.ErrorCode, '905');
	assert.deepEqual(JSON.parse(deviceRow(app, DEVICE_IDS.ctr).external_accounts).map(entry => entry.ExtAccountId), ['nnid-user']);
});

test('GetAccountAttributesByProfile uses AttributeName/AttributeValue pairs', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const registration = (await register3ds(app)).body;
	const call = profile => app.soap('ias', 'GetAccountAttributesByProfile', { ...account(registration, { form: 'WT' }), Profile: profile }, { platform: 'ctr' });

	const move = await call('MOVE_ACCT');
	assert.equal(move.body.ErrorCode, '0');
	assert.deepEqual(topLevelNames(move.xml, 'GetAccountAttributesByProfile'), [...COMMON_OK, 'AccountAttributes', 'AccountAttributes', 'AccountAttribits']);
	assert.match(move.xml, /<AccountAttributes><AttributeName>MoveAccountTimes<\/AttributeName><AttributeValue>0<\/AttributeValue><\/AccountAttributes>/);
	assert.match(move.xml, /<AccountAttributes><AttributeName>MoveAccountLastMovedDate<\/AttributeName><AttributeValue><\/AttributeValue><\/AccountAttributes>/);
	assert.equal(move.body.AccountAttribits, '0');

	app.app.db.run('UPDATE devices SET account_attributes = ? WHERE device_id = ?', [
		JSON.stringify([{ Name: 'LOYALTY_LOGIN_NAME', Value: 'player' }, { Name: 'EMPTY', Value: null }]), DEVICE_IDS.ctr
	]);
	const other = await call('ACCOUNT');
	assert.deepEqual(asArray(other.body.AccountAttributes), [
		{ AttributeName: 'LOYALTY_LOGIN_NAME', AttributeValue: 'player' },
		{ AttributeName: 'EMPTY', AttributeValue: '' }
	]);
});

test('CheckECard delegates to the ECS eCard service', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { services } = app.app;
	const original = services.ecs;
	// Swap app.services.ecs (the ECS area's service, when installed) for a stub
	const setEcs = value => {
		services.ecs = value;
	};
	t.after(() => setEcs(original));

	const registration = (await register3ds(app)).body;
	const call = fields => app.soap('ias', 'CheckECard', { ...account(registration), ...fields }, { platform: 'ctr' });

	setEcs(undefined);
	const missing = await call({ ECardId: '123456789012345' });
	assert.equal(missing.body.ErrorCode, '908');
	assert.equal(missing.body.ErrorMessage, 'IAS - eCard service is not available');

	const calls = [];
	setEcs({
		...(original || {}),
		checkECard(platform, ecardId, device) {
			calls.push({ platform, ecardId, device: device && device.device_id });

			if (ecardId === '111') {
				return { found: true, usable: true, attributes: [{ Name: 'Amount', Value: 1000 }, { Name: 'Currency', Value: 'USD' }] };
			}

			if (ecardId === '222') {
				return { found: true, usable: false, attributes: [{ Name: 'Status', Value: 'USED' }] };
			}

			return { found: false, usable: false, attributes: [] };
		}
	});

	const ok = await call({ ECardId: '111' });
	assert.equal(ok.body.ErrorCode, '0', ok.xml);
	assert.deepEqual(topLevelNames(ok.xml, 'CheckECard'), [...COMMON_OK, 'ECardAttributes', 'ECardAttributes']);
	assert.deepEqual(asArray(ok.body.ECardAttributes), [{ Name: 'Amount', Value: '1000' }, { Name: 'Currency', Value: 'USD' }]);
	assert.deepEqual(calls[0], { platform: 'ctr', ecardId: '111', device: DEVICE_IDS.ctr });

	const used = await call({ ECardId: '222' });
	assert.equal(used.body.ErrorCode, '910');
	assert.deepEqual(asArray(used.body.ECardAttributes), [{ Name: 'Status', Value: 'USED' }]);

	assert.equal((await call({ ECardId: '333' })).body.ErrorCode, '909');
	assert.equal((await call({})).body.ErrorCode, '905');
	assert.equal((await call({ ECardId: '111', DeviceToken: 'ST-wrong' })).body.ErrorCode, '903');

	// Consoles without an account may check a card
	const anonymous = await app.soap('ias', 'CheckECard', { DeviceId: CTR_TARGET, ...HEADERS.ctr, ECardId: '111' }, { platform: 'ctr' });
	assert.equal(anonymous.body.ErrorCode, '0');
});
