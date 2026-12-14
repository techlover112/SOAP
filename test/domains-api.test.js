const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startTestApp, buildSoapRequest } = require('./helpers');

test('domain changes route SOAP and generate DNS records; invalid changes are atomic', async t => {
	const env = await startTestApp();
	t.after(env.close);
	const admin = await env.admin();
	assert.equal((await env.fetch('/admin/api/domains')).status, 401);
	assert.equal((await env.fetch('/admin/api/domains/reset', { method: 'POST', headers: { Cookie: admin.cookie } })).status, 403);
	const domains = (await admin.get('domains')).data;
	assert.equal(domains.platforms.length, 2);
	const hosts = (await admin.post('domains/suggest', { baseDomain: 'shop.example' })).data;
	hosts.ctr.ecs = ['accounts.shop.example', '*.accounts.shop.example'];
	assert.equal((await admin.put('domains', { hosts, schemes: domains.schemes })).status, 200);
	await new Promise((resolve, reject) => {
		const request = http.request(env.base + '/ecs/services/ECommerceSOAP', {
			method: 'POST', headers: { Host: 'accounts.shop.example', 'Content-Type': 'text/xml', SOAPAction: 'urn:ecs.wsapi.broadon.com/Fixture' }
		}, response => { response.resume(); response.on('end', resolve); });
		request.on('error', reject);
		request.end(buildSoapRequest('ecs', 'Fixture', {}));
	});
	assert.equal((await admin.get('soap-log')).data.items[0].platform, 'ctr');
	const dns = (await admin.get('domains/dns', { query: { ip: '2001:db8::1' } })).data;
	assert.match(dns.hostsFile, /2001:db8::1 accounts.shop.example/);
	assert.doesNotMatch(dns.hostsFile, /\*/);
	assert.match(dns.dnsmasq, /address=\/accounts.shop.example\/2001:db8::1/);
	assert.equal((await admin.get('domains/dns', { query: { ip: 'bad' } })).status, 400);
	assert.equal((await admin.put('domains', { hosts: {}, schemes: { ecs: 'ftp' } })).status, 400);
	assert.equal(env.app.services.domains.publicHost('ctr', 'ecs'), 'accounts.shop.example');
	await admin.post('domains/reset');
	assert.equal(env.app.services.domains.getHosts().ctr.ecs.length, 0);
});

test('admin pages, API, assets and redirect follow HTTPS-capable service names over plain HTTP', async t => {
	const env = await startTestApp({ config: { webui: { hostnames: [] } } });
	t.after(env.close);
	const status = (host, path) => new Promise((resolve, reject) => {
		const req = http.get(env.base + path, { headers: { Host: host } }, res => {
			res.resume();
			resolve(res.statusCode);
		});
		req.on('error', reject);
	});
	const domains = env.app.services.domains;
	for (const name of ['ecs.wup.shop.nintendo.net', 'idbe-ctr.cdn.nintendo.net', 'pushmo.wup.shop.nintendo.net']) {
		assert.equal(await status(name, '/admin/'), 200);
		assert.equal(await status(name, '/'), 302);
		assert.equal(await status(name, '/admin/api/dashboard'), 401);
	}
	for (const name of ['pushmore.wup.shop.nintendo.net', 'ccs.cdn.wup.shop.nintendo.net', 'nus.cdn.c.shop.nintendowifi.net', 'localhost', 'ecs.wup.shop.unconfigured.example']) {
		for (const path of ['/', '/admin/', '/admin/api/auth/me', '/admin/static/app.js']) assert.equal(await status(name, path), 404);
		assert.equal(await status(name, '/healthz'), 200);
	}
	domains.setHosts({ wup: { ecs: ['shop.example', '*.lab.example'], nusCdn: ['files.example'] } });
	assert.equal(await status('SHOP.EXAMPLE:8080', '/admin/'), 200);
	assert.equal(await status('a.lab.example', '/admin/'), 200);
	assert.equal(await status('files.example', '/admin/'), 404);
	domains.setSchemes({ ecs: 'http', nusCdn: 'https' });
	assert.equal(await status('shop.example', '/admin/'), 404);
	assert.equal(await status('files.example', '/admin/'), 200);
	env.config.webui.hostnames = ['admin.example'];
	assert.equal(await status('admin.example', '/admin/'), 200);
	assert.equal(await status('files.example', '/admin/'), 404);
});
