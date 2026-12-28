// Console platform definitions shared by the SOAP services, the CDN and the web UI.

const PLATFORMS = {
	wup: {
		id: 'wup',
		name: 'Wii U',
		deviceType: 5,
		// Prefix of the User-Agent the console's EC library sends ("EVL EC ...", "EVL NUP ...")
		userAgentPrefix: 'EVL',
		// Hostname prefixes. A request to "<prefix>.<anything>" is treated as this platform/service,
		// e.g. ecs.wup.shop.nintendo.net or ecs.wup.shop.example.com
		hosts: {
			ecs: 'ecs.wup.shop',
			ias: 'ias.wup.shop',
			cas: 'cas.wup.shop',
			nus: 'nus.wup.shop',
			ccs: 'ccs.wup.shop',
			ccsCdn: 'ccs.cdn.wup.shop',
			nusCdn: 'nus.cdn.wup.shop',
			idbe: 'idbe-wup.cdn',
			// Pushmore automatic title delivery (Wii U only): revision record on pushmore.*,
			// delivery-task lists on pushmo.* (the spelling really differs)
			pushmore: 'pushmore.wup.shop',
			pushmo: 'pushmo.wup.shop'
		},
		// Nintendo's original hostnames (defaults for the URLs handed to consoles)
		officialHosts: {
			ecs: 'ecs.wup.shop.nintendo.net',
			ias: 'ias.wup.shop.nintendo.net',
			cas: 'cas.wup.shop.nintendo.net',
			nus: 'nus.wup.shop.nintendo.net',
			ccs: 'ccs.wup.shop.nintendo.net',
			ccsCdn: 'ccs.cdn.wup.shop.nintendo.net',
			nusCdn: 'nus.cdn.wup.shop.nintendo.net',
			idbe: 'idbe-wup.cdn.nintendo.net',
			pushmore: 'pushmore.wup.shop.nintendo.net',
			pushmo: 'pushmo.wup.shop.nintendo.net'
		},
		// Upper 32 bits of a title ID -> CDN folder ("category")
		titleTypes: {
			'00050000': 'title', // eShop / disc application
			'00050002': 'demo',
			'0005000C': 'aoc', // DLC
			'0005000E': 'patch' // update
		},
		// Title ID high words that belong to the system (served by NUS)
		systemTitleHighPrefix: '0005001',
		defaultServiceUrls: [
			{ Name: 'ContentPrefixURL', URI: 'http://ccs.cdn.wup.shop.nintendo.net/ccs/download' },
			{ Name: 'UncachedContentPrefixURL', URI: 'https://ccs.wup.shop.nintendo.net/ccs/download' },
			{ Name: 'SystemContentPrefixURL', URI: 'http://nus.cdn.wup.shop.nintendo.net/ccs/download' },
			{ Name: 'SystemUncachedContentPrefixURL', URI: 'https://ccs.wup.shop.nintendo.net/ccs/download' },
			{ Name: 'EcsURL', URI: 'https://ecs.wup.shop.nintendo.net/ecs/services/ECommerceSOAP' },
			{ Name: 'IasURL', URI: 'https://ias.wup.shop.nintendo.net/ias/services/IdentityAuthenticationSOAP' },
			{ Name: 'CasURL', URI: 'https://cas.wup.shop.nintendo.net/cas/services/CatalogingSOAP' },
			{ Name: 'NusURL', URI: 'https://nus.wup.shop.nintendo.net/nus/services/NetUpdateSOAP' }
		],
		// NUS GetSystemUpdate content prefix URLs
		defaultNusUrls: {
			ContentPrefixURL: 'http://nus.cdn.wup.shop.nintendo.net/ccs/download',
			UncachedContentPrefixURL: 'https://ccs.wup.shop.nintendo.net/ccs/download'
		}
	},
	ctr: {
		id: 'ctr',
		name: '3DS',
		deviceType: 4,
		userAgentPrefix: 'CTR',
		hosts: {
			ecs: 'ecs.c.shop',
			ias: 'ias.c.shop',
			cas: 'cas.c.shop',
			nus: 'nus.c.shop',
			ccs: 'ccs.c.shop',
			ccsCdn: 'ccs.cdn.c.shop',
			nusCdn: 'nus.cdn.c.shop',
			idbe: 'idbe-ctr.cdn'
		},
		officialHosts: {
			ecs: 'ecs.c.shop.nintendowifi.net',
			ias: 'ias.c.shop.nintendowifi.net',
			cas: 'cas.c.shop.nintendowifi.net',
			nus: 'nus.c.shop.nintendowifi.net',
			ccs: 'ccs.c.shop.nintendowifi.net',
			ccsCdn: 'ccs.cdn.c.shop.nintendowifi.net',
			nusCdn: 'nus.cdn.c.shop.nintendowifi.net',
			idbe: 'idbe-ctr.cdn.nintendo.net'
		},
		titleTypes: {
			'00040000': 'title',
			'00040002': 'demo',
			'0004000C': 'aoc',
			'0004000E': 'patch'
		},
		systemTitleHighPrefix: '0004001',
		defaultServiceUrls: [
			{ Name: 'ContentPrefixURL', URI: 'http://ccs.cdn.c.shop.nintendowifi.net/ccs/download' },
			{ Name: 'UncachedContentPrefixURL', URI: 'https://ccs.c.shop.nintendowifi.net/ccs/download' },
			{ Name: 'SystemContentPrefixURL', URI: 'http://nus.cdn.c.shop.nintendowifi.net/ccs/download' },
			{ Name: 'SystemUncachedContentPrefixURL', URI: 'https://ccs.c.shop.nintendowifi.net/ccs/download' },
			{ Name: 'EcsURL', URI: 'https://ecs.c.shop.nintendowifi.net/ecs/services/ECommerceSOAP' },
			{ Name: 'IasURL', URI: 'https://ias.c.shop.nintendowifi.net/ias/services/IdentityAuthenticationSOAP' },
			{ Name: 'CasURL', URI: 'https://cas.c.shop.nintendowifi.net/cas/services/CatalogingSOAP' },
			{ Name: 'NusURL', URI: 'https://nus.c.shop.nintendowifi.net/nus/services/NetUpdateSOAP' }
		],
		defaultNusUrls: {
			ContentPrefixURL: 'http://nus.cdn.c.shop.nintendowifi.net/ccs/download',
			UncachedContentPrefixURL: 'https://ccs.c.shop.nintendowifi.net/ccs/download'
		}
	}
};

const PLATFORM_IDS = Object.keys(PLATFORMS);

// CDN folder names under titles/<platform>/
const CATEGORIES = ['title', 'patch', 'aoc', 'demo', 'system'];

// SOAP service codes
const SERVICES = ['nus', 'ias', 'ecs', 'cas'];

// Every hostname kind any platform answers on (each platform's own list is hostKindsFor(platform))
const HOST_KINDS = ['ecs', 'ias', 'cas', 'nus', 'ccs', 'ccsCdn', 'nusCdn', 'idbe', 'pushmore', 'pushmo'];

const HOST_KIND_LABELS = {
	ecs: 'ECS (ECommerceSOAP)',
	ias: 'IAS (IdentityAuthenticationSOAP)',
	cas: 'CAS (CatalogingSOAP)',
	nus: 'NUS (NetUpdateSOAP)',
	ccs: 'CCS (uncached content)',
	ccsCdn: 'CCS CDN (cached content)',
	nusCdn: 'NUS CDN (system content)',
	idbe: 'IDBE (icon data)',
	pushmore: 'Pushmore (delivery revision)',
	pushmo: 'Pushmo (delivery task lists)'
};

/** Host kinds a platform has (the 3DS has no Pushmore). */
function hostKindsFor(platformId) {
	const platform = PLATFORMS[platformId];

	return platform ? HOST_KINDS.filter(kind => platform.hosts[kind]) : [];
}

const SERVICE_PATHS = {
	ecs: '/ecs/services/ECommerceSOAP',
	ias: '/ias/services/IdentityAuthenticationSOAP',
	cas: '/cas/services/CatalogingSOAP',
	nus: '/nus/services/NetUpdateSOAP'
};

const SERVICE_NAMES = {
	ecs: 'ECommerceSOAP',
	ias: 'IdentityAuthenticationSOAP',
	cas: 'CatalogingSOAP',
	nus: 'NetUpdateSOAP'
};

function getPlatform(id) {
	return PLATFORMS[id] || null;
}

function isPlatform(id) {
	return Object.prototype.hasOwnProperty.call(PLATFORMS, id);
}

/** Normalise a title ID to 16 upper-case hex digits, or return null if invalid. */
function normalizeTitleId(titleId) {
	if (typeof titleId !== 'string' && typeof titleId !== 'number' && typeof titleId !== 'bigint') {
		return null;
	}

	const text = String(titleId).trim().replace(/^0x/i, '');

	if (!/^[0-9a-fA-F]{16}$/.test(text)) {
		return null;
	}

	return text.toUpperCase();
}

/** Which platform a title ID belongs to (by its upper 16 bits), or null. */
function platformForTitleId(titleId) {
	const id = normalizeTitleId(titleId);

	if (!id) {
		return null;
	}

	if (id.startsWith('0005')) {
		return 'wup';
	}

	if (id.startsWith('0004')) {
		return 'ctr';
	}

	return null;
}

/**
 * CDN category (folder) for a title ID on a platform:
 * title / patch / aoc / demo for eShop content, system for everything else.
 */
function categoryForTitleId(platformId, titleId) {
	const platform = getPlatform(platformId);
	const id = normalizeTitleId(titleId);

	if (!platform || !id) {
		return null;
	}

	return platform.titleTypes[id.substring(0, 8)] || 'system';
}

// High words of updates and add-on content, which belong to the application with the same low word
const ADD_ON_HIGH_WORDS = {
	wup: ['0005000E', '0005000C'],
	// 0004008C is the 3DS DLC prefix
	ctr: ['0004000E', '0004000C', '0004008C']
};

/**
 * The application an update or DLC belongs to: 0005000E101C6200 -> 00050000101C6200.
 * Any other title ID is returned as it is; null when invalid.
 */
function baseTitleId(platformId, titleId) {
	const id = normalizeTitleId(titleId);

	if (!id) {
		return null;
	}

	return (ADD_ON_HIGH_WORDS[platformId] || []).includes(id.substring(0, 8)) ? `${id.substring(0, 4)}0000${id.substring(8)}` : id;
}

/**
 * Device type from a SOAP DeviceId (device_id | device_type << 32).
 * Returns a number (4 = 3DS, 5 = Wii U, ...) or null.
 */
function deviceTypeFromDeviceId(deviceId) {
	try {
		const value = BigInt(String(deviceId).trim());

		return Number(value >> 32n);
	} catch {
		return null;
	}
}

/** Lower 32 bits of a SOAP DeviceId: the console's device ID (matches a personal ticket's console ID). */
function consoleIdFromDeviceId(deviceId) {
	try {
		const value = BigInt(String(deviceId).trim());

		return Number(value & 0xFFFFFFFFn);
	} catch {
		return null;
	}
}

function platformForDeviceType(deviceType) {
	return PLATFORM_IDS.find(id => PLATFORMS[id].deviceType === deviceType) || null;
}

/** Platform from a User-Agent ("EVL EC ..." = Wii U, "CTR EC ..." = 3DS). */
function platformForUserAgent(userAgent) {
	if (!userAgent) {
		return null;
	}

	return PLATFORM_IDS.find(id => userAgent.startsWith(`${PLATFORMS[id].userAgentPrefix} `)) || null;
}

// Label that names the platform in a short hostname: ecs.wup.example.com, ecs.c.example.com
const PLATFORM_LABELS = { wup: 'wup', ctr: 'c' };

// Service names for short hostnames: "<name>.<anything>", e.g. ecs.example.com
const SHORT_HOSTS = {
	ecs: 'ecs',
	ias: 'ias',
	cas: 'cas',
	nus: 'nus',
	ccs: 'ccs',
	ccsCdn: 'ccs.cdn',
	nusCdn: 'nus.cdn',
	idbe: 'idbe',
	pushmore: 'pushmore',
	pushmo: 'pushmo'
};

/**
 * Service a short hostname names, whatever base domain follows: ecs.wup.example.com (Wii U),
 * ecs.c.example.com (3DS) or ecs.example.com (platform left open: null).
 * Returns { platform, kind, base } (base = the rest of the name) or null.
 */
function matchShortHost(hostname) {
	const host = String(hostname || '').toLowerCase();
	const [kind, prefix] = Object.entries(SHORT_HOSTS)
		.filter(entry => host.startsWith(`${entry[1]}.`))
		.sort((a, b) => b[1].length - a[1].length)[0] || [];

	if (!kind) {
		return null;
	}

	const rest = host.slice(prefix.length + 1);
	const platform = PLATFORM_IDS.find(id => rest.startsWith(`${PLATFORM_LABELS[id]}.`) && PLATFORMS[id].hosts[kind]) || null;

	return { platform, kind, base: platform ? rest.slice(PLATFORM_LABELS[platform].length + 1) : rest };
}

/** The short hostname of a service on a base domain (inverse of matchShortHost). */
function shortHost({ platform = null, kind, base }) {
	return [SHORT_HOSTS[kind], platform && PLATFORM_LABELS[platform], base].filter(Boolean).join('.');
}

/**
 * Match a hostname against the platform host prefixes.
 * Returns { platform, kind } where kind is a key of PLATFORMS[x].hosts, or null.
 */
function matchHost(hostname) {
	if (!hostname) {
		return null;
	}

	const host = hostname.toLowerCase();
	let best = null;

	for (const id of PLATFORM_IDS) {
		for (const [kind, prefix] of Object.entries(PLATFORMS[id].hosts)) {
			if ((host === prefix || host.startsWith(`${prefix}.`)) && (!best || prefix.length > best.prefix.length)) {
				best = { platform: id, kind, prefix };
			}
		}
	}

	return best ? { platform: best.platform, kind: best.kind } : null;
}

module.exports = {
	PLATFORMS,
	PLATFORM_IDS,
	CATEGORIES,
	SERVICES,
	HOST_KINDS,
	HOST_KIND_LABELS,
	hostKindsFor,
	SERVICE_PATHS,
	SERVICE_NAMES,
	getPlatform,
	isPlatform,
	normalizeTitleId,
	platformForTitleId,
	categoryForTitleId,
	baseTitleId,
	deviceTypeFromDeviceId,
	consoleIdFromDeviceId,
	platformForDeviceType,
	platformForUserAgent,
	matchHost,
	matchShortHost,
	shortHost
};
