const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { startTestApp, makeTicket, makeTmd } = require('./helpers');

test('download queue mirrors encrypted content, resumes, handles absent files, retries and cancels', async t => {
	const env = await startTestApp();
	const admin = await env.admin();
	const id = '0005000010101A00';
	const data = Buffer.alloc(16, 5);
	const ticket = makeTicket({ titleId: id, consoleId: 0 });
	const tmd = makeTmd({ titleId: id, version: 17, contents: [{ id: 1, type: 0x2003, index: 0, size: 16 }] });
	const files = new Map([['tmd', tmd], ['00000001', data], ['00000001.h3', Buffer.alloc(20)], ['cetk', ticket]]);
	const seen = [];
	let hold = false;
	let started;
	const receiving = new Promise(resolve => { started = resolve; });
	const mock = http.createServer((req, res) => {
		const name = req.url.split('/').pop();
		seen.push(name);
		if (hold && name === '00000001') {
			res.writeHead(200, { 'Content-Length': 16 });
			res.write(data.subarray(0, 4));
			started();
		} else if (files.has(name)) res.end(files.get(name));
		else { res.statusCode = 404; res.end(); }
	});
	await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
	const queue = env.app.services.downloader;
	t.after(async () => {
		await queue.stop();
		mock.closeAllConnections();
		await new Promise(resolve => mock.close(resolve));
		await env.close();
	});
	const settings = await admin.put('downloads/settings', { 'downloader.cdnBase.wup': 'http://127.0.0.1:' + mock.address().port, 'downloader.retries': 0 });
	assert.equal(settings.status, 200);
	assert.equal((await env.fetch('/admin/api/downloads')).status, 401);
	assert.equal((await admin.post('downloads', { title_ids: 'garbage' })).status, 400);
	async function enqueue() {
		const { status, data } = await admin.post('downloads', { title_ids: id });
		assert.equal(status, 201, JSON.stringify(data));
		return data.items[0].id;
	}
	const first = await queue.waitForJob(await enqueue(), 5000);
	assert.equal(first.status, 'done', first.error);
	const dir = env.app.titles.findTitleDir('wup', id);
	for (const [file, bytes] of [['title.tmd', tmd], ['tmd.17', tmd], ['cetk', ticket], ['00000001.app', data], ['00000001.h3', files.get('00000001.h3')]]) {
		assert.deepEqual(fs.readFileSync(path.join(dir, file)), bytes);
	}
	assert.deepEqual(env.app.services.tickets.findCommon('wup', id).data, ticket);
	assert.equal(env.app.services.titleDb.get('wup', id).version, 17);
	seen.length = 0;
	files.delete('cetk');
	assert.equal((await queue.waitForJob(await enqueue(), 5000)).status, 'done');
	assert.ok(!seen.includes('00000001'));
	fs.unlinkSync(path.join(dir, '00000001.app'));
	files.delete('00000001');
	const failed = await queue.waitForJob(await enqueue(), 5000);
	assert.equal(failed.status, 'failed');
	assert.match(failed.error, /404/);
	files.set('00000001', data);
	hold = true;
	assert.equal((await admin.post('downloads/' + failed.id + '/retry')).status, 200);
	await receiving;
	await admin.post('downloads/' + failed.id + '/cancel');
	assert.equal((await queue.waitForJob(failed.id, 5000)).status, 'cancelled');
	hold = false;
	await admin.post('downloads/' + failed.id + '/retry');
	assert.equal((await queue.waitForJob(failed.id, 5000)).status, 'done');
});
