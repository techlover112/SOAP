const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startTestApp, buildSoapRequest, DEVICE_IDS } = require('./helpers');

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

test('admin UI hostnames: any by default (domains do not hide it), restricted only by webui.hostnames', async t => {
	const env = await startTestApp({ config: { webui: { hostnames: [] } } });
	t.after(env.close);
	const { config } = env;
	const status = async (host, path) => (await env.request('GET', path, { headers: { Host: host } })).status;

	for (const name of ['localhost', '192.168.1.10', 'ecs.wup.shop.nintendo.net', 'ccs.cdn.wup.shop.nintendo.net', 'shop.example']) {
		assert.equal(await status(name, '/admin/'), 200, name);
		assert.equal(await status(name, '/admin/api/dashboard'), 401, name);
		assert.equal(await status(name, '/healthz'), 200, name);
	}

	// Saving custom domains does not change where the admin UI answers
	env.app.services.domains.setHosts({ wup: { ecs: ['shop.example'] } });
	env.app.services.domains.setSchemes({ ecs: 'http' });
	assert.equal(await status('localhost', '/admin/'), 200);

	// An explicit list restricts the UI (case- and port-insensitive) but not the console services
	config.webui.hostnames = ['admin.example'];
	assert.equal(await status('ADMIN.example:8080', '/admin/'), 200);
	assert.equal(await status('shop.example', '/admin/'), 404);
	assert.equal(await status('localhost', '/'), 404);
	assert.equal(await status('shop.example', '/healthz'), 200);
});

test('any base domain: service names route, and the URLs sent back stay on it', async t => {
	const env = await startTestApp();
	t.after(env.close);
	const { domains } = env.app.services;

	assert.deepEqual(domains.match('ecs.example.com'), { platform: null, kind: 'ecs', configured: false });
	assert.deepEqual(domains.match('CCS.CDN.my.home.lan:8080'), { platform: null, kind: 'ccsCdn', configured: false });
	assert.deepEqual(domains.match('ecs.wup.shop.example.com'), { platform: 'wup', kind: 'ecs', configured: false });
	assert.deepEqual(domains.match('cas.c.example.com'), { platform: 'ctr', kind: 'cas', configured: false });
	assert.deepEqual(domains.match('ccs.cdn.wup.example.com'), { platform: 'wup', kind: 'ccsCdn', configured: false });
	assert.equal(domains.match('ecsx.example.com'), null);
	assert.equal(domains.match('192.168.1.10'), null);

	const urls = async (host, platform) => {
		const response = await env.request('POST', '/ecs/services/ECommerceSOAP', {
			headers: { Host: host, 'Content-Type': 'text/xml', SOAPAction: 'urn:ecs.wsapi.broadon.com/GetAccountStatus' },
			body: buildSoapRequest('ecs', 'GetAccountStatus', { DeviceId: DEVICE_IDS[platform] }, { platform })
		});
		const xml = response.body.toString();
		assert.equal(response.status, 200, xml);

		return Object.fromEntries([...xml.matchAll(/<Name>(\w+)<\/Name><URI>([^<]+)</g)].map(match => [match[1], new URL(match[2]).hostname]));
	};

	// The platform comes from the request when the name leaves it open
	const short = await urls('ecs.example.com', 'ctr');
	assert.deepEqual([short.IasURL, short.ContentPrefixURL, short.EcsURL], ['ias.example.com', 'ccs.cdn.example.com', 'ecs.example.com']);
	assert.equal((await urls('ecs.wup.shop.example.com', 'wup')).NusURL, 'nus.wup.shop.example.com');
	assert.equal((await urls('ecs.wup.shop.nintendo.net', 'wup')).NusURL, 'nus.wup.shop.nintendo.net');
	assert.equal((await urls('192.168.1.10', 'wup')).IasURL, 'ias.wup.shop.nintendo.net');

	const threeDs = await urls('ecs.c.example.com', 'ctr');
	assert.deepEqual([threeDs.CasURL, threeDs.SystemContentPrefixURL], ['cas.c.example.com', 'nus.cdn.c.example.com']);

	// Configured hostnames win
	domains.setHosts({ wup: { ias: ['accounts.example'], ecs: ['*.wiiu.example'] } });
	const mixed = await urls('ecs.wup.shop.example.com', 'wup');
	assert.deepEqual([mixed.IasURL, mixed.CasURL], ['accounts.example', 'cas.wup.shop.example.com']);
	assert.equal(domains.match('nus.wiiu.example').kind, 'ecs', 'a configured wildcard comes before the bare name');
});
