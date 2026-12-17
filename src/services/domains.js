// Hostnames for every service, per platform.
//
// Consoles reach this server under the hostnames the operator points at it,
// e.g. ecs.wup.shop.example.com. Each service hostname can be set
// individually from the web UI (Domains page); every one is used for:
//   - routing: a request's Host header tells which platform/service it is for
//   - the URLs handed to consoles (GetAccountStatus ServiceURLs, NUS content
//     prefixes...), so consoles keep talking to the configured hostnames.
//
// Unconfigured services fall back to Nintendo's original hostnames, and
// routing also accepts any hostname starting with the original prefix
// (ecs.wup.shop.<anything>), as earlier versions of this server did.

const settingsModule = require('../database/settings');
const { PLATFORMS, PLATFORM_IDS, HOST_KINDS, HOST_KIND_LABELS, hostKindsFor, matchHost } = require('../lib/platforms');

const DEFAULT_SCHEMES = {
	ecs: 'https',
	ias: 'https',
	cas: 'https',
	nus: 'https',
	ccs: 'https',
	ccsCdn: 'http',
	nusCdn: 'http',
	idbe: 'https',
	// Firmware defaults: http://pushmore.wup.shop.nintendo.net and https://pushmo.wup.shop.nintendo.net
	pushmore: 'http',
	pushmo: 'https'
};

settingsModule.define('domains.hosts', {
	group: 'Domains',
	type: 'json',
	default: {},
	description: 'Hostnames per platform and service: { "wup": { "ecs": ["ecs.wup.shop.example.com"], ... }, "ctr": { ... } }. The first hostname of each service is used in URLs sent to consoles. "*.example.com" entries match any subdomain. Edit on the Domains page.'
});

settingsModule.define('domains.schemes', {
	group: 'Domains',
	type: 'json',
	default: DEFAULT_SCHEMES,
	description: 'URL scheme (http or https) used for each service in URLs sent to consoles: { "ecs": "https", "ccsCdn": "http", ... }.'
});

const HOSTNAME_PATTERN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:\d{1,5})?$/;

/** Normalise one configured hostname; returns null when invalid. */
function normalizeHostname(value) {
	if (typeof value !== 'string') {
		return null;
	}

	const host = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

	return host && host.length <= 253 && HOSTNAME_PATTERN.test(host) ? host : null;
}

function hostMatches(pattern, hostname) {
	const bare = pattern.replace(/:\d+$/, '');

	if (bare.startsWith('*.')) {
		const suffix = bare.slice(1);

		return hostname.endsWith(suffix) && hostname.length > suffix.length;
	}

	return hostname === bare;
}

function create(app) {
	const service = {
		HOST_KINDS,
		HOST_KIND_LABELS,
		DEFAULT_SCHEMES,
		normalizeHostname,

		/** Configured hostnames: { wup: { ecs: [...], ... }, ctr: { ... } } (always complete, possibly empty lists). */
		getHosts() {
			const stored = app.settings.get('domains.hosts') || {};
			const hosts = {};

			for (const platform of PLATFORM_IDS) {
				hosts[platform] = {};

				for (const kind of hostKindsFor(platform)) {
					const value = stored[platform] && stored[platform][kind];
					const list = Array.isArray(value) ? value : (typeof value === 'string' && value ? [value] : []);

					hosts[platform][kind] = list.map(normalizeHostname).filter(Boolean);
				}
			}

			return hosts;
		},

		/**
		 * Replace the configured hostnames. Accepts the same shape as getHosts()
		 * (strings or arrays). Throws on invalid hostnames or one hostname used
		 * by two services.
		 */
		setHosts(input) {
			const clean = {};
			const seen = new Map();

			for (const platform of PLATFORM_IDS) {
				clean[platform] = {};

				for (const kind of hostKindsFor(platform)) {
					const raw = input && input[platform] ? input[platform][kind] : undefined;
					const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[\s,]+/) : []);
					const hosts = [];

					for (const entry of list) {
						if (typeof entry === 'string' && !entry.trim()) {
							continue;
						}

						const host = normalizeHostname(entry);

						if (!host) {
							throw new Error(`Invalid hostname "${entry}" for ${PLATFORMS[platform].name} ${HOST_KIND_LABELS[kind]}`);
						}

						const owner = seen.get(host);

						if (owner && owner !== `${platform}.${kind}`) {
							throw new Error(`Hostname ${host} is used by more than one service`);
						}

						seen.set(host, `${platform}.${kind}`);

						if (!hosts.includes(host)) {
							hosts.push(host);
						}
					}

					if (hosts.length) {
						clean[platform][kind] = hosts;
					}
				}
			}

			app.settings.set('domains.hosts', clean);

			return service.getHosts();
		},

		/**
		 * Suggested hostnames for a base domain, mirroring Nintendo's names:
		 * example.com -> ecs.wup.shop.example.com, ecs.c.shop.example.com, idbe-wup.cdn.example.com ...
		 */
		suggestForBaseDomain(baseDomain) {
			const base = normalizeHostname(baseDomain);

			if (!base || base.startsWith('*.')) {
				throw new Error('Enter a domain like example.com');
			}

			const hosts = {};

			for (const platform of PLATFORM_IDS) {
				hosts[platform] = {};

				for (const kind of hostKindsFor(platform)) {
					hosts[platform][kind] = [`${PLATFORMS[platform].hosts[kind]}.${base}`];
				}
			}

			return hosts;
		},

		getSchemes() {
			const stored = app.settings.get('domains.schemes') || {};
			const schemes = {};

			for (const kind of HOST_KINDS) {
				schemes[kind] = stored[kind] === 'http' || stored[kind] === 'https' ? stored[kind] : DEFAULT_SCHEMES[kind];
			}

			return schemes;
		},

		setSchemes(input) {
			const schemes = {};

			for (const kind of HOST_KINDS) {
				const value = input ? input[kind] : undefined;

				if (value !== undefined && value !== 'http' && value !== 'https') {
					throw new Error(`Scheme for ${kind} must be http or https`);
				}

				schemes[kind] = value || DEFAULT_SCHEMES[kind];
			}

			app.settings.set('domains.schemes', schemes);

			return schemes;
		},

		/**
		 * Which platform/service a hostname belongs to. Order:
		 *   1. an exact configured hostname
		 *   2. Nintendo's own prefixes (ecs.wup.shop.<anything>, ecs.c.shop.<anything>...),
		 *      which already name the platform and service unambiguously
		 *   3. the most specific configured wildcard (longest suffix), so a broad
		 *      "*.example.com" never captures a name another rule identifies better
		 * Returns { platform, kind, configured } or null.
		 */
		match(hostname) {
			if (!hostname) {
				return null;
			}

			const host = String(hostname).toLowerCase().replace(/\.$/, '').replace(/:\d+$/, '');
			const hosts = service.getHosts();
			let wildcard = null;

			for (const platform of PLATFORM_IDS) {
				for (const kind of hostKindsFor(platform)) {
					for (const pattern of hosts[platform][kind]) {
						if (!pattern.startsWith('*.')) {
							if (hostMatches(pattern, host)) {
								return { platform, kind, configured: true };
							}

							continue;
						}

						const length = pattern.replace(/:\d+$/, '').length;

						if (hostMatches(pattern, host) && (!wildcard || length > wildcard.length)) {
							wildcard = { platform, kind, length };
						}
					}
				}
			}

			const prefix = matchHost(host);

			if (prefix) {
				return { ...prefix, configured: false };
			}

			return wildcard ? { platform: wildcard.platform, kind: wildcard.kind, configured: true } : null;
		},

		/** Hostname consoles should use for a service (first configured, else Nintendo's). */
		publicHost(platform, kind) {
			const configured = (service.getHosts()[platform][kind] || []).find(host => !host.startsWith('*.'));

			return configured || PLATFORMS[platform].officialHosts[kind];
		},

		/** Absolute URL for a service, e.g. url('wup', 'ecs', '/ecs/services/ECommerceSOAP'). */
		url(platform, kind, path = '') {
			return `${service.getSchemes()[kind]}://${service.publicHost(platform, kind)}${path}`;
		},

		/** The eight ServiceURLs entries ECS GetAccountStatus returns, built from the configured hostnames. */
		serviceUrls(platform) {
			return [
				{ Name: 'ContentPrefixURL', URI: service.url(platform, 'ccsCdn', '/ccs/download') },
				{ Name: 'UncachedContentPrefixURL', URI: service.url(platform, 'ccs', '/ccs/download') },
				{ Name: 'SystemContentPrefixURL', URI: service.url(platform, 'nusCdn', '/ccs/download') },
				{ Name: 'SystemUncachedContentPrefixURL', URI: service.url(platform, 'ccs', '/ccs/download') },
				{ Name: 'EcsURL', URI: service.url(platform, 'ecs', '/ecs/services/ECommerceSOAP') },
				{ Name: 'IasURL', URI: service.url(platform, 'ias', '/ias/services/IdentityAuthenticationSOAP') },
				{ Name: 'CasURL', URI: service.url(platform, 'cas', '/cas/services/CatalogingSOAP') },
				{ Name: 'NusURL', URI: service.url(platform, 'nus', '/nus/services/NetUpdateSOAP') }
			];
		},

		/** Everything the Domains page shows. */
		describe() {
			const hosts = service.getHosts();
			const schemes = service.getSchemes();

			return {
				schemes,
				platforms: PLATFORM_IDS.map(platform => ({
					platform,
					name: PLATFORMS[platform].name,
					services: hostKindsFor(platform).map(kind => ({
						kind,
						label: HOST_KIND_LABELS[kind],
						hosts: hosts[platform][kind],
						official: PLATFORMS[platform].officialHosts[kind],
						prefix: PLATFORMS[platform].hosts[kind],
						publicUrl: service.url(platform, kind)
					}))
				}))
			};
		}
	};

	return service;
}

module.exports = {
	create,
	normalizeHostname,
	DEFAULT_SCHEMES
};
