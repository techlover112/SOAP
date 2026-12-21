// Importing a .zip full of ticket files (any folder layout) through POST /tickets/import.

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { startTestApp, makeTicket } = require('./helpers');
const zip = require('../src/lib/zip');

/** Minimal ZIP writer for tests: [{ name, data, method: 0|8, flags, claimSize }]. */
function makeZip(files) {
	const locals = [];
	const centrals = [];
	let offset = 0;

	for (const file of files) {
		const name = Buffer.from(file.name, 'utf8');
		const method = file.method === undefined ? 8 : file.method;
		const body = method === 8 ? zlib.deflateRawSync(file.data) : file.data;
		const size = file.claimSize === undefined ? file.data.length : file.claimSize;
		const crc = zlib.crc32 ? zlib.crc32(file.data) : 0;
		const flags = (file.flags || 0) | 0x0800;

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc >>> 0, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(size, 22);
		local.writeUInt16LE(name.length, 26);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(crc >>> 0, 16);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt32LE(size, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);

		locals.push(local, name, body);
		centrals.push(central, name);
		offset += local.length + name.length + body.length;
	}

	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);

	return Buffer.concat([...locals, directory, end]);
}

const common = (ticketId, titleId) => makeTicket({ ticketId, titleId, consoleId: 0 });

test('a ZIP of common tickets is imported, whatever its layout', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();

	const archive = makeZip([
		{ name: 'tickets/', data: Buffer.alloc(0), method: 0 },
		{ name: 'tickets/0005000E10101A00/title.tik', data: common('11', '0005000E10101A00') },
		{ name: 'tickets/0005001010040000/cetk', data: common('12', '0005001010040000'), method: 0 },
		{ name: '0004000000030800.tik', data: common('13', '0004000000030800') },
		{ name: 'more/combined.tik', data: Buffer.concat([common('14', '000500101000400A'), common('15', '0005000C10101A00')]) },
		{ name: 'README.txt', data: Buffer.from('not a ticket') },
		{ name: '__MACOSX/tickets/._title.tik', data: Buffer.from('resource fork') }
	]);

	let response = await admin.post('tickets/import', archive);
	assert.equal(response.status, 200, JSON.stringify(response.data));
	assert.equal(response.data.imported, 5);
	assert.equal(response.data.failed, 0);
	assert.deepEqual(response.data.archive, { files: 4, skipped: 2 });
	assert.deepEqual(response.data.results.map(result => result.file), [
		'tickets/0005000E10101A00/title.tik', 'tickets/0005001010040000/cetk', '0004000000030800.tik', 'more/combined.tik', 'more/combined.tik'
	]);
	assert.deepEqual(response.data.results.map(result => [result.ticket.kind, result.ticket.platform]), [
		['common', 'wup'], ['common', 'wup'], ['common', 'ctr'], ['common', 'wup'], ['common', 'wup']
	]);

	// Stored byte for byte, and served as cetk by the CDN
	const { tickets } = app.app.services;
	assert.ok(tickets.findByTicketId('13')[0].data.equals(common('13', '0004000000030800')));
	const cetk = await app.cdn('wup', '0005000E10101A00', 'cetk');
	assert.equal(cetk.status, 200);
	assert.ok(cetk.body.subarray(0, 848).equals(common('11', '0005000E10101A00')));

	// Re-importing is harmless
	response = await admin.post('tickets/import', archive);
	assert.equal(response.data.imported, 0);
	assert.equal(response.data.duplicates, 5);
});

test('broken and hostile archives are refused cleanly', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const good = { name: 'ok.tik', data: common('21', '0005000E10101A00') };

	// Truncated archive (end of central directory cut off)
	const whole = makeZip([good]);
	assert.equal((await admin.post('tickets/import', whole.subarray(0, whole.length - 30))).status, 400);
	// Truncated in the middle of the entry data
	assert.equal((await admin.post('tickets/import', whole.subarray(0, 60))).status, 400);

	// No ticket entries at all
	assert.equal((await admin.post('tickets/import', makeZip([{ name: 'a.txt', data: Buffer.from('x') }]))).status, 400);

	// One bad entry does not stop the others: encrypted, lying about its size (zip bomb style), garbage
	const response = await admin.post('tickets/import', makeZip([
		good,
		{ name: 'secret.tik', data: common('22', '0005000E10101A00'), flags: 0x0001 },
		{ name: 'bomb.tik', data: Buffer.alloc(1024 * 1024), claimSize: 848 },
		{ name: 'garbage.tik', data: Buffer.from('definitely not a ticket') }
	]));
	assert.equal(response.status, 200, JSON.stringify(response.data));
	assert.equal(response.data.imported, 1);
	const errors = response.data.errors.map(error => `${error.file}: ${error.error}`).join('\n');
	assert.match(errors, /secret\.tik: encrypted/);
	assert.match(errors, /bomb\.tik: /);
	assert.match(errors, /garbage\.tik: /);
});

test('zip reader basics', () => {
	const archive = makeZip([{ name: 'x/y.tik', data: Buffer.from('hello'), method: 0 }, { name: 'z.tik', data: Buffer.from('world!') }]);
	assert.equal(zip.isZip(archive), true);
	assert.equal(zip.isZip(Buffer.from('nope')), false);
	const entries = zip.listEntries(archive);
	assert.deepEqual(entries.map(entry => entry.name), ['x/y.tik', 'z.tik']);
	assert.equal(zip.readEntry(archive, entries[1]).toString(), 'world!');
	assert.throws(() => zip.listEntries(Buffer.from('PK\u0003\u0004 but nothing else')), /Not a ZIP archive/);
});
