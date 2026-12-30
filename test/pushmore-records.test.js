// Purchase records created on the fly for titles in the Pushmore lists a console is advertised.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startTestApp, makeTicket, makeTmd, DEVICE_IDS } = require('./helpers');

const DEMO = '000500021012BD01';
const GAME = '0005000010101A00';
const GENERATED_TITLE = '0005000010102172';
const asArray = value => (value === undefined ? [] : [].concat(value));
const token = digit => String(digit).repeat(32);

async function setup(t) {
	const app = await startTestApp();
	t.after(() => app.close());
	const { services } = app.app;
	const addDevice = id => {
		const ctx = { deviceId: id, platform: 'wup', get: () => undefined, memo: (key, fn) => fn() };
		return services.devices.register(services.devices.fromRequest(ctx));
	};
	const auth = device => ({ DeviceId: device.device_id, AccountId: device.account_id, DeviceToken: `WT-${device.device_token_md5}` });
	const tivs = async (device, action = 'AccountListETicketIds') => asArray((await app.soap('ecs', action, auth(device))).body.TIV);
	const poll = digit => app.request('GET', `/pushmore/r/${token(digit)}`);
	const publish = (kind, listId, titles) => {
		const list = services.pushmore.createList({ kind, list_id: listId, name: `${kind} ${listId}` });
		services.pushmore.bulkAddTitles(list.id, { titles });
		services.pushmore.publish(list.id);
		app.app.settings.set(`pushmore.default${kind === 'device' ? 'Device' : 'Country'}List`, listId);
		return list;
	};

	services.tickets.importTicket(makeTicket({ ticketId: '11', titleId: DEMO, consoleId: 0 }));
	services.tickets.importTicket(makeTicket({ ticketId: '12', titleId: GAME, consoleId: 0 }));

	return { app, services, addDevice, auth, tivs, poll, publish };
}

test('polling Pushmore gives the console records before its next ticket list', async t => {
	const { app, services, addDevice, auth, tivs, poll, publish } = await setup(t);
	const device = addDevice(DEVICE_IDS.wup);
	const list = publish('device', 10, [DEMO, GENERATED_TITLE]);
	publish('country', 100, [GAME]);

	assert.deepEqual(await tivs(device), [], 'nothing before the console polls');
	await poll(1);
	const ticketIds = await tivs(device);
	const generated = services.tickets.findCommon('wup', GENERATED_TITLE);
	assert.ok(generated);
	assert.equal(generated.source, 'generated');
	assert.deepEqual(ticketIds.sort(), ['11.0', '12.0', `${generated.ticket_id}.0`].sort(), 'device and country lists');
	assert.equal(services.purchases.findByTicketId('11').source, 'pushmore');

	// The next request in NIM's sequence serves the common ticket
	const got = await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: '11' });
	assert.equal(got.body.ErrorCode, '0');
	assert.equal(asArray(got.body.ETickets).length, 1);
	const generatedTicket = await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: generated.ticket_id });
	assert.equal(generatedTicket.body.ErrorCode, '0');
	assert.equal(asArray(generatedTicket.body.ETickets).length, 1);

	// Repeats add nothing; a revoked title is not granted again
	const record = services.purchases.findByTicketId('11');
	app.app.db.run('UPDATE purchases SET status = \'revoked\' WHERE id = ?', [record.id]);
	await poll(1);
	assert.deepEqual((await tivs(device)).sort(), ['12.0', `${generated.ticket_id}.0`].sort());
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM purchases').count, 3);

	// A title added later arrives with the next poll, also through GetAccountStatus
	services.tickets.importTicket(makeTicket({ ticketId: '13', titleId: '0005000010103300', consoleId: 0 }));
	services.pushmore.bulkAddTitles(list.id, { titles: ['0005000010103300'] });
	services.pushmore.publish(list.id);
	await poll(1);
	assert.deepEqual((await tivs(device, 'GetAccountStatus')).sort(), ['12.0', '13.0', `${generated.ticket_id}.0`].sort());
});

test('Pushmore skips generating a common ticket when ECS auto-generation is off', async t => {
	const { app, services, addDevice, tivs, poll, publish } = await setup(t);
	const device = addDevice(DEVICE_IDS.wup);
	app.app.settings.set('ecs.autoGenerateTicket', false);
	publish('device', 10, [GENERATED_TITLE]);

	await poll(1);
	assert.deepEqual(await tivs(device), []);

	assert.equal(services.tickets.findCommon('wup', GENERATED_TITLE), undefined);
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM purchases WHERE device_ref = ? AND title_id = ?', [device.id, GENERATED_TITLE]).count, 0);
});

test('Pushmore creates a ticket and purchase record for the advertised DLC pack rights', async t => {
	const { app, services, addDevice, tivs, poll } = await setup(t);
	const device = addDevice(DEVICE_IDS.wup);
	const titleId = '0005000C10123400';
	const indexes = [18, 19];
	const folder = path.join(app.titlesDir, 'wup', 'aoc', titleId);
	const contents = Array.from({ length: 26 }, (_, index) => ({ id: index, index, type: 0x6003, size: 1000 }));

	fs.mkdirSync(folder, { recursive: true });
	fs.writeFileSync(path.join(folder, 'title.tmd'), makeTmd({ titleId, contents }));
	const admin = await app.admin();
	const packs = await admin.post(`cas/dlc/${titleId}/packs`, {
		packs: [{ name: 'Pack', content_indexes: indexes, price_amount: '799' }]
	});

	assert.equal(packs.status, 201);
	assert.equal(services.dlc.isPackTitle('wup', titleId), true);

	const list = services.pushmore.createList({ kind: 'device', list_id: 20, name: 'DLC pack' });
	services.pushmore.createTask(list.id, { title_id: titleId, add_on_indices: indexes });
	services.pushmore.publish(list.id);
	app.app.settings.set('pushmore.defaultDeviceList', 20);

	await poll(3);
	await tivs(device);

	const ticket = services.tickets.findCommon('wup', titleId);
	const purchase = app.app.db.get('SELECT * FROM purchases WHERE device_ref = ? AND title_id = ?', [device.id, titleId]);

	assert.ok(ticket);
	assert.equal(ticket.source, 'generated');
	assert.deepEqual(services.dlc.ticketIndexes(ticket), indexes);
	assert.equal(purchase.source, 'pushmore');
	assert.deepEqual(JSON.parse(purchase.pack_indexes), indexes);
	assert.deepEqual(await tivs(device), [`${ticket.ticket_id}.0`]);
});

test('no guessing between consoles; linked consoles always work; the setting turns it off', async t => {
	const { app, services, addDevice, tivs, poll, publish } = await setup(t);
	const one = addDevice(DEVICE_IDS.wup);
	const two = addDevice((BigInt(DEVICE_IDS.wup) + 1n).toString());
	publish('device', 10, [DEMO]);

	app.app.settings.set('pushmore.autoLinkDevices', false);
	await poll(1);
	await poll(2);
	app.app.settings.set('pushmore.autoLinkDevices', true);
	assert.deepEqual(await tivs(one), []);

	const entry = app.app.db.get('SELECT id FROM pushmore_consoles WHERE token = ?', [token(2)]);
	services.pushmore.updateConsole(entry.id, { device_ref: two.id });
	app.app.settings.set('pushmore.autoCreateRecords', false);
	assert.deepEqual(await tivs(two), []);
	app.app.settings.set('pushmore.autoCreateRecords', true);
	assert.deepEqual(await tivs(two), ['11.0']);
});
