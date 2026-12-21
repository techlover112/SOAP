// Combined ticket files: several tickets back to back, as in the Wii U ticket store
// (/vol/slc/sys/rights/ticket/apps/<xxxx>/<xxxxxxxx>.tik) that NUSspli reads and writes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, makeTicket, DEVICE_IDS } = require('./helpers');
const { splitTicketFile, parseTicket } = require('../src/lib/binary');
const defaultCerts = require('../src/lib/certs');

const CHAIN = Buffer.concat(defaultCerts.wup.map(cert => Buffer.from(cert, 'base64')));

/** A ticket whose content index header says total_hdr_size = 0 (NUSspli then uses the 0x14-byte minimum). */
function minimalTicket(ticketId) {
	const full = makeTicket({ ticketId, titleId: '0005000E10101A00', consoleId: 0 });
	const o = 0x140;
	const ticket = Buffer.from(full.subarray(0, o + 0x164 + 0x14));
	ticket.writeUInt32BE(0, o + 0x164 + 4);

	return ticket;
}

test('splitTicketFile follows NUSspli: tickets back to back, then certificates and padding', () => {
	const a = makeTicket({ ticketId: '101', titleId: '0005000010101A00', consoleId: 0x12345678 });
	const b = makeTicket({ ticketId: '102', titleId: '0004000000030800', consoleId: 0x0ABCDEF0 });
	const c = minimalTicket('103');
	const file = Buffer.concat([a, b, c, CHAIN, Buffer.alloc(64)]);
	const result = splitTicketFile(file);

	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.tickets.map(ticket => [ticket.offset, ticket.size]), [[0, a.length], [a.length, b.length], [a.length + b.length, 0x140 + 0x164 + 0x14]]);
	assert.deepEqual(result.tickets.map(ticket => parseTicket(ticket.data).ticketId), ['101', '102', '103']);
	assert.deepEqual(result.certificates.map(cert => cert.name), ['CA00000003', 'XS0000000c']);
	// Bytes are returned untouched
	assert.ok(result.tickets[1].data.equals(b));
});

test('splitTicketFile reports garbage and truncation with their offset', () => {
	const a = makeTicket({ ticketId: '201' });

	let result = splitTicketFile(Buffer.concat([a, Buffer.from('not a ticket at all, just text')]));
	assert.equal(result.tickets.length, 1);
	assert.equal(result.errors[0].offset, a.length);

	result = splitTicketFile(Buffer.concat([a, a.subarray(0, 600)]));
	assert.equal(result.tickets.length, 1);
	assert.match(result.errors[0].error, /Truncated/);

	assert.equal(splitTicketFile(Buffer.alloc(0)).tickets.length, 0);
});

test('POST /tickets/import imports every ticket of a combined file with purchase records', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { services } = app.app;

	// The Wii U console that owns the first two tickets is known
	const ctx = { deviceId: DEVICE_IDS.wup, platform: 'wup', get: () => undefined, memo: (key, fn) => fn() };
	const device = services.devices.register(services.devices.fromRequest(ctx), { country: 'US' });

	const bundle = Buffer.concat([
		makeTicket({ ticketId: '1633213454495676', titleId: '0005000010101A00', consoleId: 0x12345678 }),
		makeTicket({ ticketId: '1633213454495677', titleId: '0005000C10101A00', consoleId: 0x12345678 }),
		makeTicket({ ticketId: '1398765432109876', titleId: '0004000000030800', consoleId: 0x0ABCDEF0 }),
		minimalTicket('1000000000000001')
	]);

	const admin = await app.admin();
	let response = await admin.post('tickets/import', bundle);
	assert.equal(response.status, 200, JSON.stringify(response.data));
	assert.equal(response.data.imported, 4);
	assert.equal(response.data.failed, 0);
	assert.deepEqual(response.data.results.map(entry => entry.ticket.platform), ['wup', 'wup', 'ctr', 'wup']);
	assert.deepEqual(response.data.results.map(entry => entry.ticket.kind), ['personal', 'personal', 'personal', 'common']);

	// Personal tickets got purchase records; the console's two are assigned to it
	assert.equal(response.data.results[0].purchase_created, true);
	assert.equal(services.purchases.findByTicketId('1633213454495676').device_ref, device.id);
	assert.equal(services.purchases.findByTicketId('1633213454495677').device_ref, device.id);
	assert.equal(services.purchases.findByTicketId('1398765432109876').device_ref, null);
	assert.deepEqual(services.purchases.tivsForDevice(services.devices.findById(device.id)).sort(), ['1633213454495676.0', '1633213454495677.0']);

	// The bytes served for a ticket are exactly the ones in the file
	assert.ok(services.tickets.findByTicketId('1633213454495677')[0].data.equals(bundle.subarray(848, 1696)));

	// Importing the same file again: all duplicates, nothing new
	response = await admin.post('tickets/import', bundle);
	assert.equal(response.data.imported, 0);
	assert.equal(response.data.duplicates, 4);

	// A platform filter rejects the other platform's tickets one by one
	const mixed = Buffer.concat([
		makeTicket({ ticketId: '301', titleId: '0005000010102172', consoleId: 1 }),
		makeTicket({ ticketId: '302', titleId: '0004000000045600', consoleId: 1 })
	]);
	response = await admin.post('tickets/import', mixed, { query: { platform: 'wup' } });
	assert.equal(response.data.imported, 1);
	assert.equal(response.data.failed, 1);
	assert.match(response.data.results[1].error, /not a Wii U ticket/);

	// Files without any ticket are refused
	assert.equal((await admin.post('tickets/import', Buffer.from('hello world, this is not a ticket'))).status, 400);
	assert.equal((await admin.post('tickets/import', Buffer.alloc(0))).status, 400);

	// Login and CSRF are required
	assert.equal((await app.fetch('/admin/api/tickets/import', { method: 'POST', body: bundle })).status, 401);
	const noCsrf = await app.fetch('/admin/api/tickets/import', { method: 'POST', body: bundle, headers: { Cookie: admin.cookie, 'Content-Type': 'application/octet-stream' } });
	assert.equal(noCsrf.status, 403);
});

test('every ticket is stored byte for byte, including ones with a short content-index size', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { tickets } = app.app.services;

	const withSize = (ticketId, totalHeaderSize) => {
		const ticket = Buffer.from(minimalTicket(ticketId));
		ticket.writeUInt32BE(totalHeaderSize, 0x140 + 0x164 + 4);

		return ticket;
	};
	const pieces = [withSize('501', 0), withSize('502', 8), withSize('503', 0x14), makeTicket({ ticketId: '504' })];
	const outcome = tickets.importTicketFile(Buffer.concat(pieces));

	assert.deepEqual(outcome.errors, []);
	assert.equal(outcome.results.length, 4);

	pieces.forEach((piece, index) => {
		const stored = tickets.findByTicketId(String(501 + index))[0];
		assert.ok(stored.data.equals(piece), `ticket ${501 + index} stored exactly as found (${stored.data.length} vs ${piece.length} bytes)`);
	});
});

test('POST /tickets/import reports whether an appended certificate chain matches the configured one', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const ctrChain = Buffer.concat(defaultCerts.ctr.map(cert => Buffer.from(cert, 'base64')));
	const cetk = ticketId => makeTicket({ ticketId, titleId: '0005000010102000', consoleId: 0 });

	let response = await admin.post('tickets/import', Buffer.concat([cetk('601'), CHAIN]));
	assert.equal(response.data.certificates_match, true);
	assert.deepEqual(response.data.certificates.map(cert => cert.name), ['CA00000003', 'XS0000000c']);
	assert.equal(response.data.certificates[0].base64, undefined, 'certificate bytes are not echoed back');

	response = await admin.post('tickets/import', Buffer.concat([cetk('602'), ctrChain]));
	assert.equal(response.data.certificates_match, false, 'a Wii U ticket with the 3DS chain');

	response = await admin.post('tickets/import', cetk('603'));
	assert.equal(response.data.certificates_match, null, 'no chain in the file');
});
