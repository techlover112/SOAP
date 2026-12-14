const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const upstream = require('../src/lib/upstream');
const { startTestApp } = require('./helpers');

function serve(handler) {
	return new Promise(resolve => {
		const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
	});
}

test('upstream helper fetches, follows redirects, enforces limits', async t => {
	const server = await serve((request, response) => {
		if (request.url === '/file') {
			response.end(Buffer.alloc(1000, 7));
		} else if (request.url === '/redirect') {
			response.writeHead(302, { Location: '/file' }).end();
		} else if (request.url === '/short') {
			// Claims 100 bytes, sends 10 and closes
			response.writeHead(200, { 'Content-Length': 100 });
			response.write(Buffer.alloc(10));
			response.socket.destroy();
		} else if (request.url === '/slow') {
			setTimeout(() => response.end('late'), 2000);
		} else {
			response.writeHead(404).end('nope');
		}
	});
	t.after(() => server.close());
	const base = `http://127.0.0.1:${server.address().port}`;

	const ok = await upstream.getBuffer(null, `${base}/redirect`);
	assert.equal(ok.status, 200);
	assert.equal(ok.body.length, 1000);

	assert.equal((await upstream.getBuffer(null, `${base}/missing`)).status, 404);
	await assert.rejects(upstream.getBuffer(null, `${base}/file`, { maxBytes: 100 }), /too large/);
	await assert.rejects(upstream.getBuffer(null, `${base}/slow`, { timeoutMs: 200 }), /timed out/);

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soap-upstream-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const target = path.join(dir, 'out.bin');
	const progress = [];

	const result = await upstream.downloadToFile(null, `${base}/file`, target, { onProgress: bytes => progress.push(bytes) });
	assert.equal(result.size, 1000);
	assert.equal(fs.statSync(target).size, 1000);
	assert.ok(progress.length >= 1);

	await assert.rejects(upstream.downloadToFile(null, `${base}/missing`, path.join(dir, 'x.bin')), error => error.status === 404);
	await assert.rejects(upstream.downloadToFile(null, `${base}/short`, path.join(dir, 'short.bin')));
	assert.equal(fs.existsSync(path.join(dir, 'short.bin')), false);
	assert.equal(fs.existsSync(path.join(dir, 'short.bin.part')), false, 'partial file removed');

	const controller = new AbortController();
	const pending = upstream.getBuffer(null, `${base}/slow`, { signal: controller.signal });
	controller.abort();
	await assert.rejects(pending, /cancelled/);
});

test('upstream TLS options trust the Nintendo root and confine client certificates to the data folder', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const options = upstream.tlsOptions(app.app);
	assert.ok(options.ca.includes(upstream.NINTENDO_CLASS2_CA_G3));
	assert.equal(options.cert, undefined);

	app.app.settings.set('upstream.trustNintendoCa', false);
	assert.equal(upstream.tlsOptions(app.app).ca, undefined);

	app.app.settings.set('upstream.clientCertFile', '../../etc/passwd');
	assert.throws(() => upstream.tlsOptions(app.app), /inside the data folder/);

	fs.writeFileSync(path.join(app.dataDir, 'client.pem'), 'PEM');
	app.app.settings.set('upstream.clientCertFile', 'client.pem');
	assert.equal(upstream.tlsOptions(app.app).cert, 'PEM');
});
