const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { startTestApp, makeTicket, makeTmd } = require('./helpers');
const { flushStats } = require('../src/cdn');

// ---- Local helpers -----------------------------------------------------------------

function writeTitle(titlesDir, relativeDir, files) {
	const dir = path.join(titlesDir, ...relativeDir.split('/'));
	fs.mkdirSync(dir, { recursive: true });

	for (const [name, data] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, name), data);
	}

	return dir;
}

/** Temporary upload files left anywhere under a directory. */
function tempFiles(dir) {
	const found = [];

	for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
		if (entry.name.startsWith('.upload-')) {
			found.push(entry.name);
		}
	}

	return found;
}

function setUploadLimit(t, bytes) {
	t.config.webui.maxUploadBytes = bytes;
}

async function waitFor(condition, { timeout = 5000, interval = 10 } = {}) {
	const start = Date.now();

	while (Date.now() - start < timeout) {
		const value = condition();

		if (value) {
			return value;
		}

		await new Promise(resolve => setTimeout(resolve, interval));
	}

	throw new Error('Timed out waiting for condition');
}

/**
 * Start a raw PUT upload with node:http so the test controls when each chunk is sent.
 * Returns { request, response } where response resolves with { status, headers, body }.
 */
function openUpload(t, admin, apiPath, { length } = {}) {
	const url = new URL(`${t.base}${t.config.webui.path}/api/${apiPath}`);
	const headers = {
		Cookie: admin.cookie,
		'X-CSRF-Token': admin.csrfToken,
		'Content-Type': 'application/octet-stream'
	};

	if (length !== undefined) {
		headers['Content-Length'] = length;
	}

	const request = http.request(url, { method: 'PUT', headers, agent: false });
	const response = new Promise((resolve, reject) => {
		request.on('response', res => {
			const chunks = [];
			res.on('data', chunk => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
			res.on('error', reject);
		});
		request.on('error', reject);
	});

	return { request, response };
}

const WUP_TITLE = '0005000010101A00';
const WUP_TMD = () => makeTmd({ titleId: WUP_TITLE, version: 32, contents: [
	{ id: 0, type: 0x2001, size: 100 },
	{ id: 0x1A, type: 0x2003, size: 2048 }
] });

// ---- Title database ----------------------------------------------------------------

test('title database: create, validate, list, update and delete', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();

	// Validation
	assert.equal((await admin.post('titles', {})).status, 400, 'title_id is required');
	assert.equal((await admin.post('titles', { title_id: 'not-a-title' })).status, 400);
	assert.equal((await admin.post('titles', { title_id: WUP_TITLE, platform: 'ctr' })).status, 400, 'platform must match the title ID');
	assert.equal((await admin.post('titles', { title_id: WUP_TITLE, platform: 'nds' })).status, 400);
	assert.equal((await admin.post('titles', { title_id: '0001000100000002' })).status, 400, 'unknown prefix needs a platform');
	assert.equal((await admin.post('titles', { title_id: WUP_TITLE, icon_url: 'javascript:alert(1)' })).status, 400);
	assert.equal((await admin.post('titles', { title_id: WUP_TITLE, version: 70000 })).status, 400);
	assert.equal((await admin.post('titles', { title_id: WUP_TITLE, name: 'x'.repeat(600) })).status, 400);

	// Create: platform and category are automatic, the title ID is normalised
	const created = await admin.post('titles', { title_id: '0x0005000e10101a00', name: 'Mario Kart 8 Update', publisher: 'Nintendo', product_code: 'WUP-P-AMKE' });
	assert.equal(created.status, 201);
	assert.equal(created.data.title_id, '0005000E10101A00');
	assert.equal(created.data.platform, 'wup');
	assert.equal(created.data.category, 'patch');
	assert.equal(created.data.enabled, true);
	assert.equal(created.data.on_disk, false);

	const system = await admin.post('titles', { title_id: '0001000100000002', platform: 'wup' });
	assert.equal(system.status, 201);
	assert.equal(system.data.category, 'system');

	const ctr = await admin.post('titles', { title_id: '0004000000030800', name: 'Mario Kart 7', region: 'USA' });
	assert.equal(ctr.data.platform, 'ctr');
	assert.equal(ctr.data.category, 'title');

	assert.equal((await admin.post('titles', { title_id: '0005000E10101A00' })).status, 409, 'duplicates are refused');

	// List and filters
	const all = await admin.get('titles');
	assert.equal(all.status, 200);
	assert.equal(all.data.total, 3);
	assert.deepEqual(Object.keys(all.data), ['items', 'total']);
	const item = all.data.items.find(entry => entry.id === created.data.id);
	assert.equal(item.on_disk, false);
	assert.equal(item.tickets, 0);
	assert.equal(item.purchases, 0);
	assert.equal(item.downloads, 0);

	assert.equal((await admin.get('titles', { query: { platform: 'ctr' } })).data.total, 1);
	assert.equal((await admin.get('titles', { query: { category: 'patch' } })).data.total, 1);
	assert.equal((await admin.get('titles', { query: { q: '10101a' } })).data.items[0].title_id, '0005000E10101A00');
	assert.equal((await admin.get('titles', { query: { q: 'mario kart' } })).data.total, 2);
	assert.equal((await admin.get('titles', { query: { q: 'AMKE' } })).data.total, 1, 'product code is searched');
	assert.equal((await admin.get('titles', { query: { q: 'ninten' } })).data.total, 1, 'publisher is searched');
	assert.equal((await admin.get('titles', { query: { q: '%' } })).data.total, 0, 'LIKE wildcards are literal');
	assert.equal((await admin.get('titles', { query: { platform: 'nds' } })).status, 400);
	assert.equal((await admin.get('titles', { query: { category: 'games' } })).status, 400);
	assert.equal((await admin.get('titles', { query: { sort: 'name; DROP TABLE titles' } })).status, 400);
	assert.equal((await admin.get('titles', { query: { enabled: 'maybe' } })).status, 400);

	const page = await admin.get('titles', { query: { limit: 1, offset: 1, sort: 'title_id', order: 'desc' } });
	assert.equal(page.data.total, 3);
	assert.equal(page.data.items.length, 1);
	assert.equal(page.data.items[0].title_id, '0004000000030800');

	// Update
	const updated = await admin.put(`titles/${created.data.id}`, { name: 'MK8 Update', enabled: false, version: 64, notes: '' });
	assert.equal(updated.status, 200);
	assert.equal(updated.data.name, 'MK8 Update');
	assert.equal(updated.data.enabled, false);
	assert.equal(updated.data.version, 64);
	assert.equal(updated.data.notes, null);
	assert.equal(updated.data.publisher, 'Nintendo', 'fields that were not sent are kept');
	assert.equal((await admin.get('titles', { query: { enabled: 0 } })).data.items[0].id, created.data.id);
	assert.equal((await admin.put(`titles/${created.data.id}`, { title_id: 'zz' })).status, 400);
	assert.equal((await admin.put(`titles/${created.data.id}`, { title_id: '0004000000030800' })).status, 409);
	assert.equal((await admin.put('titles/999999', { name: 'x' })).status, 404);

	// Changing the title ID recomputes platform and category
	const moved = await admin.put(`titles/${system.data.id}`, { title_id: '0005000C10101A00' });
	assert.equal(moved.status, 200);
	assert.equal(moved.data.category, 'aoc');

	// Detail
	const detail = await admin.get(`titles/${created.data.id}`);
	assert.equal(detail.status, 200);
	assert.equal(detail.data.expected_directory, 'wup/patch/0005000E10101A00');
	assert.equal(detail.data.verify.exists, false);
	assert.deepEqual(detail.data.contents, []);
	assert.equal((await admin.get('titles/999999')).status, 404);
	assert.equal((await admin.get('titles/abc')).status, 400);

	// Delete keeps the files unless asked
	const ctrDir = writeTitle(app.titlesDir, 'ctr/title/0004000000030800', { 'title.tmd': makeTmd({ titleId: '0004000000030800' }) });
	assert.equal((await admin.del(`titles/${ctr.data.id}`)).data.filesDeleted, false);
	assert.ok(fs.existsSync(path.join(ctrDir, 'title.tmd')));
	assert.equal((await admin.get(`titles/${ctr.data.id}`)).status, 404);

	const again = await admin.post('titles', { title_id: '0004000000030800' });
	assert.equal(again.data.on_disk, true);
	assert.equal(again.data.version, 0, 'version is read from title.tmd when not given');
	const removed = await admin.del(`titles/${again.data.id}`, { query: { deleteFiles: 1 } });
	assert.equal(removed.status, 200);
	assert.equal(removed.data.filesDeleted, true);
	assert.equal(removed.data.directory, 'ctr/title/0004000000030800');
	assert.equal(fs.existsSync(ctrDir), false);
	assert.ok(fs.existsSync(path.join(app.titlesDir, 'ctr', 'title')), 'the category folder stays');
	assert.equal((await admin.del('titles/999999')).status, 404);
});

test('title database: scan the titles folder', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();

	writeTitle(app.titlesDir, `wup/title/${WUP_TITLE}`, { 'title.tmd': WUP_TMD(), '00000000.app': Buffer.alloc(100) });
	writeTitle(app.titlesDir, 'ctr/patch/0004000E00030800', { 'title.tmd': makeTmd({ titleId: '0004000E00030800', version: 1040, contents: [{ id: 0, type: 1, size: 4096 }] }) });
	writeTitle(app.titlesDir, 'wup/aoc/0005000c10101a00', { 'notes.txt': 'no tmd yet' });
	// An update filed under "title": the CDN never looks there
	writeTitle(app.titlesDir, 'wup/title/0005000E10101B00', { 'title.tmd': makeTmd({ titleId: '0005000E10101B00' }) });

	const scan = await admin.post('titles/scan');
	assert.equal(scan.status, 200);
	assert.equal(scan.data.created, 3);
	assert.equal(scan.data.updated, 0);
	assert.deepEqual(scan.data.misplaced, [{ directory: 'wup/title/0005000E10101B00', expected: 'wup/patch/0005000E10101B00' }]);

	const { services } = app.app;
	const wup = services.titleDb.get('wup', WUP_TITLE);
	assert.equal(wup.category, 'title');
	assert.equal(wup.version, 32);
	assert.equal(wup.size, 2148, 'size is the sum of the TMD content sizes');
	assert.equal(services.titleDb.get('ctr', '0004000E00030800').version, 1040);
	const aoc = services.titleDb.get('wup', '0005000C10101A00');
	assert.equal(aoc.category, 'aoc');
	assert.equal(aoc.version, null);

	// Rescans keep admin metadata and only count real changes
	await admin.put(`titles/${wup.id}`, { name: 'Mario Kart 8' });
	let again = await admin.post('titles/scan');
	assert.deepEqual([again.data.created, again.data.updated, again.data.unchanged], [0, 0, 3]);

	fs.writeFileSync(path.join(app.titlesDir, 'wup', 'title', WUP_TITLE, 'title.tmd'), makeTmd({ titleId: WUP_TITLE, version: 48, contents: [{ id: 0, size: 10 }] }));
	again = await admin.post('titles/scan');
	assert.deepEqual([again.data.created, again.data.updated, again.data.unchanged], [0, 1, 2]);
	const refreshed = services.titleDb.get(wup.id);
	assert.equal(refreshed.version, 48);
	assert.equal(refreshed.name, 'Mario Kart 8');

	// Restore the two-content TMD for the verification checks below
	fs.writeFileSync(path.join(app.titlesDir, 'wup', 'title', WUP_TITLE, 'title.tmd'), WUP_TMD());
	const upsert = services.titleDb.upsertFromDisk('wup', WUP_TITLE.toLowerCase());
	assert.equal(upsert.created, false);
	assert.equal(upsert.updated, true);
	assert.equal(upsert.title.version, 32);

	// Download counters from the CDN show up in the list and the detail view
	assert.equal((await app.cdn('wup', WUP_TITLE, 'tmd')).status, 200);
	assert.equal((await app.cdn('wup', WUP_TITLE, '00000000')).status, 200);
	assert.equal((await app.cdn('wup', WUP_TITLE, '00000000')).status, 200);
	flushStats(app.app);

	const list = await admin.get('titles', { query: { platform: 'wup', category: 'title' } });
	assert.equal(list.data.total, 1);
	assert.equal(list.data.items[0].on_disk, true);
	assert.equal(list.data.items[0].downloads, 3);

	const detail = await admin.get(`titles/${wup.id}`);
	assert.equal(detail.data.directory, `wup/title/${WUP_TITLE}`);
	assert.equal(detail.data.verify.exists, true);
	assert.equal(detail.data.verify.tmd.titleVersion, 32);
	assert.equal(detail.data.contents.length, 2);
	assert.equal(detail.data.contents[1].file, '0000001a');
	const statuses = Object.fromEntries(detail.data.verify.files.map(file => [file.name, file.status]));
	assert.deepEqual(statuses, { '00000000.app': 'ok', '0000001a.app': 'missing', '0000001a.h3': 'missing' });
	assert.deepEqual(detail.data.stats.map(row => [row.file, row.downloads]), [['00000000', 2], ['tmd', 1]]);
	assert.equal(detail.data.downloads, 3);
});

// ---- Raw CDN uploads and downloads ------------------------------------------------

test('raw CDN: streamed upload and download round trip', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const target = `wup/title/${WUP_TITLE}/00000001.app`;
	const big = crypto.randomBytes(9 * 1024 * 1024 + 123);

	// Multi-MB upload into a folder that does not exist yet
	const uploaded = await admin.put('cdn/file', big, { query: { path: target } });
	assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
	assert.deepEqual(uploaded.data, { path: target, size: big.length, replaced: false });
	assert.ok(fs.readFileSync(path.join(app.titlesDir, target)).equals(big));
	assert.deepEqual(tempFiles(app.titlesDir), []);

	const downloaded = await admin.get('cdn/download', { query: { path: target }, raw: true });
	assert.equal(downloaded.status, 200);
	assert.match(downloaded.headers.get('content-disposition'), /^attachment; filename="00000001\.app"/);
	assert.equal(downloaded.headers.get('content-type'), 'application/octet-stream');
	assert.ok(downloaded.body.equals(big));

	// The console-facing CDN serves the uploaded file too
	assert.ok((await app.cdn('wup', WUP_TITLE, '00000001')).body.equals(big));

	// Existing files need overwrite=1
	const small = Buffer.from('replacement');
	const refused = await admin.put('cdn/file', small, { query: { path: target } });
	assert.equal(refused.status, 409);
	assert.equal(fs.statSync(path.join(app.titlesDir, target)).size, big.length, 'the original file is untouched');
	const replaced = await admin.put('cdn/file', small, { query: { path: target, overwrite: 1 } });
	assert.equal(replaced.status, 200);
	assert.equal(replaced.data.replaced, true);
	assert.equal(fs.readFileSync(path.join(app.titlesDir, target), 'utf8'), 'replacement');

	// Empty files, nested folders, and errors
	assert.equal((await admin.put('cdn/file', Buffer.alloc(0), { query: { path: 'misc/deep/er/empty.bin' } })).data.size, 0);
	assert.equal((await admin.put('cdn/file', Buffer.from('x'), { query: { path: 'wup/title' } })).status, 409, 'cannot replace a folder');
	assert.equal((await admin.put('cdn/file', Buffer.from('x'), { query: { path: 'misc/.hidden' } })).status, 400);
	assert.equal((await admin.put('cdn/file', Buffer.from('x'), { query: { path: 'misc/a<b>.bin' } })).status, 400);
	assert.equal((await admin.put('cdn/file', Buffer.from('x'))).status, 400, 'path is required');
	assert.equal((await admin.put('cdn/file', { json: true }, { query: { path: 'misc/x.json' } })).status, 415);
	assert.equal((await admin.get('cdn/download', { query: { path: 'wup/title' } })).status, 400);
	assert.equal((await admin.get('cdn/download', { query: { path: 'wup/title/nothing.app' } })).status, 404);
	assert.deepEqual(tempFiles(app.titlesDir), []);
});

test('raw CDN: uploads are streamed to disk, limited and cleaned up on abort', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const dir = path.join(app.titlesDir, 'misc');
	fs.mkdirSync(dir);

	// Streaming: the first megabyte reaches the disk before the client has sent the rest
	const first = crypto.randomBytes(1024 * 1024);
	const rest = crypto.randomBytes(3 * 1024 * 1024);
	const streamed = openUpload(app, admin, 'cdn/file?path=misc/streamed.bin', { length: first.length + rest.length });
	streamed.request.write(first);
	const partial = await waitFor(() => {
		const name = fs.readdirSync(dir).find(entry => entry.startsWith('.upload-'));

		return name && fs.statSync(path.join(dir, name)).size >= first.length ? name : null;
	});
	assert.equal(fs.existsSync(path.join(dir, 'streamed.bin')), false, 'the target appears only when complete');

	// The listing flags the in-progress upload
	const listing = await admin.get('cdn/list', { query: { path: 'misc' } });
	assert.equal(listing.data.entries.find(entry => entry.name === partial).temporary, true);

	streamed.request.end(rest);
	const done = await streamed.response;
	assert.equal(done.status, 200, done.body);
	assert.ok(fs.readFileSync(path.join(dir, 'streamed.bin')).equals(Buffer.concat([first, rest])));
	assert.deepEqual(tempFiles(app.titlesDir), []);

	// A client that disconnects mid-upload leaves nothing behind
	const aborted = openUpload(app, admin, 'cdn/file?path=misc/aborted.bin', { length: 8 * 1024 * 1024 });
	aborted.response.catch(() => {});
	aborted.request.write(crypto.randomBytes(512 * 1024));
	await waitFor(() => tempFiles(dir).length === 1);
	aborted.request.destroy();
	await waitFor(() => tempFiles(dir).length === 0);
	assert.equal(fs.existsSync(path.join(dir, 'aborted.bin')), false);

	// webui.maxUploadBytes (read on every request): refused from the Content-Length header...
	setUploadLimit(app, 1000);
	t.after(() => setUploadLimit(app, 0));

	const tooBig = await admin.put('cdn/file', Buffer.alloc(5000), { query: { path: 'misc/big.bin' } });
	assert.equal(tooBig.status, 413);
	assert.equal(fs.existsSync(path.join(dir, 'big.bin')), false);
	assert.equal((await admin.put('cdn/file', Buffer.alloc(1000), { query: { path: 'misc/fits.bin' } })).status, 200);
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/00000000.app`, Buffer.alloc(1001))).status, 413);

	// ...and while streaming a body of unknown length (chunked)
	const chunked = openUpload(app, admin, 'cdn/file?path=misc/chunked.bin');
	chunked.request.write(Buffer.alloc(600));
	chunked.request.write(Buffer.alloc(600));
	const limited = await chunked.response;
	assert.equal(limited.status, 413);
	assert.match(JSON.parse(limited.body).error, /upload limit/);
	chunked.request.destroy();
	await waitFor(() => tempFiles(dir).length === 0);
	assert.equal(fs.existsSync(path.join(dir, 'chunked.bin')), false);

	// The server still works afterwards
	assert.equal((await admin.get('cdn/list', { query: { path: 'misc' } })).status, 200);
});

test('raw CDN: path traversal is refused', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const outside = path.join(os.tmpdir(), `soap-outside-${crypto.randomBytes(4).toString('hex')}`);
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
	t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

	const relativeToOutside = path.relative(app.titlesDir, path.join(outside, 'secret.txt')).split(path.sep).join('/');

	for (const attempt of ['..', '../', '../../etc/passwd', 'wup/../../x', '..\\..\\x', relativeToOutside, 'wup/title/\0']) {
		assert.equal((await admin.get('cdn/list', { query: { path: attempt } })).status, 400, `list ${JSON.stringify(attempt)}`);
		assert.equal((await admin.get('cdn/download', { query: { path: attempt } })).status, 400, `download ${JSON.stringify(attempt)}`);
		assert.equal((await admin.put('cdn/file', Buffer.from('pwned'), { query: { path: attempt === '..' ? '../pwned' : attempt } })).status, 400, `upload ${JSON.stringify(attempt)}`);
		assert.equal((await admin.del('cdn/file', { query: { path: attempt } })).status, 400, `delete ${JSON.stringify(attempt)}`);
		assert.equal((await admin.post('cdn/mkdir', { path: attempt })).status, 400, `mkdir ${JSON.stringify(attempt)}`);
		assert.equal((await admin.post('cdn/rename', { from: 'wup/title', to: attempt })).status, 400, `rename ${JSON.stringify(attempt)}`);
	}

	assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
	assert.equal(fs.existsSync(path.join(app.titlesDir, '..', 'pwned')), false);

	// URL-encoded and double-encoded forms
	const raw = async query => (await app.fetch(`${app.config.webui.path}/api/cdn/download?${query}`, { headers: { Cookie: admin.cookie } })).status;
	assert.equal(await raw('path=%2e%2e%2f%2e%2e%2fetc%2fpasswd'), 400);
	assert.equal(await raw('path=..%2F..%2Fetc%2Fpasswd'), 400);
	assert.equal(await raw('path=%252e%252e%252fetc'), 404, 'double-encoded dots are a literal (missing) name inside the root');
	assert.equal(await raw('path=../x&path=y'), 400, 'repeated parameters are refused');
	const encodedName = await admin.put(`cdn/title/wup/${WUP_TITLE}/..%2F..%2Fevil.app`, Buffer.from('x'));
	assert.equal(encodedName.status, 400);

	// Absolute paths are taken relative to the titles root, never as host paths
	const absolute = path.join(outside, 'absolute.bin');
	const absoluteUpload = await admin.put('cdn/file', Buffer.from('x'), { query: { path: absolute } });
	assert.ok([200, 400].includes(absoluteUpload.status));
	assert.equal(fs.existsSync(absolute), false);
	assert.equal((await admin.get('cdn/download', { query: { path: path.join(outside, 'secret.txt') } })).status, 404);

	// Symlinks that lead outside are refused
	let linked = false;

	try {
		fs.symlinkSync(outside, path.join(app.titlesDir, 'escape'), 'dir');
		linked = true;
	} catch {}

	if (linked) {
		assert.equal((await admin.get('cdn/list', { query: { path: 'escape' } })).status, 400);
		assert.equal((await admin.get('cdn/download', { query: { path: 'escape/secret.txt' } })).status, 400);
		assert.equal((await admin.put('cdn/file', Buffer.from('x'), { query: { path: 'escape/new.bin' } })).status, 400);
		assert.equal(fs.existsSync(path.join(outside, 'new.bin')), false);
		// The API refuses to touch it at all (recursive delete must never reach the outside folder)
		assert.equal((await admin.del('cdn/file', { query: { path: 'escape', recursive: 1 } })).status, 400);
		assert.ok(fs.existsSync(path.join(outside, 'secret.txt')));

		// A link that stays inside the root can be deleted: only the link goes, never its target
		const target = writeTitle(app.titlesDir, `wup/title/${WUP_TITLE}`, { 'title.tmd': WUP_TMD() });
		fs.symlinkSync(target, path.join(app.titlesDir, 'alias'), 'dir');
		const listing = await admin.get('cdn/list');
		assert.equal(listing.data.entries.find(entry => entry.name === 'alias').link, true);
		assert.equal((await admin.del('cdn/file', { query: { path: 'alias', recursive: 1 } })).data.type, 'link');
		assert.equal(fs.existsSync(path.join(app.titlesDir, 'alias')), false);
		assert.ok(fs.existsSync(path.join(target, 'title.tmd')));
	}

	// The root and the platform/category skeleton cannot be deleted or renamed
	for (const skeleton of ['/', 'wup', 'ctr', 'wup/title', 'ctr/system', 'wup/title/']) {
		assert.equal((await admin.del('cdn/file', { query: { path: skeleton, recursive: 1 } })).status, 400, `delete ${skeleton}`);
		assert.equal((await admin.post('cdn/rename', { from: skeleton, to: 'renamed' })).status, 400, `rename ${skeleton}`);
	}

	assert.ok(fs.existsSync(path.join(app.titlesDir, 'wup', 'title')));
	assert.deepEqual(tempFiles(app.titlesDir), []);
});

test('raw CDN: title folder uploads import tickets and refresh the title database', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const { services } = app.app;

	// Personal ticket for the test Wii U console -> ticket library + purchase record
	const ticket = makeTicket({ ticketId: '1633213454495676', titleId: WUP_TITLE, consoleId: 0x12345678, appendCerts: true });
	const tik = await admin.put(`cdn/title/wup/${WUP_TITLE.toLowerCase()}/title.tik`, ticket);
	assert.equal(tik.status, 200, JSON.stringify(tik.data));
	assert.equal(tik.data.path, `wup/title/${WUP_TITLE}/title.tik`);
	assert.equal(tik.data.size, ticket.length);
	assert.equal(tik.data.ticket.imported, true);
	assert.equal(tik.data.ticket.created, true);
	assert.equal(tik.data.ticket.kind, 'personal');
	assert.equal(tik.data.ticket.ticket_id, '1633213454495676');
	assert.equal(tik.data.ticket.purchase.created, true);
	assert.ok(fs.readFileSync(path.join(app.titlesDir, 'wup', 'title', WUP_TITLE, 'title.tik')).equals(ticket), 'the file is stored exactly as uploaded');

	assert.equal(services.tickets.findByTicketId('1633213454495676').length, 1);
	const purchase = services.purchases.findByTicketId('1633213454495676');
	assert.equal(purchase.title_id, WUP_TITLE);
	assert.equal(purchase.ticket_ref, tik.data.ticket.id);

	// Uploading the same ticket again creates nothing new
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/title.tik`, ticket)).status, 409);
	const again = await admin.put(`cdn/title/wup/${WUP_TITLE}/title.tik`, ticket, { query: { overwrite: 1 } });
	assert.equal(again.data.replaced, true);
	assert.equal(again.data.ticket.created, false);
	assert.equal(again.data.ticket.purchase.created, false);

	// title.tmd creates/refreshes the title database row
	const tmd = await admin.put(`cdn/title/wup/${WUP_TITLE}/TITLE.TMD`, WUP_TMD());
	assert.equal(tmd.status, 200);
	assert.equal(tmd.data.file, 'title.tmd');
	assert.equal(tmd.data.title.created, true);
	assert.equal(tmd.data.title.version, 32);
	assert.equal(services.titleDb.get('wup', WUP_TITLE).size, 2148);

	// Content names are normalised; a bare content ID is stored as <id>.app
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/0000001A.APP`, Buffer.alloc(2048))).data.file, '0000001a.app');
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/00000000`, Buffer.alloc(100))).data.file, '00000000.app');
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/0000001a.h3`, Buffer.alloc(20))).data.file, '0000001a.h3');
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/tmd.032`, WUP_TMD())).data.file, 'tmd.32');

	const verify = await admin.get('cdn/verify', { query: { platform: 'wup', titleId: WUP_TITLE } });
	assert.equal(verify.status, 200);
	assert.ok(verify.data.files.every(file => file.status === 'ok'), JSON.stringify(verify.data.files));
	assert.equal(verify.data.hasTicket, true);

	// A common ticket uploaded as cetk goes into the library without a purchase record
	const cetk = await admin.put(`cdn/title/wup/${WUP_TITLE}/CETK`, makeTicket({ ticketId: '1633213454495677', titleId: WUP_TITLE, consoleId: 0, appendCerts: true }));
	assert.equal(cetk.data.file, 'cetk');
	assert.equal(cetk.data.ticket.kind, 'common');
	assert.equal(cetk.data.ticket.purchase, null);

	// A broken ticket file is stored, and the failed import is reported
	const broken = await admin.put('cdn/title/ctr/0004000000030800/title.tik', Buffer.from('not a ticket'));
	assert.equal(broken.status, 200);
	assert.equal(broken.data.ticket.imported, false);
	assert.ok(broken.data.ticket.error);

	// Updates go to the patch folder
	const patch = await admin.put('cdn/title/wup/0005000E10101A00/title.tmd', makeTmd({ titleId: '0005000E10101A00', version: 16 }));
	assert.equal(patch.data.path, 'wup/patch/0005000E10101A00/title.tmd');

	// The generic file endpoint imports tickets dropped into a title folder as well
	const generic = await admin.put('cdn/file', makeTicket({ ticketId: '1633213454495678', titleId: '0005000E10101A00', consoleId: 0x12345678 }), {
		query: { path: 'wup/patch/0005000E10101A00/title.tik' }
	});
	assert.equal(generic.data.ticket.imported, true);
	assert.ok(services.purchases.findByTicketId('1633213454495678'));

	// Validation
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/evil.sh`, Buffer.from('x'))).status, 400);
	assert.equal((await admin.put(`cdn/title/wup/${WUP_TITLE}/title.tmd.bak`, Buffer.from('x'))).status, 400);
	assert.equal((await admin.put(`cdn/title/ctr/${WUP_TITLE}/title.tmd`, Buffer.from('x'))).status, 400, 'platform must match');
	assert.equal((await admin.put('cdn/title/nds/0004000000030800/title.tmd', Buffer.from('x'))).status, 400);
	assert.equal((await admin.put('cdn/title/wup/12345/title.tmd', Buffer.from('x'))).status, 400);

	// A refused first upload does not leave an empty title folder behind
	const refused = await admin.put('cdn/title/wup/00050000AAAAAAAA/title.tik', { not: 'a file' });
	assert.equal(refused.status, 415);
	assert.equal(fs.existsSync(path.join(app.titlesDir, 'wup', 'title', '00050000AAAAAAAA')), false);
});

// ---- Raw CDN browsing and file management -------------------------------------------

test('raw CDN: list, mkdir, rename, delete and verify', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();

	writeTitle(app.titlesDir, `wup/title/${WUP_TITLE}`, { 'title.tmd': WUP_TMD(), '00000000.app': Buffer.alloc(99), 'readme.txt': 'x' });
	writeTitle(app.titlesDir, 'wup/title/0005000E10101B00', { 'title.tmd': makeTmd({ titleId: '0005000E10101B00' }) });
	await admin.post('titles', { title_id: WUP_TITLE, name: 'Mario Kart 8' });

	// Root: platform folders, protected
	const root = await admin.get('cdn/list');
	assert.equal(root.status, 200);
	assert.equal(root.data.path, '');
	assert.equal(root.data.parent, null);
	assert.deepEqual(root.data.entries.map(entry => [entry.name, entry.type, entry.protected]), [['ctr', 'dir', true], ['wup', 'dir', true]]);

	// Category folder: title folders carry the title database name
	const category = await admin.get('cdn/list', { query: { path: '/wup/title/' } });
	assert.equal(category.data.path, 'wup/title');
	assert.equal(category.data.parent, 'wup');
	const entry = category.data.entries.find(item => item.name === WUP_TITLE);
	assert.equal(entry.title.name, 'Mario Kart 8');
	assert.equal(entry.protected, undefined);

	// Title folder: files sorted, verification included
	const folder = await admin.get('cdn/list', { query: { path: `wup/title/${WUP_TITLE}` } });
	assert.deepEqual(folder.data.entries.map(item => item.name), ['00000000.app', 'readme.txt', 'title.tmd']);
	const file = folder.data.entries[0];
	assert.equal(file.type, 'file');
	assert.equal(file.size, 99);
	assert.equal(typeof file.modified, 'number');
	assert.equal(folder.data.title.titleId, WUP_TITLE);
	assert.equal(folder.data.title.served, true);
	assert.equal(folder.data.title.record.name, 'Mario Kart 8');
	assert.equal(folder.data.title.tmd.titleVersion, 32);
	assert.deepEqual(folder.data.title.files.map(item => item.status), ['size-mismatch', 'missing', 'missing']);
	assert.deepEqual(folder.data.title.extra, ['readme.txt']);

	const misplaced = await admin.get('cdn/list', { query: { path: 'wup/title/0005000E10101B00' } });
	assert.equal(misplaced.data.title.misplaced, true);
	assert.equal(misplaced.data.title.expectedDirectory, 'wup/patch/0005000E10101B00');

	assert.equal((await admin.get('cdn/list', { query: { path: 'nope' } })).status, 404);
	assert.equal((await admin.get('cdn/list', { query: { path: `wup/title/${WUP_TITLE}/title.tmd` } })).status, 400);

	// Fix the misplaced update with a rename (parent folders are created)
	const moved = await admin.post('cdn/rename', { from: 'wup/title/0005000E10101B00', to: 'wup/patch/0005000E10101B00' });
	assert.equal(moved.status, 200);
	assert.equal((await app.cdn('wup', '0005000E10101B00', 'tmd')).status, 200);

	// mkdir
	assert.equal((await admin.post('cdn/mkdir', { path: 'wup/title/new/sub' })).status, 201);
	assert.ok(fs.statSync(path.join(app.titlesDir, 'wup', 'title', 'new', 'sub')).isDirectory());
	assert.equal((await admin.post('cdn/mkdir', { path: 'wup/title/new/sub' })).status, 409);
	assert.equal((await admin.post('cdn/mkdir', { path: 'wup/title/a|b' })).status, 400);
	assert.equal((await admin.post('cdn/mkdir', { path: 'wup/.git' })).status, 400);
	assert.equal((await admin.post('cdn/mkdir', {})).status, 400);

	// rename
	const base = `wup/title/${WUP_TITLE}`;
	assert.equal((await admin.post('cdn/rename', { from: `${base}/readme.txt`, to: `${base}/notes.txt` })).status, 200);
	assert.ok(fs.existsSync(path.join(app.titlesDir, base, 'notes.txt')));
	assert.equal((await admin.post('cdn/rename', { from: `${base}/notes.txt`, to: `${base}/title.tmd` })).status, 409);
	assert.equal((await admin.post('cdn/rename', { from: `${base}/missing`, to: `${base}/x` })).status, 404);
	assert.equal((await admin.post('cdn/rename', { from: 'wup/title/new', to: 'wup/title/new/sub/inside' })).status, 400);
	assert.equal((await admin.post('cdn/rename', { from: `${base}/notes.txt`, to: `${base}/bad:name` })).status, 400);

	// delete
	assert.equal((await admin.del('cdn/file', { query: { path: 'wup/title/new' } })).status, 409, 'not empty');
	const deleted = await admin.del('cdn/file', { query: { path: 'wup/title/new', recursive: 1 } });
	assert.deepEqual(deleted.data, { deleted: 'wup/title/new', type: 'dir' });
	assert.equal(fs.existsSync(path.join(app.titlesDir, 'wup', 'title', 'new')), false);
	assert.equal((await admin.del('cdn/file', { query: { path: `${base}/notes.txt` } })).data.type, 'file');
	assert.equal((await admin.del('cdn/file', { query: { path: `${base}/notes.txt` } })).status, 404);
	assert.equal((await admin.del('cdn/file')).status, 400);

	// verify
	const verify = await admin.get('cdn/verify', { query: { platform: 'wup', titleId: WUP_TITLE.toLowerCase() } });
	assert.equal(verify.data.exists, true);
	assert.equal(verify.data.directory, base);
	assert.equal((await admin.get('cdn/verify', { query: { platform: 'wup', titleId: '0005000010FFFF00' } })).data.exists, false);
	assert.equal((await admin.get('cdn/verify', { query: { platform: 'wup', titleId: 'xyz' } })).status, 400);
	assert.equal((await admin.get('cdn/verify', { query: { platform: 'psp', titleId: WUP_TITLE } })).status, 400);
});

// ---- Authentication ----------------------------------------------------------------

test('titles and CDN APIs require a login and the CSRF token', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const prefix = `${app.config.webui.path}/api`;

	const anonymous = [
		['GET', 'titles'],
		['GET', 'titles/1'],
		['POST', 'titles/scan'],
		['GET', 'cdn/list'],
		['GET', 'cdn/download?path=wup'],
		['GET', 'cdn/verify?platform=wup&titleId=0005000010101A00'],
		['PUT', 'cdn/file?path=misc/a.bin'],
		['PUT', `cdn/title/wup/${WUP_TITLE}/title.tik`],
		['DELETE', 'cdn/file?path=wup/title'],
		['POST', 'cdn/mkdir']
	];

	for (const [method, apiPath] of anonymous) {
		const response = await app.fetch(`${prefix}/${apiPath}`, {
			method,
			headers: { 'Content-Type': 'application/octet-stream' },
			body: method === 'GET' ? undefined : Buffer.from('x')
		});
		assert.equal(response.status, 401, `${method} ${apiPath} without a session`);
	}

	const writes = [
		['POST', 'titles', JSON.stringify({ title_id: WUP_TITLE }), 'application/json'],
		['POST', 'titles/scan', '{}', 'application/json'],
		['PUT', 'cdn/file?path=misc/a.bin', 'x', 'application/octet-stream'],
		['PUT', `cdn/title/wup/${WUP_TITLE}/title.tik`, 'x', 'application/octet-stream'],
		['DELETE', 'cdn/file?path=misc', undefined, undefined],
		['POST', 'cdn/mkdir', JSON.stringify({ path: 'misc' }), 'application/json'],
		['POST', 'cdn/rename', JSON.stringify({ from: 'wup', to: 'x' }), 'application/json']
	];

	for (const [method, apiPath, body, type] of writes) {
		const headers = { Cookie: admin.cookie };

		if (type) {
			headers['Content-Type'] = type;
		}

		const response = await app.fetch(`${prefix}/${apiPath}`, { method, headers, body });
		assert.equal(response.status, 403, `${method} ${apiPath} without the CSRF token`);
	}

	assert.equal(fs.existsSync(path.join(app.titlesDir, 'misc')), false, 'nothing was written');
	assert.equal(app.app.db.get('SELECT COUNT(*) AS c FROM titles').c, 0);

	// Reads only need the session
	assert.equal((await app.fetch(`${prefix}/cdn/list`, { headers: { Cookie: admin.cookie } })).status, 200);
	assert.equal((await app.fetch(`${prefix}/titles`, { headers: { Cookie: admin.cookie } })).status, 200);
});

test('title folders symlinked to another disk are served, listed and scanned', async t => {
	const app = await startTestApp();
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'soap-outside-'));
	t.after(async () => {
		await app.close();
		fs.rmSync(outside, { recursive: true, force: true });
	});

	const real = path.join(outside, 'patch-on-other-disk');
	fs.mkdirSync(real);
	fs.writeFileSync(path.join(real, 'title.tmd'), makeTmd({ titleId: '0005000E10101A00', version: 32, contents: [{ id: 0, size: 7 }] }));
	fs.writeFileSync(path.join(real, '00000000.app'), 'content');
	fs.writeFileSync(path.join(real, 'title.tik'), makeTicket({ ticketId: '4242', titleId: '0005000E10101A00', consoleId: 0x11111111 }));
	fs.symlinkSync(real, path.join(app.titlesDir, 'wup', 'patch', '0005000E10101A00'));

	// A dangling title folder link is simply "not found"
	fs.symlinkSync(path.join(outside, 'gone'), path.join(app.titlesDir, 'wup', 'title', '0005000010101A00'));

	let response = await app.cdn('wup', '0005000E10101A00', 'tmd');
	assert.equal(response.status, 200);
	response = await app.cdn('wup', '0005000E10101A00', '00000000');
	assert.equal(response.body.toString(), 'content');
	assert.equal((await app.cdn('wup', '0005000E10101A00', '00000001')).status, 404);
	assert.equal((await app.cdn('wup', '0005000010101A00', 'tmd')).status, 404);

	const listed = app.app.titles.listTitleDirs().map(entry => entry.titleId);
	assert.ok(listed.includes('0005000E10101A00'));

	const scan = app.app.services.tickets.scanTitleDirectory();
	assert.equal(scan.failed.length, 0, JSON.stringify(scan.failed));
	assert.ok(app.app.services.tickets.findByTicketId('4242').length === 1);

	// The admin file manager still refuses client paths that lead outside the titles folder
	const admin = await app.admin();
	assert.equal((await admin.get('cdn/list', { query: { path: 'wup/patch/0005000E10101A00' } })).status, 400);
});
