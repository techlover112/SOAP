// Web UI API: ticket library (/tickets) and known tickets / purchase records (/purchases).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startTestApp, makeTicket, DEVICE_IDS } = require('./helpers');

const WUP_TITLE = '0005000010101A00';
const WUP_TITLE_2 = '0005000010102172';
const CTR_TITLE = '0004000000030800';
const WUP_CONSOLE = 0x12345678; // low 32 bits of DEVICE_IDS.wup
const CTR_CONSOLE = 0x0ABCDEF0; // low 32 bits of DEVICE_IDS.ctr

/** Synthetic certificate (zeroed signature and key) with the real size layout. */
function makeCert({ issuer, name, signatureType = 0x00010004, keyType = 1 }) {
	const signatureSizes = { 0x00010003: 0x200 + 0x3C, 0x00010004: 0x100 + 0x3C, 0x00010005: 0x3C + 0x40 };
	const keySizes = { 0: 0x200 + 4 + 0x34, 1: 0x100 + 4 + 0x34, 2: 0x3C + 0x3C };
	const header = 4 + signatureSizes[signatureType];
	const buffer = Buffer.alloc(header + 0x88 + keySizes[keyType]);

	buffer.writeUInt32BE(signatureType, 0);
	buffer.write(issuer, header, 'latin1');
	buffer.writeUInt32BE(keyType, header + 0x40);
	buffer.write(name, header + 0x44, 'latin1');

	return buffer;
}

const CA_CERT = makeCert({ issuer: 'Root', name: 'CA00000003', signatureType: 0x00010003 });
const XS_CERT = makeCert({ issuer: 'Root-CA00000003', name: 'XS0000000c' });

/** Create (and optionally register) a device the way the SOAP layer does. */
function addDevice(app, platform, { register = true } = {}) {
	const { devices } = app.app.services;
	const ctx = { deviceId: DEVICE_IDS[platform], platform, get: () => undefined, memo: (key, fn) => fn() };
	const device = devices.fromRequest(ctx);

	return register ? devices.register(device) : device;
}

async function setup(t) {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();

	return { app, admin };
}

test('ticket and purchase APIs require login and CSRF', async t => {
	const { app, admin } = await setup(t);

	for (const apiPath of ['tickets', 'tickets/certs/wup', 'purchases', 'purchases/unknown', 'purchases/export']) {
		assert.equal((await app.fetch(`/admin/api/${apiPath}`)).status, 401, apiPath);
	}

	const ticket = makeTicket();
	const noCsrf = await app.fetch('/admin/api/tickets', {
		method: 'POST',
		headers: { Cookie: admin.cookie, 'Content-Type': 'application/octet-stream' },
		body: ticket
	});
	assert.equal(noCsrf.status, 403);

	for (const [method, apiPath] of [['POST', 'purchases'], ['POST', 'purchases/bulk'], ['POST', 'purchases/claim'], ['PUT', 'tickets/certs/wup'], ['DELETE', 'tickets/certs/wup']]) {
		const response = await app.fetch(`/admin/api/${apiPath}`, {
			method,
			headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' },
			body: method === 'DELETE' ? undefined : '{}'
		});
		assert.equal(response.status, 403, `${method} ${apiPath}`);
	}

	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM tickets').count, 0);
	assert.equal((await admin.get('tickets')).status, 200);
});

test('ticket upload: bare, with certificates, duplicates and bad files', async t => {
	const { app, admin } = await setup(t);

	// Bare personal ticket: imported, purchase record created (no device yet)
	const bare = makeTicket({ ticketId: '1633213454495676', titleId: WUP_TITLE, consoleId: WUP_CONSOLE, titleVersion: 16 });
	const first = await admin.post('tickets', bare, { query: { notes: 'dumped from my console' } });
	assert.equal(first.status, 201);
	assert.equal(first.data.created, true);
	assert.equal(first.data.ticket.platform, 'wup');
	assert.equal(first.data.ticket.ticket_id, '1633213454495676');
	assert.equal(first.data.ticket.ticket_id_hex, '0005CD6623CC2FBC');
	assert.equal(first.data.ticket.console_id, '12345678');
	assert.equal(first.data.ticket.kind, 'personal');
	assert.equal(first.data.ticket.title_version, 16);
	assert.equal(first.data.ticket.notes, 'dumped from my console');
	assert.equal(first.data.ticket.data, undefined, 'binary data is never returned');
	assert.deepEqual(first.data.certificates, []);
	assert.equal(first.data.certificates_match, null);
	assert.equal(first.data.purchase_created, true);
	assert.equal(first.data.purchase.ticket_id, '1633213454495676');
	assert.equal(first.data.purchase.device_ref, null);
	assert.equal(first.data.ticket.purchase.id, first.data.purchase.id);
	assert.equal(first.data.ticket.purchase.serves, true);

	// The same ticket with a certificate chain appended (cetk style) is a duplicate
	const withCerts = Buffer.concat([bare, CA_CERT, XS_CERT]);
	const duplicate = await admin.post('tickets', withCerts);
	assert.equal(duplicate.status, 200);
	assert.equal(duplicate.data.created, false);
	assert.equal(duplicate.data.ticket.id, first.data.ticket.id);
	assert.equal(duplicate.data.purchase_created, false);
	assert.deepEqual(duplicate.data.certificates, [{ issuer: 'Root', name: 'CA00000003' }, { issuer: 'Root-CA00000003', name: 'XS0000000c' }]);
	assert.equal(duplicate.data.certificates_match, false, 'synthetic certs differ from the default chain');

	// A new 3DS common ticket (cetk) with certificates: no purchase record for common tickets
	const cetk = Buffer.concat([makeTicket({ ticketId: '281474976710657', titleId: CTR_TITLE, consoleId: 0 }), CA_CERT, XS_CERT]);
	const common = await admin.post('tickets', cetk, { query: { platform: 'ctr' } });
	assert.equal(common.status, 201);
	assert.equal(common.data.ticket.kind, 'common');
	assert.equal(common.data.ticket.platform, 'ctr');
	assert.equal(common.data.ticket.size, 0x350, 'certificates are stripped from the stored ticket');
	assert.equal(common.data.purchase, null);
	assert.equal(common.data.certificates.length, 2);

	// Bad files
	const garbage = await admin.post('tickets', Buffer.from('definitely not a ticket'));
	assert.equal(garbage.status, 400);
	assert.match(garbage.data.error, /Not a ticket file/);

	const empty = await admin.call('POST', 'tickets', Buffer.alloc(0));
	assert.equal(empty.status, 400);

	const tmdLike = Buffer.alloc(0x140 + 0x9C4);
	tmdLike.writeUInt32BE(0x00010004, 0);
	const tmd = await admin.post('tickets', tmdLike);
	assert.equal(tmd.status, 400);
	assert.match(tmd.data.error, /format version/);

	const wrongPlatform = await admin.post('tickets', makeTicket({ ticketId: '5', titleId: WUP_TITLE }), { query: { platform: 'ctr' } });
	assert.equal(wrongPlatform.status, 400);
	assert.match(wrongPlatform.data.error, /Wii U title/);

	const unknownPlatform = await admin.post('tickets', makeTicket({ ticketId: '6', titleId: '0001000148414A45' }));
	assert.equal(unknownPlatform.status, 400);
	assert.match(unknownPlatform.data.error, /Cannot tell the platform/);

	const badPlatform = await admin.post('tickets', bare, { query: { platform: 'wii' } });
	assert.equal(badPlatform.status, 400);

	const tooLarge = await admin.post('tickets', Buffer.alloc(1024 * 1024 + 1));
	assert.equal(tooLarge.status, 413);

	// JSON upload with base64 data (for scripts)
	const json = await admin.post('tickets', { data: makeTicket({ ticketId: '77', titleId: WUP_TITLE_2, consoleId: 0 }).toString('base64') });
	assert.equal(json.status, 201);
	assert.equal(json.data.ticket.ticket_id, '77');

	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM tickets').count, 3);
});

test('uploaded personal tickets are assigned to the device with the same console ID', async t => {
	const { app, admin } = await setup(t);
	const device = addDevice(app, 'wup');

	const upload = await admin.post('tickets', makeTicket({ ticketId: '1000', titleId: WUP_TITLE, consoleId: WUP_CONSOLE }));
	assert.equal(upload.status, 201);
	assert.equal(upload.data.purchase.device_ref, device.id);
	assert.equal(upload.data.purchase.device_id, DEVICE_IDS.wup);
	assert.equal(upload.data.purchase.account_id, device.account_id);
	assert.equal(upload.data.ticket.purchase.device_id, DEVICE_IDS.wup);
	assert.equal(upload.data.ticket.purchase.console_mismatch, false);
	assert.deepEqual(app.app.services.purchases.tivsForDevice(device), ['1000.0']);

	// A 3DS ticket uploaded before its console is known stays unassigned...
	const early = await admin.post('tickets', makeTicket({ ticketId: '2000', titleId: CTR_TITLE, consoleId: CTR_CONSOLE }));
	assert.equal(early.data.purchase.device_ref, null);

	// ...and a manually created record without a ticket link is linked by "claim"
	const manual = await admin.post('purchases', { ticket_id: '3000', title_id: CTR_TITLE, ticket_ref: null });
	assert.equal(manual.status, 201);
	assert.equal(manual.data.ticket_ref, null);
	await admin.post('tickets', makeTicket({ ticketId: '3000', titleId: CTR_TITLE, consoleId: CTR_CONSOLE }));
	app.app.db.run('UPDATE purchases SET ticket_ref = NULL WHERE ticket_id = ?', ['3000']);

	// The console shows up (unregistered: nothing is claimed automatically)
	const ctr = addDevice(app, 'ctr', { register: false });
	const claim = await admin.post('purchases/claim');
	assert.equal(claim.status, 200);
	assert.equal(claim.data.linked, 1);
	assert.equal(claim.data.claimed, 2);
	assert.deepEqual(claim.data.per_device, [{ id: ctr.id, device_id: DEVICE_IDS.ctr, account_id: null, claimed: 2 }]);
	assert.equal(claim.data.unassigned, 0);

	const owned = await admin.get('purchases', { query: { device_id: DEVICE_IDS.ctr } });
	assert.equal(owned.data.total, 2);
	assert.ok(owned.data.items.every(item => item.ticket_present && !item.console_mismatch));
	assert.ok(owned.data.items.every(item => item.device_id === DEVICE_IDS.ctr && item.console_id === '0ABCDEF0' && item.ticket_console_id === '0ABCDEF0'));
});

test('purchase records: create, validate, read, update, delete and list filters', async t => {
	const { app, admin } = await setup(t);
	const wup = addDevice(app, 'wup');
	const ctr = addDevice(app, 'ctr');

	// Validation
	assert.equal((await admin.post('purchases', { ticket_id: 'abc', title_id: WUP_TITLE })).status, 400);
	assert.equal((await admin.post('purchases', { ticket_id: '18446744073709551616', title_id: WUP_TITLE })).status, 400, 'above 2^64-1');
	assert.equal((await admin.post('purchases', { ticket_id: '10', title_id: 'xyz' })).status, 400);
	assert.match((await admin.post('purchases', { ticket_id: '10' })).data.error, /title_id is required/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: WUP_TITLE, status: 'stolen' })).data.error, /status must be one of/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: CTR_TITLE, platform: 'wup' })).data.error, /3DS title/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: WUP_TITLE, device_id: '42' })).data.error, /No device matches/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: WUP_TITLE, device_id: DEVICE_IDS.ctr })).data.error, /is a 3DS/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: WUP_TITLE, limits: [{ Limits: -1, LimitKind: 'PR' }] })).data.error, /Limits/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: WUP_TITLE, currency: 'dollars' })).data.error, /currency/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: WUP_TITLE, price_amount: 'free' })).data.error, /price_amount/);
	assert.match((await admin.post('purchases', { ticket_id: '10', title_id: WUP_TITLE, purchased_at: 'yesterday-ish' })).data.error, /purchased_at/);
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM purchases').count, 0);

	// Create with a hex ticket ID and every field
	const created = await admin.post('purchases', {
		ticket_id: '00000000000000ff',
		tiv_version: 2,
		title_id: WUP_TITLE.toLowerCase(),
		device_id: DEVICE_IDS.wup,
		status: 'active',
		price_amount: '4.99',
		currency: 'usd',
		license_kind: 'permanent',
		limits: [{ Limits: 0, LimitKind: 'pr' }],
		purchased_at: '2024-02-03T04:05:06.007Z',
		item_id: 1234,
		notes: 'bought on day one'
	});
	assert.equal(created.status, 201);
	const record = created.data;
	assert.equal(record.ticket_id, '255');
	assert.equal(record.ticket_id_hex, '00000000000000FF');
	assert.equal(record.tiv, '255.2');
	assert.equal(record.title_id, WUP_TITLE);
	assert.equal(record.platform, 'wup');
	assert.equal(record.device_ref, wup.id);
	assert.equal(record.device_id, DEVICE_IDS.wup);
	assert.equal(record.account_id, wup.account_id);
	assert.equal(record.currency, 'USD');
	assert.equal(record.license_kind, 'PERMANENT');
	assert.deepEqual(record.limits, [{ Limits: 0, LimitKind: 'PR' }]);
	assert.equal(record.purchased_at, Date.parse('2024-02-03T04:05:06.007Z'));
	assert.equal(record.source, 'manual');
	assert.match(record.transaction_id, /^\d+$/);
	assert.equal(record.ticket_present, false);
	assert.equal(record.device.device_id, DEVICE_IDS.wup);
	assert.equal(record.device.device_token, undefined, 'device tokens are never exposed');

	// Duplicate ticket ID
	const duplicate = await admin.post('purchases', { ticket_id: '255', title_id: WUP_TITLE });
	assert.equal(duplicate.status, 409);

	// Ticket file in the library: title and platform come from it, and it is linked
	const libraryTicket = (await admin.post('tickets', makeTicket({ ticketId: '500', titleId: CTR_TITLE, consoleId: 0 }))).data.ticket;
	const linked = await admin.post('purchases', { ticket_id: '500', account_id: ctr.account_id });
	assert.equal(linked.status, 201);
	assert.equal(linked.data.title_id, CTR_TITLE);
	assert.equal(linked.data.platform, 'ctr');
	assert.equal(linked.data.ticket_ref, libraryTicket.id);
	assert.equal(linked.data.ticket_present, true);
	assert.equal(linked.data.device_ref, ctr.id);
	assert.match((await admin.post('purchases', { ticket_id: '500', title_id: CTR_TITLE, device_ref: ctr.id })).data.error, /already exists/);

	// A library ticket for another title cannot be linked
	await app.app.db.run('DELETE FROM purchases WHERE ticket_id = ?', ['500']);
	assert.match((await admin.post('purchases', { ticket_id: '500', title_id: '0004000000031234' })).data.error, /is for title/);
	const relinked = await admin.post('purchases', { ticket_id: '500', device: ctr.account_id });
	assert.equal(relinked.data.device_ref, ctr.id, 'device given as free text (AccountId)');

	// A personal ticket of another console assigned to this device is flagged
	await admin.post('tickets', makeTicket({ ticketId: '600', titleId: WUP_TITLE_2, consoleId: 0x99999999 }));
	const foreign = await admin.put(`purchases/${app.app.services.purchases.findByTicketId('600').id}`, { device_ref: wup.id });
	assert.equal(foreign.status, 200);
	assert.equal(foreign.data.console_mismatch, true);

	// Read / update
	const read = await admin.get(`purchases/${record.id}`);
	assert.equal(read.status, 200);
	assert.equal(read.data.ticket_id, '255');
	assert.deepEqual(read.data.library_tickets, []);
	assert.equal((await admin.get('purchases/999999')).status, 404);
	assert.equal((await admin.get('purchases/abc')).status, 400);

	const updated = await admin.put(`purchases/${record.id}`, { status: 'revoked', notes: 'refunded', tiv_version: 3, device: '' });
	assert.equal(updated.status, 200);
	assert.equal(updated.data.status, 'revoked');
	assert.equal(updated.data.notes, 'refunded');
	assert.equal(updated.data.tiv, '255.3');
	assert.equal(updated.data.device_ref, null);
	assert.equal(updated.data.price_amount, '4.99', 'unspecified fields are kept');
	assert.equal((await admin.put(`purchases/${record.id}`, { status: 'gone' })).status, 400);
	assert.equal((await admin.put(`purchases/${record.id}`, { ticket_id: '600' })).status, 409);
	assert.equal((await admin.put(`purchases/${record.id}`, { title_id: CTR_TITLE, platform: 'wup' })).status, 400);

	const moved = await admin.put(`purchases/${record.id}`, { ticket_id: '256' });
	assert.equal(moved.data.ticket_id, '256');

	// List filters
	const all = await admin.get('purchases');
	assert.equal(all.data.total, 3);
	assert.equal((await admin.get('purchases', { query: { status: 'revoked' } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { platform: 'ctr' } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { unassigned: '1' } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { missing_ticket: '1' } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { mismatch: '1' } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { device_ref: String(wup.id) } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { account_id: ctr.account_id } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { title_id: WUP_TITLE_2.toLowerCase() } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { q: '0000000000000100' } })).data.items[0].ticket_id, '256', 'hex ticket ID search');
	assert.equal((await admin.get('purchases', { query: { q: 'refund' } })).data.total, 1);
	assert.equal((await admin.get('purchases', { query: { status: 'nope' } })).status, 400);
	const paged = await admin.get('purchases', { query: { limit: '2', offset: '1', sort: 'ticket', dir: 'asc' } });
	assert.equal(paged.data.total, 3);
	assert.deepEqual(paged.data.items.map(item => item.ticket_id), ['500', '600']);
	assert.deepEqual((await admin.get('purchases', { query: { sort: 'ticket' } })).data.items.map(item => item.ticket_id), ['600', '500', '256']);

	const stats = await admin.get('purchases/stats');
	assert.equal(stats.data.total, 3);
	assert.equal(stats.data.unassigned, 1);
	assert.equal(stats.data.revoked, 1);
	assert.equal(stats.data.missing_ticket, 1);
	assert.equal(stats.data.console_mismatch, 1);

	// Delete
	assert.equal((await admin.del(`purchases/${record.id}`)).status, 200);
	assert.equal((await admin.get(`purchases/${record.id}`)).status, 404);
	assert.equal((await admin.del(`purchases/${record.id}`)).status, 404);
});

test('purchase bulk actions', async t => {
	const { app, admin } = await setup(t);
	const wup = addDevice(app, 'wup');
	const ids = [];

	for (const ticketId of ['11', '12', '13']) {
		ids.push((await admin.post('purchases', { ticket_id: ticketId, title_id: WUP_TITLE })).data.id);
	}

	const ctrRecord = (await admin.post('purchases', { ticket_id: '14', title_id: CTR_TITLE })).data.id;

	assert.equal((await admin.post('purchases/bulk', { ids, action: 'explode' })).status, 400);
	assert.equal((await admin.post('purchases/bulk', { ids: [], action: 'revoke' })).status, 400);
	assert.equal((await admin.post('purchases/bulk', { ids: ['x'], action: 'revoke' })).status, 400);
	assert.match((await admin.post('purchases/bulk', { ids, action: 'assign' })).data.error, /Choose the device/);

	const revoke = await admin.post('purchases/bulk', { ids, action: 'revoke' });
	assert.equal(revoke.status, 200);
	assert.equal(revoke.data.changed, 3);
	assert.equal((await admin.get('purchases', { query: { status: 'revoked' } })).data.total, 3);

	const activate = await admin.post('purchases/bulk', { ids: [ids[0], ids[0], 999], action: 'activate' });
	assert.equal(activate.data.requested, 2);
	assert.equal(activate.data.found, 1);
	assert.equal(activate.data.changed, 1);

	const assign = await admin.post('purchases/bulk', { ids: [...ids, ctrRecord], action: 'assign', device_ref: wup.id });
	assert.equal(assign.data.changed, 3);
	assert.equal(assign.data.skipped, 1, 'the 3DS record cannot belong to a Wii U');
	assert.equal(assign.data.device.device_id, DEVICE_IDS.wup);
	assert.equal((await admin.get('purchases', { query: { device_ref: String(wup.id) } })).data.total, 3);

	const unassign = await admin.post('purchases/bulk', { ids: [ids[1]], action: 'unassign' });
	assert.equal(unassign.data.changed, 1);
	assert.equal(app.app.services.purchases.get(ids[1]).device_ref, null);

	const remove = await admin.post('purchases/bulk', { ids: [ids[0], ids[2]], action: 'delete' });
	assert.equal(remove.data.changed, 2);
	assert.equal((await admin.get('purchases')).data.total, 2);
});

/** Comparable view of a purchase row. */
function snapshot(item) {
	return {
		ticket_id: item.ticket_id,
		tiv_version: item.tiv_version,
		platform: item.platform,
		title_id: item.title_id,
		device_ref: item.device_ref,
		ticket_ref: item.ticket_ref,
		status: item.status,
		license_kind: item.license_kind,
		price_amount: item.price_amount,
		currency: item.currency,
		limits: item.limits,
		item_id: item.item_id,
		transaction_id: item.transaction_id,
		purchased_at: item.purchased_at,
		source: item.source,
		notes: item.notes
	};
}

async function seedForExport(app, admin) {
	const wup = addDevice(app, 'wup');
	await admin.post('tickets', makeTicket({ ticketId: '1633213454495676', titleId: WUP_TITLE, consoleId: WUP_CONSOLE }));
	await admin.post('purchases', {
		ticket_id: '42', tiv_version: 1, title_id: WUP_TITLE_2, device_id: DEVICE_IDS.wup, status: 'revoked', price_amount: '-1.50',
		currency: 'EUR', license_kind: 'TRIAL', limits: [{ Limits: 7, LimitKind: 'DR' }, { Limits: 0, LimitKind: 'PR' }], item_id: 99,
		purchased_at: 1700000000123, notes: 'tricky, "quoted"\nmulti-line'
	});
	await admin.post('purchases', { ticket_id: '18446744073709551615', title_id: CTR_TITLE, notes: '=HYPERLINK("http://example.invalid")' });
	await admin.post('purchases', { ticket_id: '43', title_id: WUP_TITLE_2, notes: '  padded  ', source: 'shop' });

	return { wup };
}

test('purchases: CSV export -> import round trip', async t => {
	const { app, admin } = await setup(t);
	await seedForExport(app, admin);
	const before = (await admin.get('purchases', { query: { sort: 'ticket', dir: 'asc' } })).data.items.map(snapshot);
	assert.equal(before.length, 4);

	const exported = await admin.get('purchases/export', { query: { format: 'csv' }, raw: true });
	assert.equal(exported.status, 200);
	assert.match(exported.headers.get('content-disposition'), /attachment; filename="purchases-\d{4}-\d{2}-\d{2}\.csv"/);
	assert.match(exported.headers.get('content-type'), /text\/csv/);
	const csv = exported.body.toString('utf8');
	assert.equal(csv.split('\r\n')[0], 'ticket_id,ticket_id_hex,tiv_version,platform,title_id,title_name,device_id,account_id,status,license_kind,price_amount,currency,limits,item_id,transaction_id,purchased_at,source,notes,ticket_file,numbered');
	assert.match(csv, /'=HYPERLINK/, 'formula cells are neutralised');
	assert.match(csv, /,-1\.50,/, 'negative numbers are not');

	// Filters apply to the export
	const filtered = await admin.get('purchases/export', { query: { format: 'csv', platform: 'ctr' }, raw: true });
	assert.equal(filtered.body.toString('utf8').trim().split('\r\n').length, 2);

	// Skip mode leaves existing records alone
	const skip = await admin.post('purchases/import', { format: 'csv', data: csv, mode: 'skip' });
	assert.deepEqual(skip.data, { created: 0, updated: 0, skipped: 4, errors: [], warnings: [] });

	// Delete everything, import the file again: identical records
	const ids = before.map(item => app.app.services.purchases.findByTicketId(item.ticket_id).id);
	await admin.post('purchases/bulk', { ids, action: 'delete' });
	assert.equal((await admin.get('purchases')).data.total, 0);

	const imported = await admin.post('purchases/import', { format: 'csv', data: csv });
	assert.equal(imported.status, 200);
	assert.deepEqual(imported.data, { created: 4, updated: 0, skipped: 0, errors: [], warnings: [] });
	const after = (await admin.get('purchases', { query: { sort: 'ticket', dir: 'asc' } })).data.items.map(snapshot);
	assert.deepEqual(after, before);

	// Upsert updates records keyed by ticket ID; bad rows are reported, good ones still imported
	const edited = csv.replace('TRIAL', 'RENTAL') + '12345,,0,wup,not-a-title,,,,active\r\nnope,,0,wup,' + WUP_TITLE + '\r\n55,,0,,' + WUP_TITLE + ',,999999,,active\r\n';
	const upsert = await admin.post('purchases/import', { format: 'csv', data: edited, mode: 'upsert' });
	assert.equal(upsert.data.updated, 4);
	assert.equal(upsert.data.created, 1);
	assert.deepEqual(upsert.data.errors.map(error => error.row), [5, 6]);
	assert.match(upsert.data.errors[0].error, /title_id/);
	assert.match(upsert.data.errors[1].error, /ticket_id/);
	assert.equal(upsert.data.warnings.length, 1);
	assert.equal(upsert.data.warnings[0].row, 7);
	assert.equal(app.app.services.purchases.findByTicketId('42').license_kind, 'RENTAL');
	assert.equal(app.app.services.purchases.findByTicketId('55').device_ref, null);

	// Header problems
	assert.equal((await admin.post('purchases/import', { format: 'csv', data: 'a,b\r\n1,2' })).status, 400);
	assert.equal((await admin.post('purchases/import', { format: 'csv', data: 'ticket_id\r\n"unterminated' })).status, 400);
	assert.equal((await admin.post('purchases/import', { format: 'xml', data: '<x/>' })).status, 400);
	assert.equal((await admin.post('purchases/import', { format: 'csv', data: csv, mode: 'merge' })).status, 400);
});

test('purchases: CSV escaping of formula-like cells is lossless', async t => {
	const { app, admin } = await setup(t);
	const notes = ['=1+1', '\'=already escaped', '\'\'+two apostrophes', '@mention', '-minus text', '\'plain apostrophe'];

	for (const [index, note] of notes.entries()) {
		assert.equal((await admin.post('purchases', { ticket_id: String(100 + index), title_id: WUP_TITLE, notes: note })).status, 201);
	}

	const csv = (await admin.get('purchases/export', { query: { format: 'csv' }, raw: true })).body.toString('utf8');
	assert.match(csv, /,'=1\+1,/);
	assert.match(csv, /,''=already escaped,/);
	assert.match(csv, /,'plain apostrophe,/, 'an apostrophe before ordinary text is left alone');

	app.app.db.run('DELETE FROM purchases');
	const imported = await admin.post('purchases/import', { format: 'csv', data: csv });
	assert.equal(imported.data.created, notes.length);

	for (const [index, note] of notes.entries()) {
		assert.equal(app.app.services.purchases.findByTicketId(String(100 + index)).notes, note);
	}
});

test('purchases: JSON export -> import round trip', async t => {
	const { app, admin } = await setup(t);
	await seedForExport(app, admin);
	const before = (await admin.get('purchases', { query: { sort: 'ticket', dir: 'asc' } })).data.items.map(snapshot);

	const exported = await admin.get('purchases/export', { query: { format: 'json' }, raw: true });
	assert.equal(exported.status, 200);
	assert.match(exported.headers.get('content-disposition'), /\.json"/);
	const json = exported.body.toString('utf8');
	const records = JSON.parse(json);
	assert.equal(records.length, 4);
	assert.equal(records.find(entry => entry.ticket_id === '42').device_id, DEVICE_IDS.wup);
	assert.deepEqual(records.find(entry => entry.ticket_id === '42').limits, [{ Limits: 7, LimitKind: 'DR' }, { Limits: 0, LimitKind: 'PR' }]);
	assert.equal(records.find(entry => entry.ticket_id === '1633213454495676').ticket_file, 'yes');

	app.app.db.run('DELETE FROM purchases');

	// Format is detected from the text when omitted
	const imported = await admin.post('purchases/import', { data: json });
	assert.deepEqual(imported.data, { created: 4, updated: 0, skipped: 0, errors: [], warnings: [] });
	const after = (await admin.get('purchases', { query: { sort: 'ticket', dir: 'asc' } })).data.items.map(snapshot);
	assert.deepEqual(after, before);

	const again = await admin.post('purchases/import', { format: 'json', data: JSON.stringify({ purchases: records }), mode: 'upsert' });
	assert.equal(again.data.updated, 4);

	const bad = await admin.post('purchases/import', { format: 'json', data: '[{"ticket_id": "1", "title_id": "zz"}, 5]' });
	assert.equal(bad.data.created, 0);
	assert.deepEqual(bad.data.errors.map(error => error.row), [1, 2]);
	assert.equal((await admin.post('purchases/import', { format: 'json', data: '{not json' })).status, 400);
	assert.equal((await admin.post('purchases/import', { format: 'json', data: '"text"' })).status, 400);
});

test('unknown ticket requests: list, resolve and dismiss', async t => {
	const { app, admin } = await setup(t);
	const { purchases } = app.app.services;
	const wup = addDevice(app, 'wup');

	purchases.recordUnknown('wup', '777', DEVICE_IDS.wup, 'AccountGetETickets');
	purchases.recordUnknown('wup', '777', DEVICE_IDS.wup, 'AccountGetETicketDetails');
	purchases.recordUnknown('wup', '777', '', 'AccountGetETickets');
	purchases.recordUnknown('ctr', '888', DEVICE_IDS.ctr, 'AccountGetETickets');
	purchases.recordUnknown('wup', 'garbage', DEVICE_IDS.wup, 'AccountGetETickets');

	const list = await admin.get('purchases/unknown');
	assert.equal(list.status, 200);
	assert.equal(list.data.total, 4, 'one row per ticket ID and device');
	const entry = list.data.items.find(item => item.ticket_id === '777' && item.device_id === DEVICE_IDS.wup);
	assert.equal(entry.request_count, 2);
	assert.equal(entry.action, 'AccountGetETicketDetails');
	assert.equal(entry.device_ref, wup.id);
	assert.equal(entry.account_id, wup.account_id);
	assert.equal(entry.ticket_id_hex, '0000000000000309');
	assert.equal(entry.purchase_id, null);
	assert.equal((await admin.get('purchases/unknown', { query: { platform: 'ctr' } })).data.total, 1);
	assert.equal((await admin.get('purchases/unknown', { query: { q: '0000000000000378' } })).data.items[0].ticket_id, '888');
	assert.equal((await admin.get('purchases/stats')).data.unknown, 4);

	// No title and no library ticket: the title ID is needed
	const missingTitle = await admin.post(`purchases/unknown/${entry.id}/resolve`, {});
	assert.equal(missingTitle.status, 400);
	assert.match(missingTitle.data.error, /title_id/);

	const resolved = await admin.post(`purchases/unknown/${entry.id}/resolve`, { title_id: WUP_TITLE, notes: 'from the unknown list' });
	assert.equal(resolved.status, 201);
	assert.equal(resolved.data.created, true);
	assert.equal(resolved.data.removed, 2, 'both entries for ticket 777 are answered');
	assert.equal(resolved.data.purchase.ticket_id, '777');
	assert.equal(resolved.data.purchase.device_ref, wup.id, 'defaults to the console that asked');
	assert.equal(resolved.data.purchase.source, 'unknown-request');
	assert.equal(resolved.data.purchase.notes, 'from the unknown list');
	assert.equal(resolved.data.purchase.ticket_present, false);

	// A library ticket uploaded afterwards supplies the title ID
	const ctrEntry = (await admin.get('purchases/unknown', { query: { platform: 'ctr' } })).data.items[0];
	await admin.post('tickets', makeTicket({ ticketId: '888', titleId: CTR_TITLE, consoleId: 0 }));
	assert.equal((await admin.get('purchases/unknown', { query: { platform: 'ctr' } })).data.items[0].library_title_id, CTR_TITLE);
	const fromLibrary = await admin.post(`purchases/unknown/${ctrEntry.id}/resolve`, { device_ref: '' });
	assert.equal(fromLibrary.status, 201);
	assert.equal(fromLibrary.data.purchase.title_id, CTR_TITLE);
	assert.equal(fromLibrary.data.purchase.ticket_present, true);
	assert.equal(fromLibrary.data.purchase.device_ref, null, 'explicitly unassigned');

	// Invalid ticket IDs can only be dismissed
	const garbage = (await admin.get('purchases/unknown')).data.items.find(item => item.ticket_id === 'garbage');
	assert.equal((await admin.post(`purchases/unknown/${garbage.id}/resolve`, { title_id: WUP_TITLE })).status, 400);
	assert.equal((await admin.del(`purchases/unknown/${garbage.id}`)).status, 200);
	assert.equal((await admin.del(`purchases/unknown/${garbage.id}`)).status, 404);
	assert.equal((await admin.post('purchases/unknown/424242/resolve', { title_id: WUP_TITLE })).status, 404);

	// Resolving a ticket that has a record already just removes the entry
	purchases.recordUnknown('wup', '777', '99', 'AccountGetETickets');
	const again = (await admin.get('purchases/unknown')).data.items[0];
	const existing = await admin.post(`purchases/unknown/${again.id}/resolve`, { title_id: WUP_TITLE });
	assert.equal(existing.status, 200);
	assert.equal(existing.data.created, false);
	assert.equal(existing.data.purchase.id, resolved.data.purchase.id);

	purchases.recordUnknown('wup', '1', '', 'x');
	purchases.recordUnknown('wup', '2', '', 'x');
	assert.equal((await admin.del('purchases/unknown')).data.removed, 2);
	assert.equal((await admin.get('purchases/unknown')).data.total, 0);
});

test('ticket library: list, detail, download, notes, delete and folder scan', async t => {
	const { app, admin } = await setup(t);
	const wup = addDevice(app, 'wup');
	app.app.db.run(`INSERT INTO titles (platform, title_id, category, name, created_at, updated_at)
		VALUES ('wup', ?, 'title', 'Test Game', 0, 0)`, [WUP_TITLE]);

	const personal = (await admin.post('tickets', makeTicket({ ticketId: '1633213454495676', titleId: WUP_TITLE, consoleId: WUP_CONSOLE, accountId: 77 }))).data.ticket;
	const common = (await admin.post('tickets', makeTicket({ ticketId: '9', titleId: CTR_TITLE, consoleId: 0 }))).data.ticket;
	await admin.post('tickets', makeTicket({ ticketId: '10', titleId: WUP_TITLE_2, consoleId: 0x55555555 }));

	// List + filters
	const list = await admin.get('tickets');
	assert.equal(list.data.total, 3);
	assert.ok(list.data.items.every(item => item.data === undefined));
	const listed = list.data.items.find(item => item.id === personal.id);
	assert.equal(listed.title_name, 'Test Game');
	assert.equal(listed.purchase.device_id, DEVICE_IDS.wup);
	assert.equal(listed.purchase.status, 'active');
	assert.equal((await admin.get('tickets', { query: { platform: 'ctr' } })).data.total, 1);
	assert.equal((await admin.get('tickets', { query: { kind: 'common' } })).data.items[0].id, common.id);
	assert.equal((await admin.get('tickets', { query: { purchase: 'without' } })).data.total, 1);
	assert.equal((await admin.get('tickets', { query: { console_id: '0x12345678' } })).data.total, 1);
	assert.equal((await admin.get('tickets', { query: { title_id: WUP_TITLE_2 } })).data.total, 1);
	assert.equal((await admin.get('tickets', { query: { q: 'test game' } })).data.total, 1);
	assert.equal((await admin.get('tickets', { query: { q: '0005CD6623CC2FBC' } })).data.items[0].id, personal.id, 'hex ticket ID search');
	assert.equal((await admin.get('tickets', { query: { q: personal.sha256.slice(0, 12) } })).data.total, 1);
	assert.equal((await admin.get('tickets', { query: { kind: 'other' } })).status, 400);
	assert.equal((await admin.get('tickets', { query: { console_id: 'xyz' } })).status, 400);

	const stats = await admin.get('tickets/stats');
	assert.deepEqual(stats.data, { total: 3, personal: 2, common: 1, wup: 2, ctr: 1, personal_without_purchase: 0 });

	// Detail with the parsed ticket and its purchase records
	const detail = await admin.get(`tickets/${personal.id}`);
	assert.equal(detail.status, 200);
	assert.equal(detail.data.parsed.ticketId, '1633213454495676');
	assert.equal(detail.data.parsed.ticketIdHex, '0005CD6623CC2FBC');
	assert.equal(detail.data.parsed.accountId, 77);
	assert.equal(detail.data.parsed.issuer, 'Root-CA00000003-XS0000000c');
	assert.equal(detail.data.purchases.length, 1);
	assert.equal(detail.data.purchases[0].device_id, DEVICE_IDS.wup);
	assert.equal(detail.data.console_device.id, wup.id);
	assert.equal(detail.data.data, undefined);
	assert.equal((await admin.get('tickets/99999')).status, 404);

	// Download: the stored bytes, named <TITLEID>.<ticketId>.tik
	const download = await admin.get(`tickets/${personal.id}/download`, { raw: true });
	assert.equal(download.status, 200);
	assert.match(download.headers.get('content-disposition'), new RegExp(`attachment; filename="${WUP_TITLE}\\.1633213454495676\\.tik"`));
	assert.deepEqual(download.body, app.app.services.tickets.get(personal.id).data);

	// Notes
	const notes = await admin.put(`tickets/${personal.id}`, { notes: 'from my Wii U' });
	assert.equal(notes.status, 200);
	assert.equal(notes.data.notes, 'from my Wii U');
	assert.equal((await admin.put(`tickets/${personal.id}`, {})).status, 400);

	// Delete: the purchase record stays, unlinked
	const purchaseId = listed.purchase.id;
	const removed = await admin.del(`tickets/${personal.id}`);
	assert.equal(removed.status, 200);
	assert.equal(removed.data.purchases_unlinked, 1);
	assert.equal((await admin.get(`tickets/${personal.id}`)).status, 404);
	const orphan = await admin.get(`purchases/${purchaseId}`);
	assert.equal(orphan.data.ticket_ref, null);
	assert.equal(orphan.data.ticket_present, false);

	// Scan the titles folder
	const dir = path.join(app.titlesDir, 'wup', 'title', '00050000101999FF');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'title.tik'), makeTicket({ ticketId: '1504125632659492', titleId: '00050000101999FF', consoleId: WUP_CONSOLE }));
	fs.writeFileSync(path.join(dir, 'cetk'), Buffer.from('broken'));
	const scan = await admin.post('tickets/scan');
	assert.equal(scan.status, 200);
	assert.equal(scan.data.imported, 1);
	assert.equal(scan.data.purchases_created, 1);
	assert.equal(scan.data.failed.length, 1);
	assert.match(scan.data.failed[0].path, /cetk$/);
	assert.equal(app.app.services.purchases.findByTicketId('1504125632659492').device_ref, wup.id);

	const rescan = await admin.post('tickets/scan');
	assert.equal(rescan.data.imported, 0);
	assert.equal(rescan.data.existing, 1);
	assert.equal(rescan.data.purchases_created, 0);
});

test('certificate chains: describe, replace from cetk or certificate file, reset', async t => {
	const { app, admin } = await setup(t);

	const initial = await admin.get('tickets/certs/wup');
	assert.equal(initial.status, 200);
	assert.equal(initial.data.custom, false);
	assert.deepEqual(initial.data.certificates.map(cert => cert.name), ['CA00000003', 'XS0000000c']);
	const defaults = app.app.services.tickets.getCerts('wup');
	assert.equal((await admin.get('tickets/certs/wii')).status, 400);

	const both = await admin.get('tickets/certs');
	assert.deepEqual(Object.keys(both.data), ['wup', 'ctr']);

	// From a cetk (ticket + chain)
	const cetk = Buffer.concat([makeTicket({ ticketId: '1', titleId: WUP_TITLE, consoleId: 0 }), CA_CERT, XS_CERT]);
	const replaced = await admin.put('tickets/certs/wup', cetk);
	assert.equal(replaced.status, 200);
	assert.equal(replaced.data.custom, true);
	assert.deepEqual(replaced.data.certificates.map(cert => `${cert.issuer}-${cert.name}`), ['Root-CA00000003', 'Root-CA00000003-XS0000000c']);
	assert.equal(replaced.data.warning, undefined);
	assert.deepEqual(app.app.services.tickets.getCerts('wup'), [CA_CERT.toString('base64'), XS_CERT.toString('base64')]);
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM tickets').count, 0, 'replacing certificates does not import the ticket');

	// From a standalone certificate file (XS first, like some dumps)
	const chain = await admin.put('tickets/certs/ctr', Buffer.concat([XS_CERT, CA_CERT]));
	assert.equal(chain.status, 200);
	assert.deepEqual(chain.data.certificates.map(cert => cert.name), ['XS0000000c', 'CA00000003']);

	// A chain without a ticket signer gets a warning
	const caOnly = await admin.put('tickets/certs/ctr', CA_CERT);
	assert.match(caOnly.data.warning, /XS/);

	// Not certificates / a ticket without a chain
	assert.equal((await admin.put('tickets/certs/wup', Buffer.from('nope'))).status, 400);
	assert.equal((await admin.put('tickets/certs/wup', makeTicket())).status, 400);
	assert.equal((await admin.call('PUT', 'tickets/certs/wup', Buffer.alloc(0))).status, 400);

	// The uploaded cetk now matches the configured chain
	const upload = await admin.post('tickets', cetk);
	assert.equal(upload.data.certificates_match, true);

	// Reset to the defaults
	const reset = await admin.del('tickets/certs/wup');
	assert.equal(reset.status, 200);
	assert.equal(reset.data.custom, false);
	assert.deepEqual(app.app.services.tickets.getCerts('wup'), defaults);
});
