const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startTestApp, makeTicket, DEVICE_IDS } = require('./helpers');

const CTR_OTHER = String((4n << 32n) | 0x11112222n);
const DEVICE_CERT = Buffer.alloc(0x180, 0x11).toString('base64');

/** Register a 3DS through IAS (GetChallenge + Register) and return { AccountId, DeviceToken }. */
async function registerCtr(t, deviceId = DEVICE_IDS.ctr) {
	const headers = { DeviceId: deviceId, Region: 'USA', Country: 'US', Language: 'en' };
	const challenge = (await t.soap('ias', 'GetChallenge', headers, { platform: 'ctr' })).body.Challenge;
	const response = await t.soap('ias', 'Register', {
		...headers, DeviceCert: DEVICE_CERT, SerialNumber: 'CW40000001', RegisterRegion: 'USA',
		Signature: 'AAAA', CertChain: 'AAAA', Challenge: challenge
	}, { platform: 'ctr' });

	assert.equal(response.body.ErrorCode, '0', response.xml);

	return response.body;
}

function ias(t, action, deviceId, token, accountId, fields = {}, platform = 'ctr') {
	return t.soap('ias', action, { DeviceId: deviceId, DeviceToken: token ? `ST-${token}` : undefined, AccountId: accountId, ...fields }, { platform });
}

test('devices API requires a session and the CSRF token', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	assert.equal((await app.fetch('/admin/api/devices')).status, 401);
	assert.equal((await app.fetch('/admin/api/devices/1')).status, 401);

	const admin = await app.admin();
	const noCsrf = await app.fetch('/admin/api/devices', {
		method: 'POST',
		headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' },
		body: JSON.stringify({ platform: 'wup', console_id: '12345678' })
	});
	assert.equal(noCsrf.status, 403);

	const list = await admin.get('devices');
	assert.equal(list.status, 200);
	assert.deepEqual(list.data, { items: [], total: 0 });
});

test('POST /devices pre-creates consoles from a console ID or a DeviceId', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();

	const created = await admin.post('devices', { platform: 'wup', console_id: '0x12345678', country: 'de', region: 'eur', language: 'DE', serial_no: 'FW123', notes: 'living room' });
	assert.equal(created.status, 201, JSON.stringify(created.data));
	const device = created.data.device;
	assert.equal(device.device_id, DEVICE_IDS.wup, 'DeviceId = 5 << 32 | console ID');
	assert.equal(device.platform, 'wup');
	assert.equal(device.console_id, '12345678');
	assert.equal(device.status, 'U');
	assert.equal(device.created_by, 'admin');
	assert.equal(device.country, 'DE');
	assert.equal(device.region, 'EUR');
	assert.equal(device.language, 'de');
	assert.equal(device.token_set, false);
	assert.equal(device.device_token, undefined);

	const byDeviceId = await admin.post('devices', { device_id: DEVICE_IDS.ctr });
	assert.equal(byDeviceId.status, 201);
	assert.equal(byDeviceId.data.device.platform, 'ctr');
	assert.equal(byDeviceId.data.device.console_id, '0ABCDEF0');

	assert.equal((await admin.post('devices', { platform: 'wup', console_id: '12345678' })).status, 409);
	assert.equal((await admin.post('devices', { platform: 'wup', console_id: 'xyz' })).status, 400);
	assert.equal((await admin.post('devices', { platform: 'wup', console_id: '123456789' })).status, 400);
	assert.equal((await admin.post('devices', { platform: 'wii', console_id: '1' })).status, 400);
	assert.equal((await admin.post('devices', { device_id: '12345' })).status, 400, 'device type 0 is not a console we serve');
	assert.equal((await admin.post('devices', { device_id: '99999999999999999999999' })).status, 400);
	assert.equal((await admin.post('devices', { device_id: CTR_OTHER, platform: 'wup' })).status, 400, 'platform must match the DeviceId');
	assert.equal((await admin.post('devices', { device_id: CTR_OTHER, region: 'MARS' })).status, 400);
	assert.equal((await admin.post('devices', { device_id: CTR_OTHER, country: 'USA1' })).status, 400);

	// A pre-created console may register even when automatic registration is off
	app.app.settings.set('ias.autoRegister', false);
	const registration = await registerCtr(app);
	assert.match(registration.DeviceToken, /^[A-Za-z0-9]{21}$/);

	const refused = await app.soap('ias', 'Register', { DeviceId: CTR_OTHER, Challenge: '1' }, { platform: 'ctr' });
	assert.equal(refused.body.ErrorCode, '906');
});

test('GET /devices filters, searches and never returns tokens', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();

	const ctr = await registerCtr(app);
	await registerCtr(app, CTR_OTHER);
	await app.soap('ias', 'GetChallenge', {}, { platform: 'wup' });

	const all = await admin.get('devices');
	assert.equal(all.status, 200);
	assert.equal(all.data.total, 3);

	for (const item of all.data.items) {
		for (const key of ['device_token', 'device_token_md5', 'challenge', 'device_cert', 'ivs_data', 'external_accounts']) {
			assert.equal(item[key], undefined, `${key} is not listed`);
		}

		assert.equal(typeof item.token_set, 'boolean');
		assert.equal(typeof item.purchases_count, 'number');
	}

	assert.ok(!JSON.stringify(all.data).includes(ctr.DeviceToken));
	assert.equal(all.data.items.find(item => item.device_id === DEVICE_IDS.ctr).token_set, true);
	assert.equal(all.data.items.find(item => item.device_id === DEVICE_IDS.wup).token_set, false);

	assert.equal((await admin.get('devices', { query: { platform: 'ctr' } })).data.total, 2);
	assert.equal((await admin.get('devices', { query: { status: 'U' } })).data.total, 1);
	assert.equal((await admin.get('devices', { query: { status: 'r', platform: 'ctr' } })).data.total, 2);

	const byConsole = await admin.get('devices', { query: { q: '0xabcdef' } });
	assert.deepEqual(byConsole.data.items.map(item => item.device_id), [DEVICE_IDS.ctr]);
	assert.deepEqual((await admin.get('devices', { query: { q: ctr.AccountId } })).data.items.map(item => item.device_id), [DEVICE_IDS.ctr]);
	assert.equal((await admin.get('devices', { query: { q: 'CW4000' } })).data.total, 2, 'serial numbers are searchable');
	assert.equal((await admin.get('devices', { query: { q: '%' } })).data.total, 0, 'LIKE wildcards are literal');

	const page = await admin.get('devices', { query: { limit: 1, offset: 1 } });
	assert.equal(page.data.items.length, 1);
	assert.equal(page.data.total, 3);

	assert.equal((await admin.get('devices', { query: { status: 'X' } })).status, 400);
	assert.equal((await admin.get('devices', { query: { platform: 'wii' } })).status, 400);
});

test('device detail, edit, register, unregister, reset token and claim purchases', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const { services, db } = app.app;

	// A personal ticket for the Wii U console arrives before the console is known
	const { ticket } = services.tickets.importTicket(makeTicket({ ticketId: '1407374883553281', titleId: '0005000010101A00', consoleId: 0x12345678 }));
	const purchase = services.purchases.onTicketImported(ticket);
	assert.equal(purchase.device_ref, null);

	const created = (await admin.post('devices', { platform: 'wup', console_id: '12345678' })).data.device;
	const base = `devices/${created.id}`;

	const claim = await admin.post(`${base}/claim-purchases`);
	assert.equal(claim.status, 200);
	assert.equal(claim.data.claimed, 1);
	assert.equal(claim.data.stats.purchases, 1);
	assert.equal(claim.data.stats.active_purchases, 1);

	// Register from the web UI: the token is returned once
	const registered = await admin.post(`${base}/register`);
	assert.equal(registered.status, 200);
	assert.match(registered.data.token, /^[A-Za-z0-9]{21}$/);
	assert.equal(registered.data.token_md5, crypto.createHash('md5').update(registered.data.token).digest('hex'));
	assert.equal(registered.data.device.status, 'R');
	assert.equal(registered.data.device.token_set, true);
	assert.match(registered.data.device.account_id, /^\d+$/);
	const token = registered.data.token;
	const accountId = registered.data.device.account_id;

	// The console uses it (also fills the request log shown in the detail)
	const ivsCall = await ias(app, 'GetIVSData', DEVICE_IDS.wup, token, accountId, {}, 'wup');
	assert.equal(ivsCall.body.ErrorCode, '0');

	const detail = await admin.get(base);
	assert.equal(detail.status, 200);
	assert.ok(!JSON.stringify(detail.data).includes(token), 'detail never includes the token');
	assert.equal(detail.data.device.currency, 'USD');
	assert.equal(detail.data.stats.transactions === null || typeof detail.data.stats.transactions === 'number', true);
	assert.equal(detail.data.ivs.present, false);
	assert.deepEqual(detail.data.account_attributes, []);
	assert.deepEqual(detail.data.external_accounts, []);
	assert.equal(detail.data.transfer.from, null);
	const logged = detail.data.soap_log.find(entry => entry.action === 'GetIVSData');
	assert.ok(logged, 'recent SOAP requests are listed');
	assert.equal(logged.service, 'ias');
	assert.equal(logged.error_code, 0);
	assert.equal(logged.request_xml, undefined, 'request bodies are not part of the detail');

	// :id may also be the full DeviceId
	assert.equal((await admin.get(`devices/${DEVICE_IDS.wup}`)).data.device.id, created.id);
	assert.equal((await admin.get('devices/999')).status, 404);
	assert.equal((await admin.get('devices/abc')).status, 400);

	// Reset token: old token stops working, the new one works
	const reset = await admin.post(`${base}/reset-token`);
	assert.equal(reset.status, 200);
	assert.notEqual(reset.data.token, token);
	assert.equal((await ias(app, 'GetIVSData', DEVICE_IDS.wup, token, accountId, {}, 'wup')).body.ErrorCode, '903');
	assert.equal((await ias(app, 'GetIVSData', DEVICE_IDS.wup, reset.data.token, accountId, {}, 'wup')).body.ErrorCode, '0');

	// Edit
	const edited = await admin.put(base, {
		country: 'gb', region: 'eur', language: 'EN', serial_no: 'FW400', balance: 1500, eula_version: 2,
		account_attributes: [{ Name: 'LOYALTY_LOGIN_NAME', Value: 'player' }, { Name: 'FLAG', Value: 1 }], notes: 'note'
	});
	assert.equal(edited.status, 200, JSON.stringify(edited.data));
	assert.equal(edited.data.device.country, 'GB');
	assert.equal(edited.data.device.region, 'EUR');
	assert.equal(edited.data.device.language, 'en');
	assert.equal(edited.data.device.serial_no, 'FW400');
	assert.equal(edited.data.device.balance, 1500);
	assert.equal(edited.data.device.eula_version, 2);
	assert.equal(edited.data.device.notes, 'note');
	assert.equal(edited.data.device.currency, 'GBP');
	assert.deepEqual(edited.data.account_attributes, [{ Name: 'LOYALTY_LOGIN_NAME', Value: 'player' }, { Name: 'FLAG', Value: '1' }]);

	// The console sees the attributes through IAS
	const attributes = await ias(app, 'GetAccountAttributesByProfile', DEVICE_IDS.wup, reset.data.token, accountId, { Profile: 'ACCOUNT' }, 'wup');
	assert.match(attributes.xml, /<AttributeName>LOYALTY_LOGIN_NAME<\/AttributeName><AttributeValue>player<\/AttributeValue>/);

	for (const bad of [{ region: 'MARS' }, { country: '12' }, { language: 'eng' }, { status: 'X' }, { balance: -1 }, { balance: 1.5 },
		{ eula_version: 'x' }, { account_attributes: 'x' }, { account_attributes: [{ Value: 'no name' }] }, { serial_no: 'x'.repeat(40) }]) {
		assert.equal((await admin.put(base, bad)).status, 400, JSON.stringify(bad));
	}

	assert.equal((await admin.put(base, { account_attributes: null })).data.account_attributes.length, 0);

	// Status changes: U unregisters (token cleared), R registers again with a new token
	const unregistered = await admin.put(base, { status: 'U' });
	assert.equal(unregistered.data.device.status, 'U');
	assert.equal(unregistered.data.device.token_set, false);
	assert.equal(unregistered.data.device.account_id, accountId, 'the AccountId is kept');
	assert.equal((await admin.post(`${base}/reset-token`)).status, 409);

	const reRegistered = await admin.put(base, { status: 'R' });
	assert.equal(reRegistered.data.device.status, 'R');
	assert.equal(reRegistered.data.device.token_set, true);
	assert.equal(reRegistered.data.device.account_id, accountId);

	const unregister = await admin.post(`${base}/unregister`);
	assert.equal(unregister.data.device.status, 'U');
	assert.equal(db.get('SELECT device_ref FROM purchases WHERE id = ?', [purchase.id]).device_ref, created.id, 'purchases stay with the device');
});

test('IVS download/delete, external accounts and device deletion', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const { services, db } = app.app;

	const registration = await registerCtr(app);
	const device = services.devices.findByDeviceId(DEVICE_IDS.ctr);
	const base = `devices/${device.id}`;
	const blob = crypto.randomBytes(0x130);

	assert.equal((await ias(app, 'SetIVSData', DEVICE_IDS.ctr, registration.DeviceToken, registration.AccountId, { IVSData: blob.toString('base64') })).body.ErrorCode, '0');
	assert.equal((await ias(app, 'SetExternalAccount', DEVICE_IDS.ctr, registration.DeviceToken, registration.AccountId, { ExtAccountId: 'ext-1', NewPassword: 'pa55word' })).body.ErrorCode, '0');

	const detail = await admin.get(base);
	assert.equal(detail.data.ivs.present, true);
	assert.equal(detail.data.ivs.size, 0x130);
	assert.equal(detail.data.device.ivs_present, true);
	assert.deepEqual(detail.data.external_accounts.map(entry => ({ id: entry.ExtAccountId, password: entry.password_set })), [{ id: 'ext-1', password: true }]);
	assert.ok(!JSON.stringify(detail.data).includes('pa55word'));
	assert.ok(!JSON.stringify(detail.data).includes('password_hash'));

	const downloaded = await admin.call('GET', `${base}/ivs`, undefined, { raw: true });
	assert.equal(downloaded.status, 200);
	assert.deepEqual(downloaded.body, blob);
	assert.match(downloaded.headers.get('content-disposition'), /^attachment; filename="ivs-\d+\.bin"$/);

	const cleared = await admin.del(`${base}/ivs`);
	assert.equal(cleared.status, 200);
	assert.equal(cleared.data.ivs.present, false);
	assert.equal((await admin.call('GET', `${base}/ivs`, undefined, { raw: true })).status, 404);

	// Deleting a device keeps its purchases, unassigned
	const purchase = services.purchases.create({ platform: 'ctr', ticket_id: '1125899906842625', title_id: '0004000000030800', device_ref: device.id });
	const removed = await admin.del(base);
	assert.equal(removed.status, 200);
	assert.equal(removed.data.unassigned_purchases, 1);
	assert.equal(db.get('SELECT device_ref FROM purchases WHERE id = ?', [purchase.id]).device_ref, null);
	assert.equal((await admin.get(base)).status, 404);
	assert.equal((await admin.del(base)).status, 404);

	// The console is added back (unregistered) on its next request
	const again = await ias(app, 'GetIVSData', DEVICE_IDS.ctr, registration.DeviceToken, registration.AccountId);
	assert.equal(again.body.ErrorCode, '901');
});

test('device detail shows a pending and a completed system transfer', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const { services } = app.app;

	const source = await registerCtr(app);
	const target = await registerCtr(app, CTR_OTHER);
	const sourceRow = services.devices.findByDeviceId(DEVICE_IDS.ctr);
	const targetRow = services.devices.findByDeviceId(CTR_OTHER);

	const move = await ias(app, 'MoveAccount', DEVICE_IDS.ctr, source.DeviceToken, source.AccountId, {
		TargetDeviceId: CTR_OTHER, TargetAccountId: target.AccountId, TargetDeviceToken: target.DeviceToken
	});
	assert.equal(move.body.ErrorCode, '0');

	const pending = await admin.get(`devices/${targetRow.id}`);
	assert.equal(pending.data.device.status, 'P');
	assert.equal(pending.data.transfer.from.device_id, DEVICE_IDS.ctr);
	assert.deepEqual((await admin.get(`devices/${sourceRow.id}`)).data.transfer.pending_targets.map(entry => entry.device_id), [CTR_OTHER]);

	// Setting the target back to R from the web UI cancels the transfer
	const cancelled = await admin.put(`devices/${targetRow.id}`, { status: 'R' });
	assert.equal(cancelled.data.device.status, 'R');
	assert.equal(cancelled.data.transfer.from, null);
	assert.equal(cancelled.data.device.token_set, true, 'the token is kept');

	// Move again and let the target complete it
	assert.equal((await ias(app, 'MoveAccount', DEVICE_IDS.ctr, source.DeviceToken, source.AccountId, {
		TargetDeviceId: CTR_OTHER, TargetAccountId: target.AccountId, TargetDeviceToken: target.DeviceToken
	})).body.ErrorCode, '0');
	const challenge = (await app.soap('ias', 'GetChallenge', { DeviceId: CTR_OTHER }, { platform: 'ctr' })).body.Challenge;
	const transfer = await app.soap('ias', 'AccountTransfer', {
		DeviceId: CTR_OTHER, Region: 'USA', Country: 'US', Language: 'en', DeviceCert: DEVICE_CERT, SerialNumber: 'CW40000002',
		RegisterRegion: 'USA', Signature: 'AAAA', CertChain: 'AAAA', Challenge: challenge
	}, { platform: 'ctr' });
	assert.equal(transfer.body.DeviceStatus, 'T');

	const sourceDetail = await admin.get(`devices/${sourceRow.id}`);
	assert.equal(sourceDetail.data.device.status, 'U');
	assert.equal(sourceDetail.data.transfer.to.device_id, CTR_OTHER);
	assert.equal(sourceDetail.data.device.move_account_times, 1);
	assert.deepEqual(sourceDetail.data.transfer.pending_targets, []);

	const targetDetail = await admin.get(`devices/${targetRow.id}`);
	assert.equal(targetDetail.data.device.status, 'T');
	assert.equal(targetDetail.data.device.move_account_times, 1);
	assert.equal((await admin.get('devices', { query: { status: 'T' } })).data.total, 1);
});
