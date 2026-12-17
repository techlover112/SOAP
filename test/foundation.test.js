const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startTestApp, makeTicket, makeTmd } = require('./helpers');
const { parseTicket, extractTicket, parseTmd } = require('../src/lib/binary');
const { toXml, raw } = require('../src/soap/xml');
const { parseEnvelope } = require('../src/soap/request');
const platforms = require('../src/lib/platforms');

test('ticket parser reads IDs from a version 1 ticket', () => {
	const ticket = makeTicket({ ticketId: '1633213454495676', titleId: '0005000010102172', consoleId: 0x11223344, accountId: 77, titleVersion: 32, appendCerts: true });
	const info = parseTicket(ticket);

	assert.equal(info.ticketId, '1633213454495676');
	assert.equal(info.titleId, '0005000010102172');
	assert.equal(info.consoleId, 0x11223344);
	assert.equal(info.accountId, 77);
	assert.equal(info.titleVersion, 32);
	assert.equal(info.kind, 'personal');
	assert.equal(info.hasCertificates, true);
	assert.equal(extractTicket(ticket).length, info.size);
});

test('TMD parser lists contents and h3 files', () => {
	const tmd = parseTmd(makeTmd({ titleId: '0005000010101A00', version: 48, contents: [
		{ id: 0, type: 0x2001, size: 100 },
		{ id: 0x1A, type: 0x2003, size: 2048 }
	] }));

	assert.equal(tmd.titleId, '0005000010101A00');
	assert.equal(tmd.titleVersion, 48);
	assert.equal(tmd.contents.length, 2);
	assert.equal(tmd.contents[1].file, '0000001a');
	assert.equal(tmd.contents[1].hasH3, true);
	assert.equal(tmd.rawSize, 2148);
});

test('platform helpers', () => {
	assert.equal(platforms.categoryForTitleId('wup', '0005000E10101A00'), 'patch');
	assert.equal(platforms.categoryForTitleId('ctr', '000400100002C000'), 'system');
	assert.equal(platforms.deviceTypeFromDeviceId(String((5n << 32n) | 1n)), 5);
	assert.equal(platforms.consoleIdFromDeviceId(String((4n << 32n) | 0xABCn)), 0xABC);
	assert.deepEqual(platforms.matchHost('ccs.cdn.wup.shop.example.com'), { platform: 'wup', kind: 'ccsCdn' });
	assert.equal(platforms.matchHost('example.com'), null);
});

test('XML writer keeps order, repeats arrays and escapes text', () => {
	assert.equal(toXml('R', { A: '1', B: ['x', 'y'], C: { D: true }, E: null, F: 'a<b' }), '<R><A>1</A><B>x</B><B>y</B><C><D>true</D></C><F>a&lt;b</F></R>');
	assert.equal(toXml('R', { X: raw('<Y/>') }), '<R><Y/></R>');
});

test('SOAP request parser keeps 64-bit values as strings', () => {
	const { action, fields } = parseEnvelope('<?xml version="1.0"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="x" xmlns:ecs="y"><SOAP-ENV:Body><ecs:AccountGetETickets><ecs:DeviceId>21781050744</ecs:DeviceId><ecs:TicketId>18446744073709551615</ecs:TicketId><ecs:TicketId>2</ecs:TicketId></ecs:AccountGetETickets></SOAP-ENV:Body></SOAP-ENV:Envelope>', 'urn:ecs.wsapi.broadon.com/AccountGetETickets');

	assert.equal(action, 'AccountGetETickets');
	assert.deepEqual(fields.TicketId, ['18446744073709551615', '2']);
	assert.equal(fields.DeviceId, '21781050744');
});

test('server: unknown actions, CDN and admin login', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	// Unknown SOAP action -> SOAP error, logged
	const response = await app.soap('ecs', 'NotARealAction', {});
	assert.equal(response.status, 200);
	assert.equal(response.body.ErrorCode, '1');
	assert.ok(app.app.db.get('SELECT COUNT(*) AS c FROM soap_log').c >= 1);

	// CDN serves files, rejects traversal and unknown names
	const dir = path.join(app.titlesDir, 'wup', 'title', '0005000010101A00');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'title.tmd'), makeTmd());
	fs.writeFileSync(path.join(dir, '00000000.app'), Buffer.from('content'));

	assert.equal((await app.cdn('wup', '0005000010101a00', 'tmd.16')).status, 200);
	assert.equal((await app.cdn('wup', '0005000010101A00', '00000000')).body.toString(), 'content');
	assert.equal((await app.cdn('wup', '0005000010101A00', '00000001')).status, 404);
	assert.equal((await app.cdn('wup', '0005000010101A00', '..%2F..%2Fx.h3')).status, 404);

	// Admin login, CSRF enforcement
	const anonymous = await app.fetch('/admin/api/ui/pages');
	assert.equal(anonymous.status, 401);

	const admin = await app.admin();
	const pages = await admin.get('ui/pages');
	assert.equal(pages.status, 200);

	const noCsrf = await app.fetch('/admin/api/auth/logout', { method: 'POST', headers: { Cookie: admin.cookie } });
	assert.equal(noCsrf.status, 200, 'logout is allowed without CSRF');

	const badLogin = await app.fetch('/admin/api/auth/login', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'admin', password: 'wrong-password' })
	});
	assert.equal(badLogin.status, 401);

	// Web UI shell is served with security headers
	const index = await app.fetch('/admin/');
	assert.equal(index.status, 200);
	assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
});

test('custom domains route requests and build console URLs', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { domains } = app.app.services;

	// Defaults: Nintendo's hostnames and prefix matching
	assert.equal(domains.url('wup', 'ecs', '/x'), 'https://ecs.wup.shop.nintendo.net/x');
	assert.deepEqual(domains.match('ecs.c.shop.anything.org'), { platform: 'ctr', kind: 'ecs', configured: false });

	domains.setHosts(domains.suggestForBaseDomain('Example.com'));
	assert.equal(domains.publicHost('ctr', 'nusCdn'), 'nus.cdn.c.shop.example.com');
	assert.equal(domains.url('wup', 'idbe'), 'https://idbe-wup.cdn.example.com');

	domains.setHosts({ wup: { ecs: ['shop.mydomain.net', '*.wiiu.mydomain.net'] }, ctr: { ccs: 'cdn3ds.mydomain.net' } });
	assert.deepEqual(domains.match('SHOP.mydomain.net'), { platform: 'wup', kind: 'ecs', configured: true });
	assert.deepEqual(domains.match('a.wiiu.mydomain.net'), { platform: 'wup', kind: 'ecs', configured: true });
	assert.equal(domains.serviceUrls('wup').find(entry => entry.Name === 'EcsURL').URI, 'https://shop.mydomain.net/ecs/services/ECommerceSOAP');
	assert.throws(() => domains.setHosts({ wup: { ecs: ['bad host'] } }), /Invalid hostname/);
	assert.throws(() => domains.setHosts({ wup: { ecs: ['x.net'], ias: ['x.net'] } }), /more than one service/);

	// A 3DS CDN request on a custom hostname is served from the 3DS tree
	const dir = path.join(app.titlesDir, 'ctr', 'title', '0004000000030800');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, '00000000.app'), Buffer.from('3ds'));
	assert.equal((await app.cdn('ctr', '0004000000030800', '00000000', { host: 'cdn3ds.mydomain.net' })).body.toString(), '3ds');
});

test('pushmore host kinds exist on Wii U only', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { domains } = app.app.services;

	assert.equal(domains.url('wup', 'pushmore', '/pushmore/r/x'), 'http://pushmore.wup.shop.nintendo.net/pushmore/r/x');
	assert.equal(domains.url('wup', 'pushmo'), 'https://pushmo.wup.shop.nintendo.net');
	assert.deepEqual(domains.match('pushmo.wup.shop.example.com'), { platform: 'wup', kind: 'pushmo', configured: false });
	assert.deepEqual(domains.match('pushmore.wup.shop.example.com'), { platform: 'wup', kind: 'pushmore', configured: false });
	assert.equal(domains.describe().platforms.find(p => p.platform === 'ctr').services.some(s => s.kind === 'pushmore'), false);
	assert.equal(domains.suggestForBaseDomain('example.com').wup.pushmo[0], 'pushmo.wup.shop.example.com');
	assert.equal(domains.suggestForBaseDomain('example.com').ctr.pushmo, undefined);
});

test('admin UI: any hostname by default, only listed hostnames when configured', async t => {
	const open = await startTestApp();
	t.after(() => open.close());

	for (const host of ['127.0.0.1', 'localhost', '192.168.1.10', 'soap.example.com']) {
		assert.equal((await open.request('GET', '/admin/', { headers: { Host: host } })).status, 200, `default config serves the UI on ${host}`);
	}

	assert.equal((await open.request('GET', '/', { headers: { Host: '192.168.1.10' } })).status, 302, 'root redirects to the UI');

	const restricted = await startTestApp({ config: { webui: { hostnames: ['admin.example.com'] } } });
	t.after(() => restricted.close());

	assert.equal((await restricted.request('GET', '/admin/', { headers: { Host: 'ADMIN.example.com' } })).status, 200);
	assert.equal((await restricted.request('GET', '/admin/', { headers: { Host: '127.0.0.1' } })).status, 404);
	assert.equal((await restricted.request('GET', '/admin/api/auth/me', { headers: { Host: 'ecs.wup.shop.nintendo.net' } })).status, 404);
	// Console services are unaffected by the restriction
	assert.equal((await restricted.request('GET', '/ccs/download/0005000010101A00/tmd', { headers: { Host: 'ccs.wup.shop.nintendo.net' } })).status, 404);
});

test('domains: Nintendo prefixes and more specific wildcards beat broad wildcards', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { domains } = app.app.services;

	// The example from the setting description: a broad Wii U wildcard
	domains.setHosts({ wup: { ecs: ['*.example.com'] }, ctr: { ecs: ['*.3ds.example.com'] } });

	assert.deepEqual(domains.match('ecs.c.shop.example.com'), { platform: 'ctr', kind: 'ecs', configured: false });
	assert.deepEqual(domains.match('ccs.cdn.c.shop.example.com'), { platform: 'ctr', kind: 'ccsCdn', configured: false });
	assert.deepEqual(domains.match('shop.3ds.example.com'), { platform: 'ctr', kind: 'ecs', configured: true });
	assert.deepEqual(domains.match('anything.example.com'), { platform: 'wup', kind: 'ecs', configured: true });
	assert.deepEqual(domains.match('ANYTHING.example.com.'), { platform: 'wup', kind: 'ecs', configured: true });

	// Exact names still win over everything
	domains.setHosts({ wup: { ecs: ['*.example.com'] }, ctr: { ias: ['ecs.wup.shop.example.com'] } });
	assert.deepEqual(domains.match('ecs.wup.shop.example.com'), { platform: 'ctr', kind: 'ias', configured: true });

	// And on the wire: a 3DS console on ecs.c.shop.example.com gets 3DS service URLs
	domains.setHosts({ wup: { ecs: ['*.example.com'] } });
	const response = await app.soap('ecs', 'NotARealAction', {}, { platform: 'ctr', host: 'ecs.c.shop.example.com' });
	assert.equal(response.status, 200);
	const row = app.app.db.get('SELECT platform FROM soap_log ORDER BY id DESC LIMIT 1');
	assert.equal(row.platform, 'ctr');
});
