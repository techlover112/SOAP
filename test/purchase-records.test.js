// Purchase records: one per personal ticket, any number per common ticket (one per console).

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startTestApp, makeTicket, DEVICE_IDS } = require('./helpers');
const { openDatabase } = require('../src/database');

const GAME = '0005000010101A00';
const DEMO = '000500021012BD01';
const asArray = value => (value === undefined ? [] : [].concat(value));

function register(app, deviceId = DEVICE_IDS.wup, platform = 'wup') {
	const { devices } = app.app.services;
	const ctx = { deviceId, platform, get: () => undefined, memo: (key, fn) => fn() };

	return devices.register(devices.fromRequest(ctx));
}

const auth = device => ({ DeviceId: device.device_id, AccountId: device.account_id, DeviceToken: `WT-${device.device_token_md5}` });
const secondId = (BigInt(DEVICE_IDS.wup) + 1n).toString();
const thirdId = (BigInt(DEVICE_IDS.wup) + 2n).toString();

async function setup(t) {
	const app = await startTestApp();
	t.after(() => app.close());

	return { app, admin: await app.admin(), services: app.app.services };
}

test('a common ticket backs one record per console, all serving the same file', async t => {
	const { app, admin, services } = await setup(t);
	app.app.settings.set('ecs.autoGenerateTicket', false);
	const one = register(app);
	const two = register(app, secondId);
	const file = makeTicket({ ticketId: '1407374884438531', titleId: GAME, consoleId: 0 });
	const ticket = (await admin.post('tickets', file)).data.ticket;

	// Title and device are enough; the ticket supplies its ID
	const first = await admin.post('purchases', { title_id: GAME, device_ref: one.id });
	assert.equal(first.status, 201, JSON.stringify(first.data));
	assert.equal(first.data.ticket_id, '1407374884438531', 'the ID inside the file');
	assert.equal(first.data.ticket_ref, ticket.id);
	assert.equal((await admin.post('purchases', { title_id: GAME, device_ref: one.id })).status, 409);

	const issued = await admin.post('purchases/issue', { titles: [GAME], devices: 'all' });
	assert.equal(issued.status, 200, JSON.stringify(issued.data));
	assert.equal(issued.data.created, 1);
	assert.equal(issued.data.existing, 1);

	for (const device of [one, two]) {
		const list = await app.soap('ecs', 'AccountListETicketIds', auth(device));
		assert.deepEqual(asArray(list.body.TIV), ['1407374884438531.0']);

		// One ticket: NIM goes straight to AccountGetETickets
		const got = await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: '1407374884438531' });
		assert.equal(got.body.ErrorCode, '0');
		assert.equal(asArray(got.body.ETickets).length, 1);
		assert.ok(Buffer.from(got.body.ETickets, 'base64').equals(file), 'byte for byte');
		assert.ok(asArray(got.body.Certs).length >= 2);
	}

	// Revoking one console's record leaves the other's alone, and the common ticket does not leak back in
	const record = services.purchases.findForTicket(services.tickets.get(ticket.id), two.id);
	await admin.put(`purchases/${record.id}`, { status: 'revoked' });
	assert.equal(services.purchases.resolveTicket(two, '1407374884438531').reason, 'revoked');
	assert.ok(services.purchases.resolveTicket(one, '1407374884438531').ticket);
	assert.equal((await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(two), TitleId: GAME })).body.ErrorCode, '701');
	assert.equal((await admin.post('purchases/issue', { ticket_refs: [ticket.id], devices: [secondId] })).data.reactivated, 1);

	// The library lists the ticket once, with its record count
	const library = await admin.get('tickets');
	assert.equal(library.data.total, 1);
	assert.equal(library.data.items[0].purchase_count, 2);
	assert.equal((await admin.get('tickets', { query: { q: secondId } })).data.total, 1);
});

test('a personal ticket has exactly one record and needs it', async t => {
	const { app, admin, services } = await setup(t);
	const one = register(app);
	const two = register(app, secondId);
	const upload = await admin.post('tickets', makeTicket({ ticketId: '500', titleId: GAME, consoleId: 0x12345678 }));
	const { purchase, ticket } = upload.data;

	assert.equal(purchase.device_ref, one.id);
	assert.equal((await admin.post('purchases', { ticket_id: '500', device_ref: two.id })).status, 409);
	assert.equal((await admin.post('purchases/issue', { ticket_refs: [ticket.id], devices: 'all' })).status, 400);
	assert.throws(() => services.purchases.create({ ticket_id: '500', title_id: GAME, device_ref: two.id }), /already has its purchase record/);

	// Still one record per personal ticket when sequential IDs are on
	app.app.settings.set('ecs.sequentialTicketIds', true);
	assert.equal((await admin.post('purchases/issue', { ticket_refs: [ticket.id], devices: 'all' })).status, 400);
	app.app.settings.set('ecs.sequentialTicketIds', false);

	await admin.del(`purchases/${purchase.id}`);
	assert.equal(services.purchases.resolveTicket(one, '500').reason, 'no-record');
	assert.equal((await app.soap('ecs', 'AccountGetETickets', { ...auth(one), TicketId: '500' })).body.ErrorCode, '701');
	assert.equal((await admin.get('purchases/unknown')).data.total, 1);
});

test('titles sharing ticket ID 0: the record picks the ticket, never the first match', async t => {
	const { app, admin, services } = await setup(t);
	const device = register(app);
	const demo = makeTicket({ ticketId: '0', titleId: DEMO, consoleId: 0 });
	await admin.post('tickets', makeTicket({ ticketId: '0', titleId: GAME, consoleId: 0 }));
	await admin.post('tickets', demo);

	assert.equal(services.purchases.resolveTicket(device, '0').reason, 'ambiguous');
	assert.match((await admin.post('purchases', { ticket_id: '0', device_ref: device.id })).data.error, /Several titles/);

	const record = await admin.post('purchases', { ticket_id: '0', title_id: DEMO, device_ref: device.id });
	assert.equal(record.status, 201, JSON.stringify(record.data));
	assert.equal(record.data.tiv, '0.0');
	const got = await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: '0' });
	assert.ok(Buffer.from(got.body.ETickets, 'base64').equals(demo));

	// A second title with the same ID: one TIV, the newest record, and a visible flag
	await admin.post('purchases/issue', { titles: [GAME], devices: [device.device_id] });
	assert.deepEqual(services.purchases.tivsForDevice(device), ['0.0']);
	assert.equal((await admin.get(`purchases/${record.data.id}`)).data.shared_ticket_id, true);
	const details = await app.soap('ecs', 'AccountGetETicketDetails', { ...auth(device), TicketIds: '0' });
	assert.equal(details.body.ETicketInfos.TitleId, GAME);
});

test('ecs.sequentialTicketIds numbers every new record 1, 2, 3 and leaves the files alone', async t => {
	const { app, admin, services } = await setup(t);
	const device = register(app);
	const demo = makeTicket({ ticketId: '0', titleId: DEMO, consoleId: 0 });
	await admin.post('tickets', demo);
	await admin.post('tickets', makeTicket({ ticketId: '900', titleId: GAME, consoleId: 0 }));
	await admin.post('tickets', makeTicket({ ticketId: '2', titleId: '0005000010102172' }));

	// Off by default: another ID than the file's is refused
	assert.equal((await admin.post('purchases', { ticket_id: '5', title_id: DEMO, device_ref: device.id })).status, 400);

	app.app.settings.set('ecs.sequentialTicketIds', true);
	const first = await admin.post('purchases', { title_id: DEMO, device_ref: device.id });
	assert.equal(first.data.ticket_id, '1');
	await admin.post('purchases/issue', { titles: [GAME], devices: 'all' });
	const second = services.purchases.findByTicketId('3');
	assert.equal(second.title_id, GAME, 'the personal ticket\'s ID 2 is skipped');

	const got = await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: '1' });
	assert.ok(Buffer.from(got.body.ETickets, 'base64').equals(demo), 'the file is not edited');

	// Numbers are never reused
	await admin.del(`purchases/${second.id}`);
	assert.equal((await admin.post('purchases', { title_id: GAME, device_ref: device.id })).data.ticket_id, '4');

	// Back to normal: a record can return to its file's ID
	app.app.settings.set('ecs.sequentialTicketIds', false);
	const back = await admin.put(`purchases/${first.data.id}`, { ticket_id: '0' });
	assert.equal(back.data.tiv, '0.0', JSON.stringify(back.data));
});

test('buying a title from a common ticket gives every console its own record', async t => {
	const { app, admin, services } = await setup(t);
	await admin.post('tickets', makeTicket({ ticketId: '900', titleId: GAME, consoleId: 0 }));

	for (const id of [DEVICE_IDS.wup, secondId, thirdId]) {
		const device = register(app, id);
		const bought = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), TitleId: GAME });
		assert.equal(bought.body.ErrorCode, '0', bought.xml);
		assert.equal(bought.body.TitleIdTicketId.TicketId, '900');
		assert.deepEqual(services.purchases.tivsForDevice(device), ['900.0']);
	}

	const rows = app.app.db.all('SELECT * FROM purchases');
	assert.equal(rows.length, 3);
	assert.equal(new Set(rows.map(row => row.transaction_id)).size, 3);
});

test('export and import keep every record of a common ticket apart', async t => {
	const { app, admin } = await setup(t);
	register(app);
	register(app, secondId);
	await admin.post('tickets', makeTicket({ ticketId: '900', titleId: GAME, consoleId: 0 }));
	await admin.post('purchases/issue', { titles: [GAME], devices: 'all' });
	const exported = (await admin.get('purchases/export', { query: { format: 'json' } })).data;
	assert.equal(exported.length, 2);

	const again = await admin.post('purchases/import', { format: 'json', data: exported });
	assert.deepEqual([again.data.created, again.data.updated, again.data.errors], [0, 2, []]);

	app.app.db.run('DELETE FROM purchases');
	const restored = await admin.post('purchases/import', { format: 'json', data: exported });
	assert.deepEqual([restored.data.created, restored.data.updated, restored.data.errors], [2, 0, []]);
	assert.equal(new Set(app.app.db.all('SELECT device_ref FROM purchases').map(row => row.device_ref)).size, 2);
});

test('system transfer when both consoles have the same common ticket', async t => {
	const { app, services } = await setup(t);
	const from = register(app);
	const to = register(app, secondId);
	const { ticket } = services.tickets.importTicket(makeTicket({ ticketId: '900', titleId: GAME, consoleId: 0 }));
	services.purchases.issue(ticket, [from, to]);
	app.app.db.run('UPDATE purchases SET status = \'deleted\' WHERE device_ref = ?', [to.id]);

	assert.equal(services.purchases.transferRecords(from.id, to.id), 1);
	assert.deepEqual(services.purchases.tivsForDevice(from), []);
	assert.deepEqual(services.purchases.tivsForDevice(to), ['900.0']);
});

test('a record never gets another ticket of its title', async t => {
	const { app, admin, services } = await setup(t);
	const device = register(app);
	const embeddedId = base64 => Buffer.from(base64, 'base64').readBigUInt64BE(0x1D0).toString();
	const buy = async () => {
		const { body } = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), TitleId: GAME });
		return [body.TitleIdTicketId.TicketId, embeddedId(body.ETickets)];
	};
	const old = makeTicket({ ticketId: '900', titleId: GAME, consoleId: 0 });
	const { ticket } = (await admin.post('tickets', old)).data;
	assert.deepEqual(await buy(), ['900', '900']);

	// A newer common ticket does not replace the one the record names
	await admin.post('tickets', makeTicket({ ticketId: '901', titleId: GAME, consoleId: 0, titleVersion: 16 }));
	assert.deepEqual(await buy(), ['900', '900']);

	// Its file goes away: refused, not answered with 901. The same file coming back restores it.
	await admin.del(`tickets/${ticket.id}`);
	assert.equal(services.purchases.resolveTicket(device, '900').reason, 'no-ticket-file');
	const again = (await admin.post('tickets', old)).data.ticket;
	assert.ok(services.purchases.resolveTicket(device, '900').ticket);
	assert.equal((await admin.get(`tickets/${again.id}`)).data.purchases.length, 1);

	// Claim does not tie a personal record without a file to the common ticket
	const manual = (await admin.post('purchases/import', { format: 'json', data: [{ ticket_id: '12345', title_id: GAME }] })).data;
	assert.equal(manual.created, 1, JSON.stringify(manual));
	await admin.post('purchases/claim');
	assert.equal(services.purchases.findByTicketId('12345').ticket_ref, null);
});

test('imports without ticket files keep one record per console; numbered records survive a restore', async t => {
	const { app, admin, services } = await setup(t);
	register(app);
	register(app, secondId);
	const { ticket } = (await admin.post('tickets', makeTicket({ ticketId: '0', titleId: GAME, consoleId: 0 }))).data;
	await admin.post('purchases/issue', { titles: [GAME], devices: 'all' });
	let data = (await admin.get('purchases/export', { query: { format: 'json' } })).data;
	app.app.db.run('DELETE FROM purchases');
	await admin.del(`tickets/${ticket.id}`);
	let result = (await admin.post('purchases/import', { format: 'json', data })).data;
	assert.deepEqual([result.created, result.updated, result.errors], [2, 0, []]);

	app.app.db.run('DELETE FROM purchases');
	await admin.post('tickets', makeTicket({ ticketId: '0', titleId: GAME, consoleId: 0 }));
	app.app.settings.set('ecs.sequentialTicketIds', true);
	await admin.post('purchases/issue', { titles: [GAME], devices: 'all' });
	data = (await admin.get('purchases/export', { query: { format: 'json' } })).data;

	// The file's ID is accepted for one record while numbering is on
	const first = services.purchases.findByTicketId('1');
	assert.equal((await admin.put(`purchases/${first.id}`, { ticket_id: '0' })).data.ticket_id, '0');

	// Revoking a numbered record also covers the ID inside its file
	const second = services.purchases.findByTicketId('2');
	await admin.put(`purchases/${second.id}`, { status: 'revoked' });
	assert.equal(services.purchases.resolveTicket(services.devices.findByDeviceId(secondId), '0').reason, 'revoked');

	app.app.db.run('DELETE FROM purchases');
	app.app.settings.set('ecs.sequentialTicketIds', false);
	result = (await admin.post('purchases/import', { format: 'json', data })).data;
	assert.deepEqual([result.created, result.errors], [2, []]);
	assert.ok(services.purchases.ticketForRecord(services.purchases.findByTicketId('2')));
});

test('unknown requests: an existing record resolves them, another console\'s common record does not', async t => {
	const { app, admin } = await setup(t);
	const one = register(app);
	const two = register(app, secondId);
	await admin.post('purchases', { ticket_id: '777', title_id: GAME, device_ref: one.id });
	await app.soap('ecs', 'AccountGetETickets', { ...auth(one), TicketId: '777' });
	let [entry] = (await admin.get('purchases/unknown')).data.items;
	assert.ok(entry.purchase_id);
	assert.equal((await admin.post(`purchases/unknown/${entry.id}/resolve`, {})).status, 200);

	await admin.post('tickets', makeTicket({ ticketId: '0', titleId: GAME, consoleId: 0 }));
	await admin.post('tickets', makeTicket({ ticketId: '0', titleId: DEMO, consoleId: 0 }));
	await admin.post('purchases', { title_id: DEMO, device_ref: two.id });
	await app.soap('ecs', 'AccountGetETickets', { ...auth(one), TicketId: '0' });
	[entry] = (await admin.get('purchases/unknown')).data.items;
	assert.deepEqual([entry.purchase_id, entry.library_title_id, entry.library_title_count], [null, null, 2]);
	const resolved = await admin.post(`purchases/unknown/${entry.id}/resolve`, { title_id: DEMO });
	assert.equal(resolved.data.purchase.device_ref, one.id, JSON.stringify(resolved.data));
});

test('personal tickets: ticket_ref edits obey the one-record rule; transfers respect revocation', async t => {
	const { app, admin, services } = await setup(t);
	const one = register(app);
	const two = register(app, secondId);
	const first = (await admin.post('tickets', makeTicket({ ticketId: '500', titleId: GAME }))).data;
	const second = (await admin.post('tickets', makeTicket({ ticketId: '501', titleId: GAME }))).data;
	const clash = await admin.put(`purchases/${first.purchase.id}`, { ticket_ref: second.ticket.id });
	assert.equal(clash.status, 409);
	assert.match(clash.data.error, /already has its purchase record/);

	const { ticket } = services.tickets.importTicket(makeTicket({ ticketId: '900', titleId: DEMO, consoleId: 0 }));
	services.purchases.issue(ticket, [one, two]);
	app.app.db.run('UPDATE purchases SET status = \'revoked\' WHERE device_ref = ? AND ticket_id = \'900\'', [two.id]);
	services.purchases.transferRecords(one.id, two.id);
	assert.equal(services.purchases.resolveTicket(two, '900').reason, 'revoked');
});

test('sequential ticket IDs ship on by default', async t => {
	const app = await startTestApp({ sequentialTicketIds: true });
	t.after(() => app.close());
	assert.equal(app.app.settings.list().find(entry => entry.key === 'ecs.sequentialTicketIds').default, true, 'the shipped default is on');
	assert.equal(app.app.settings.get('ecs.sequentialTicketIds'), true);

	const admin = await app.admin();
	const device = register(app);
	await admin.post('tickets', makeTicket({ ticketId: '555', titleId: GAME, consoleId: 0 }));
	const record = await admin.post('purchases', { title_id: GAME, device_ref: device.id });
	assert.equal(record.data.ticket_id, '1', 'numbered, not the file ID 555');
});

test('sequential TIVs: every record is numbered, never collides, and serves its file unchanged', async t => {
	const { app, admin, services } = await setup(t);
	const device = register(app);
	const other = register(app, secondId);
	app.app.settings.set('ecs.sequentialTicketIds', true);
	const embeddedId = base64 => Buffer.from(base64, 'base64').readBigUInt64BE(0x1D0).toString();

	// A personal ticket: its record is numbered, the file keeps its own console-bound ID
	const personalFile = makeTicket({ ticketId: '7777', titleId: GAME, consoleId: 0x12345678 });
	const personal = (await admin.post('tickets', personalFile)).data;
	assert.equal(personal.purchase.device_ref, device.id);
	assert.equal(personal.purchase.ticket_id, '1', 'the TIV increments, not the file ID 7777');

	// Common tickets issued to two consoles: four distinct TIVs, none equal to the files' IDs
	const demoFile = makeTicket({ ticketId: '0', titleId: DEMO, consoleId: 0 });
	await admin.post('tickets', demoFile);
	await admin.post('tickets', makeTicket({ ticketId: '0', titleId: '0005000010103300', consoleId: 0 }));
	await admin.post('purchases/issue', { titles: [DEMO, '0005000010103300'], devices: 'all' });

	const ids = app.app.db.all('SELECT ticket_id FROM purchases ORDER BY CAST(ticket_id AS INTEGER)').map(row => row.ticket_id);
	assert.deepEqual(ids, ['1', '2', '3', '4', '5'], 'every record has a unique incrementing TIV');
	assert.equal(app.app.db.get('SELECT COUNT(DISTINCT ticket_id) AS n FROM purchases').n, 5);

	// What ECS advertises and what it serves: the TIV is the number, the bytes are the untouched file
	assert.deepEqual((await app.soap('ecs', 'AccountListETicketIds', auth(device))).body.TIV.sort(),
		['1.0', '2.0', '4.0']);
	const got = await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: '1' });
	assert.ok(Buffer.from(got.body.ETickets, 'base64').equals(personalFile), 'personal file byte for byte');
	assert.equal(embeddedId(got.body.ETickets), '7777', 'the ID inside the file is unchanged');
	const demoTiv = services.purchases.ticketForRecord(services.purchases.findByTicketId('2'));
	assert.equal(demoTiv.title_id, DEMO);
	assert.ok((await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: '2' })).body.ETickets);

	// The two consoles get their own numbered records, both serving the same demo file
	assert.deepEqual((await app.soap('ecs', 'AccountListETicketIds', auth(other))).body.TIV.sort(), ['3.0', '5.0']);
	assert.ok(Buffer.from((await app.soap('ecs', 'AccountGetETickets', { ...auth(other), TicketId: '3' })).body.ETickets, 'base64').equals(demoFile));

	// Off again: new records go back to the file's own ID, and the numbered ones still resolve
	app.app.settings.set('ecs.sequentialTicketIds', false);
	services.tickets.importTicket(makeTicket({ ticketId: '5000', titleId: '000500001010EC00', consoleId: 0 }));
	assert.equal((await admin.post('purchases', { title_id: '000500001010EC00', device_ref: device.id })).data.ticket_id, '5000');
	assert.ok(services.purchases.resolveTicket(device, '1').ticket, 'the numbered personal record still serves');
});

test('upgrade keeps records and their transactions, and gives orphan personal tickets a record', t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soap-upgrade-'));
	const file = path.join(dir, 'soap.db');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	// Build the old schema by running every migration before 080
	const { Database } = require('../src/database');
	const migrations = path.join(__dirname, '../src/database/migrations');
	const old = path.join(dir, 'migrations');
	fs.mkdirSync(old);

	for (const name of fs.readdirSync(migrations).filter(entry => entry < '080')) {
		fs.writeFileSync(path.join(old, name), `module.exports = require(${JSON.stringify(path.join(migrations, name))});`);
	}

	const before = new Database(file);
	before.migrate(old);
	before.exec(`
		INSERT INTO devices (id, platform, device_id, console_id, status, created_at, updated_at) VALUES (1, 'wup', '1', '12345678', 'R', 0, 0);
		INSERT INTO tickets (id, platform, ticket_id, title_id, console_id, kind, size, sha256, data, created_at)
			VALUES (1, 'wup', '7', '${GAME}', '12345678', 'personal', 1, 'a', x'00', 0), (2, 'wup', '0', '${DEMO}', '00000000', 'common', 1, 'b', x'01', 0);
		INSERT INTO purchases (id, platform, ticket_id, title_id, device_ref, purchased_at, created_at, updated_at) VALUES (5, 'wup', '0', '${DEMO}', 1, 3, 3, 3);
		INSERT INTO ecs_transactions (id, transaction_id, device_ref, type, purchase_ref, created_at) VALUES (9, '99', 1, 'PURCHGAME', 5, 0);
	`);
	before.close();

	openDatabase(file).close();
	const raw = new DatabaseSync(file);
	t.after(() => raw.close());
	assert.equal(raw.prepare('SELECT purchase_ref FROM ecs_transactions WHERE id = 9').get().purchase_ref, 5);
	assert.equal(raw.prepare('SELECT purchased_at FROM purchases WHERE id = 5').get().purchased_at, 3);
	assert.equal(raw.prepare('SELECT device_ref FROM purchases WHERE ticket_id = \'7\'').get().device_ref, 1);
	assert.equal(raw.prepare('SELECT ticket_id FROM purchases WHERE id = 5').get().ticket_id, '0');
	assert.equal(raw.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('Pushmore title and task types: definitions, warnings and decoded results', async t => {
	const { admin } = await setup(t);
	const types = (await admin.get('pushmore/types')).data;
	assert.deepEqual(types.task_types.map(entry => entry.value), [0, 1, 2, 3]);

	const list = (await admin.post('pushmore/lists', { kind: 'device', list_id: 10, name: 'types' })).data;
	const bulk = await admin.post(`pushmore/lists/${list.id}/tasks/bulk`, { titles: [DEMO, '0005000E10101A00', '0005000C10101A00'], title_type_mode: 'category', task_type: 3 });
	assert.deepEqual(bulk.data.added.map(task => [task.title_type, task.task_type]), [[0, 3], [1, 3], [2, 3]]);
	assert.deepEqual(bulk.data.warnings, []);

	const odd = await admin.post(`pushmore/lists/${list.id}/tasks`, { title_id: DEMO, title_type: 1, task_type: 9 });
	assert.match(odd.data.warnings.join('\n'), /not an update title ID[\s\S]*Task type 9 has no known meaning/);

	const xml = '<?xml version="1.0"?><autoTitleDelivery formatVersion="1" type="tsl"><taskList listId="10" revision="5"><task taskId="4" titleId="1407383743151361" titleVersion="0" titleType="0" taskType="3"><status condition="failed" result="2689815808" errorCode="1051706"/></task></taskList></autoTitleDelivery>';
	const parsed = await admin.post('pushmore/tools/parse', { xml });
	assert.equal(parsed.status, 200, JSON.stringify(parsed.data));
	assert.equal(parsed.data.lists[0].tasks[0].status.decoded.hex, '0xA0535500');
	assert.match(parsed.data.lists[0].tasks[0].status.decoded.name, /RIGHTS_NOT_FOUND/);
});
