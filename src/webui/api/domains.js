const { isIP } = require('node:net');
const { badRequest } = require('../http');

module.exports = function register(router, app) {
	const domains = app.services.domains;
	const validated = fn => {
		try {
			return fn();
		} catch (error) {
			throw badRequest(error.message);
		}
	};

	router.get('/domains', (req, res) => res.json(domains.describe()));
	router.put('/domains/hosts', (req, res) => res.json(validated(() => domains.setHosts(req.body))));
	router.put('/domains/schemes', (req, res) => res.json(validated(() => domains.setSchemes(req.body))));
	router.put('/domains', (req, res) => res.json(validated(() => app.db.transaction(() => {
		domains.setHosts(req.body.hosts);
		domains.setSchemes(req.body.schemes);
		return domains.describe();
	}))));
	router.post('/domains/suggest', (req, res) => res.json(validated(() => domains.suggestForBaseDomain(req.body.baseDomain))));
	router.post('/domains/reset', (req, res) => res.json(domains.setHosts({})));
	router.get('/domains/dns', (req, res) => {
		const ip = req.query.ip;
		if (typeof ip !== 'string' || !isIP(ip)) {
			throw badRequest('Enter an IPv4 or IPv6 address');
		}
		const hostnames = new Set();
		for (const platform of domains.describe().platforms) {
			for (const service of platform.services) {
				hostnames.add(new URL(service.publicUrl).hostname);
				for (const host of service.hosts) {
					hostnames.add(host.replace(/:\d+$/, ''));
				}
			}
		}
		const names = [...hostnames].sort();
		res.json({
			hostnames: names,
			hostsFile: names.filter(host => !host.startsWith('*.')).map(host => ip + ' ' + host).join('\n'),
			dnsmasq: names.map(host => 'address=/' + host.replace(/^\*\./, '') + '/' + ip).join('\n')
		});
	});
};
