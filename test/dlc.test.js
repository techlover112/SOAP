// DLC sold by pack: one title, one ticket per combination of packs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startTestApp, makeTicket, makeTmd, DEVICE_IDS } = require('./helpers');
const { parseTicket } = require('../src/lib/binary');

const DLC = '0005000C10123400';
const ONE = [18, 19];
const TWO = [22, 23];
const asArray = value => (value === undefined ? [] : [].concat(value));
const auth = device => ({ DeviceId: device.device_id, AccountId: device.account_id, DeviceToken: `WT-${device.device_token_md5}` });

function register(app, deviceId = DEVICE_IDS.wup) {
	const { devices } = app.app.services;

	return devices.register(devices.fromRequest({ deviceId, platform: 'wup', get: () => undefined, memo: (key, fn) => fn() }));
}

async function setup(t, { tickets = {}, sequential = true, tmd = true } = {}) {
	const app = await startTestApp({ sequentialTicketIds: sequential });
	t.after(() => app.close());
	const admin = await app.admin();

	if (tmd) {
		const folder = path.join(app.titlesDir, 'wup', 'aoc', DLC);
		fs.mkdirSync(folder, { recursive: true });
		const contents = Array.from({ length: 26 }, (_, i) => ({ id: i, index: i, type: i < 16 ? 0x2003 : 0x6003, size: 1000 + i }));
		fs.writeFileSync(path.join(folder, 'title.tmd'), makeTmd({ titleId: DLC, version: 80, contents }));
	}

	const files = {};

	for (const [name, contentIndexes] of Object.entries(tickets)) {
		// Different ticket IDs keep the files distinct
		files[name] = makeTicket({ ticketId: String(1000 + Object.keys(files).length), titleId: DLC, consoleId: 0, contentIndexes });
		assert.equal((await admin.post('tickets', files[name])).status, 201);
	}

	const split = await admin.post(`cas/dlc/${DLC}/packs`, { packs: [
		{ name: 'Pack 1', content_indexes: ONE, price_amount: '799' },
		{ name: 'Pack 2', content_indexes: TWO, price_amount: '799' }
	] });

	const device = register(app);
	app.app.services.ecs.adjustBalance(device, 5000);
	const buy = (itemId, who = device) => app.soap('ecs', 'AccountPurchaseTitle', { ...auth(who), TitleId: DLC, ...(itemId ? { ItemId: itemId } : {}) });
	const tivs = async (who = device) => asArray((await app.soap('ecs', 'AccountListETicketIds', auth(who))).body.TIV);
	const fetchTicket = async (id, who = device) => {
		const { body } = await app.soap('ecs', 'AccountGetETickets', { ...auth(who), TicketId: id });

		return body.ErrorCode === '0' ? Buffer.from(asArray(body.ETickets)[0], 'base64') : null;
	};
	const balance = () => app.app.db.get('SELECT balance FROM devices WHERE id = ?', [device.id]).balance;

	return { app, admin, files, split, device, buy, tivs, fetchTicket, balance, services: app.app.services };
}

const ALL = { one: [0, 1, 16, ...ONE], two: TWO, both: [...ONE, ...TWO, 200] };

test('content rights are read from a ticket', () => {
	assert.deepEqual(parseTicket(makeTicket({ titleId: DLC, contentIndexes: [0, 7, 8, 25, 1023] })).contentRights, [0, 7, 8, 25, 1023]);
	assert.deepEqual(parseTicket(makeTicket({ titleId: DLC })).contentRights, []);

	// Offsets and counts that point outside the file are ignored
	const broken = makeTicket({ titleId: DLC, contentIndexes: [1] });
	broken.writeUInt32BE(0xFFFFFFFF, 0x140 + 0x164 + 0x14);
	assert.deepEqual(parseTicket(broken).contentRights, []);
	broken.writeUInt32BE(0xFFFFFFFF, 0x140 + 0x164 + 8);
	assert.deepEqual(parseTicket(broken).contentRights, []);
});

for (const sequential of [true, false]) {
	test(`buying packs one after the other upgrades the ticket (sequential IDs ${sequential ? 'on' : 'off'})`, async t => {
		const { split, files, buy, tivs, fetchTicket, balance, services, device } = await setup(t, { tickets: ALL, sequential });
		const [one, two] = split.data.items.map(item => item.item_id);
		assert.equal(split.status, 201, JSON.stringify(split.data));

		assert.equal((await buy(one)).body.ErrorCode, '0');
		assert.equal(balance(), 4201);
		let [tiv, ...rest] = await tivs();
		assert.deepEqual(rest, []);
		assert.match(tiv, /\.0$/);
		assert.ok((await fetchTicket(tiv.split('.')[0])).equals(files.one), 'the pack 1 file, byte for byte');

		// Again: nothing changes
		assert.equal((await buy(one)).body.ErrorCode, '0');
		assert.equal(balance(), 4201);
		assert.deepEqual(await tivs(), [tiv]);

		assert.equal((await buy(two)).body.ErrorCode, '0');
		assert.equal(balance(), 3402);
		[tiv, ...rest] = await tivs();
		assert.deepEqual(rest, [], 'still one ticket for the title');
		assert.match(tiv, /\.1$/);
		assert.ok((await fetchTicket(tiv.split('.')[0])).equals(files.both));

		// Deleted and bought again: free, with everything it had
		services.ecs.deleteTitlePurchases(device, [DLC]);
		assert.deepEqual(await tivs(), []);
		assert.equal((await buy(one)).body.ErrorCode, '0');
		assert.equal(balance(), 3402);
		assert.ok((await fetchTicket((await tivs())[0].split('.')[0])).equals(files.both));
	});
}

test('a ticket that grants more than was bought is never handed out', async t => {
	const { app, split, buy, tivs, fetchTicket, balance } = await setup(t, { tickets: { everything: Array.from({ length: 256 }, (_, i) => i) } });
	const [one, two] = split.data.items.map(item => item.item_id);

	assert.equal((await buy(one)).body.ErrorCode, '701');
	assert.equal((await buy()).body.ErrorCode !== '0', true, 'ItemId is required');
	assert.equal(balance(), 5000);
	assert.deepEqual(await tivs(), []);
	assert.equal(await fetchTicket('1000'), null, 'not by its ID either');
	assert.equal((await app.cdn('wup', DLC, 'cetk')).status, 404);
	assert.equal((await buy(two)).body.ErrorCode, '701');

	// An item for both packs is what that ticket is good for
	const bundle = await (await app.admin()).post(`cas/dlc/${DLC}/packs`, { packs: [{ name: 'Bundle', content_indexes: [...ONE, ...TWO], price_amount: '1199' }] });
	assert.equal((await buy(bundle.data.items[0].item_id)).body.ErrorCode, '0');
	assert.equal(balance(), 3801);
	assert.equal((await buy(two)).body.ErrorCode, '0', 'already part of the bundle');
	assert.equal(balance(), 3801);
});

test('a cetk on disk is not served for a pack title', async t => {
	const { app, files } = await setup(t, { tickets: ALL });
	fs.writeFileSync(path.join(app.titlesDir, 'wup', 'aoc', DLC, 'cetk'), files.both);
	assert.equal((await app.cdn('wup', DLC, 'cetk')).status, 404);
	assert.equal((await app.cdn('wup', DLC, 'tmd')).status, 200);
});

test('losing a pack ticket file never falls back to another combination', async t => {
	const { admin, split, files, buy, tivs, fetchTicket, services, device } = await setup(t, { tickets: ALL });
	await buy(split.data.items[0].item_id);
	const id = (await tivs())[0].split('.')[0];
	const [record] = services.purchases.listForDevice(device);
	services.tickets.delete(record.ticket_ref);
	assert.equal(await fetchTicket(id), null);

	await admin.post('tickets', files.one);
	assert.ok((await fetchTicket(id)).equals(files.one));
});

test('a personal ticket counts as owned packs', async t => {
	const { admin, split, buy, balance, files, tivs, fetchTicket } = await setup(t, { tickets: ALL });
	await admin.post('tickets', makeTicket({ ticketId: '77', titleId: DLC, consoleId: 0x12345678, contentIndexes: ONE }));
	const [one, two] = split.data.items.map(item => item.item_id);

	assert.equal((await buy(one)).body.ErrorCode, '0');
	assert.equal(balance(), 5000);
	assert.equal((await buy(two)).body.ErrorCode, '0');
	assert.equal(balance(), 4201);
	const served = await Promise.all((await tivs()).map(tiv => fetchTicket(tiv.split('.')[0])));
	assert.ok(served.some(file => file.equals(files.both)));
});

test('a system transfer merges the packs of both consoles', async t => {
	const { app, split, buy, services, device, tivs, fetchTicket, files } = await setup(t, { tickets: ALL });
	const other = register(app, (BigInt(DEVICE_IDS.wup) + 1n).toString());
	services.ecs.adjustBalance(other, 5000);
	await buy(split.data.items[0].item_id);
	await buy(split.data.items[1].item_id, other);
	services.purchases.transferRecords(device.id, other.id);
	assert.deepEqual(await tivs(device), []);
	assert.ok((await fetchTicket((await tivs(other))[0].split('.')[0], other)).equals(files.both));
});

test('the admin report lists contents, packs and missing tickets; packs are checked against the TMD', async t => {
	const { admin, split } = await setup(t, { tickets: { one: ALL.one } });
	const { data } = await admin.get(`cas/dlc/${DLC}`);
	const [one, two] = split.data.items.map(item => item.item_id);

	assert.equal(data.title_version, 80);
	assert.equal(data.contents.length, 26);
	assert.deepEqual(data.contents[18], { index: 18, folder: '0012', file: '00000012', size: 1018, optional: true, items: [one] });
	assert.deepEqual(data.combinations.map(entry => [entry.items, Boolean(entry.common_ticket)]), [[[one], true], [[two], false], [[one, two], false]]);
	assert.deepEqual(data.tickets[0].packs, [one]);

	const before = (await admin.get('cas/items')).data.total;

	for (const packs of [[], [{ name: 'x', content_indexes: [] }], [{ name: 'ok', content_indexes: [20] }, { name: 'x', content_indexes: [3] }], [{ name: 'x', content_indexes: [99] }], [{ content_indexes: [20] }]]) {
		assert.equal((await admin.post(`cas/dlc/${DLC}/packs`, { packs })).status, 400, JSON.stringify(packs));
	}

	assert.equal((await admin.get('cas/items')).data.total, before, 'all or nothing');
	assert.equal((await admin.get('cas/dlc/0005000010123400')).status, 400);
});

test('without a TMD the title cannot be split', async t => {
	const { split } = await setup(t, { tmd: false });
	assert.equal(split.status, 400);
});

test('signature badges are advisory, stored bytes stay private', async t => {
	const { admin, split, buy, tivs, fetchTicket, files } = await setup(t, { tickets: ALL });
	const report = (await admin.get(`cas/dlc/${DLC}`)).data;
	const ticket = report.tickets[0];

	assert.equal(ticket.nintendo_signature, 'unsigned');
	const detail = (await admin.get(`tickets/${ticket.id}`)).data;

	assert.equal(detail.nintendo_signature, 'unsigned');
	assert.equal(detail.signature_input, undefined);
	assert.equal((await buy(split.data.items[0].item_id)).body.ErrorCode, '0');
	assert.deepEqual(await fetchTicket((await tivs())[0].split('.')[0]), files.one);
});

test('verify bundled signer certificates and distinguish altered, unsupported and empty signatures', () => {
	const { signatureStatus, publicKey, verifyBlock } = require('../src/lib/ticket-signature');
	const { parseCertificates } = require('../src/lib/binary');

	for (const [platform, chain] of Object.entries(require('../src/lib/certs'))) {
		const [ca, xs] = chain.map(cert => parseCertificates(Buffer.from(cert, 'base64'))[0]);

		assert.ok(verifyBlock(xs.data, publicKey(ca)));
		const sample = makeTicket({ titleId: DLC });

		assert.equal(signatureStatus(sample, platform), 'unsigned');
		sample[4] = 1;
		assert.equal(signatureStatus(sample, platform), 'invalid');
		sample[0x140] = 0;
		assert.equal(signatureStatus(sample, platform), 'unknown');
		assert.equal(signatureStatus(Buffer.alloc(0), platform), 'unknown');
	}
});
