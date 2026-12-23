const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startTestApp, makeTicket, DEVICE_IDS } = require('./helpers');

test('tickets, purchases and devices work together', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { services } = app.app;

	// A ticket for the test Wii U console (console ID = low 32 bits of its DeviceId)
	const ticket = makeTicket({ ticketId: '1633213454495676', titleId: '0005000010102172', consoleId: 0x12345678, appendCerts: true });
	const { ticket: row, created } = services.tickets.importTicket(ticket);
	assert.equal(created, true);
	assert.equal(row.platform, 'wup');
	assert.equal(row.console_id, '12345678');
	assert.equal(row.data.length < ticket.length, true, 'certificate chain is stripped');
	assert.equal(services.tickets.importTicket(ticket).created, false, 'duplicates are detected');

	const purchase = services.purchases.onTicketImported(row);
	assert.equal(purchase.ticket_id, '1633213454495676');
	assert.equal(purchase.device_ref, null, 'no device yet');

	// Device appears and registers: it claims the purchase
	const ctx = { deviceId: DEVICE_IDS.wup, platform: 'wup', get: () => undefined, memo: (key, fn) => fn() };
	const device = services.devices.fromRequest(ctx);
	assert.equal(device.console_id, '12345678');
	assert.equal(device.status, 'U');

	const registered = services.devices.register(device, { country: 'US' });
	assert.equal(registered.status, 'R');
	assert.match(registered.device_token, /^[A-Za-z0-9]{21}$/);
	assert.equal(services.devices.checkToken(registered, `ST-${registered.device_token}`), 'ok');
	assert.equal(services.devices.checkToken(registered, `WT-${services.devices.md5(registered.device_token)}`), 'ok');
	assert.equal(services.devices.checkToken(registered, 'ST-wrong'), 'invalid');
	assert.equal(services.devices.checkToken(registered, undefined), 'missing');

	assert.deepEqual(services.purchases.tivsForDevice(registered), ['1633213454495676.0']);
	const resolved = services.purchases.resolveTicket(registered, '1633213454495676');
	assert.equal(resolved.ticket.id, row.id);
	assert.equal(services.purchases.resolveTicket(registered, '999').reason, 'unknown');
});

test('startup scan imports title.tik files from the titles folder', async t => {
	const probe = await startTestApp();
	const titlesDir = probe.titlesDir;
	const dir = path.join(titlesDir, 'wup', 'title', '00050000101999FF');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'title.tik'), makeTicket({ ticketId: '1504125632659492', titleId: '00050000101999FF' }));

	const { createApp } = require('../src/app');
	const second = createApp({ config: probe.config, databaseFile: ':memory:', logger: require('./helpers').silentLogger, requestLog: false });
	t.after(async () => {
		second.db.close();
		await probe.close();
	});

	// The second app runs under the shipped default (ecs.sequentialTicketIds on), so the scanned
	// ticket gets a numbered record; the file (with its own ID) is still what resolves.
	const [purchase] = second.db.all('SELECT * FROM purchases WHERE title_id = ?', ['00050000101999FF']);
	assert.ok(purchase, 'purchase record created from title.tik');
	assert.equal(purchase.ticket_id, '1');
	assert.equal(second.services.purchases.resolveTicket(null, purchase.ticket_id).ticket.title_id, '00050000101999FF');
});

test('personal tickets are only served to the console they were issued to', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { services, settings } = app.app;

	// Ticket for console 0xAAAAAAAA, record left unassigned
	const { ticket } = services.tickets.importTicket(makeTicket({ ticketId: '777', titleId: '0005000010102172', consoleId: 0xAAAAAAAA }));
	services.purchases.onTicketImported(ticket);

	const ctx = { deviceId: DEVICE_IDS.wup, platform: 'wup', get: () => undefined, memo: (key, fn) => fn() };
	const device = services.devices.fromRequest(ctx);

	assert.equal(services.purchases.resolveTicket(device, '777').reason, 'other-device');

	settings.set('ecs.serveOtherDevicesTickets', true);
	assert.equal(services.purchases.resolveTicket(device, '777').ticket.ticket_id, '777');
});
