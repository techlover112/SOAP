// Runtime configuration.
//
// Values come from (lowest to highest priority):
//   1. the defaults below
//   2. src/config.json (optional; see src/example.config.json)
//   3. environment variables (handy for Docker)
//
// Everything that can change at runtime (service URLs, standby mode, prices...)
// lives in the database instead and is edited from the web UI.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
	http: {
		port: 80,
		// Set to true (or a hop count / subnet list) when running behind a reverse proxy
		trustProxy: false
	},
	paths: {
		// Raw CDN content (title.tmd, title.tik, *.app, *.h3, cetk...)
		titles: 'titles',
		// SQLite database and other runtime state
		data: 'data'
	},
	webui: {
		enabled: true,
		// URL prefix for the admin UI
		path: '/admin',
		// Optional list of hostnames the admin UI answers on. Empty = configured or original HTTPS-capable service names.
		hostnames: [],
		// How long an admin login stays valid
		sessionHours: 12,
		// Largest single file accepted by the raw CDN uploader, in bytes (0 = unlimited)
		maxUploadBytes: 0
	},
	admin: {
		// Initial admin account, created on first start if no admin exists yet.
		// When no password is given, a random one is generated and printed to the log once.
		username: 'admin',
		password: ''
	},
	soap: {
		// Largest SOAP request body accepted, in bytes
		maxBodyBytes: 1024 * 1024
	}
};

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
	const out = { ...base };

	for (const [key, value] of Object.entries(override || {})) {
		if (isPlainObject(value) && isPlainObject(base[key])) {
			out[key] = deepMerge(base[key], value);
		} else if (value !== undefined) {
			out[key] = value;
		}
	}

	return out;
}

function readConfigFile(file) {
	if (!fs.existsSync(file)) {
		return {};
	}

	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function fromEnv(env) {
	const out = {};
	const set = (section, key, value) => {
		if (value === undefined || value === '') {
			return;
		}

		out[section] = out[section] || {};
		out[section][key] = value;
	};

	set('http', 'port', env.SOAP_PORT !== undefined && env.SOAP_PORT !== '' ? Number(env.SOAP_PORT) : undefined);

	if (env.SOAP_TRUST_PROXY !== undefined && env.SOAP_TRUST_PROXY !== '') {
		const raw = env.SOAP_TRUST_PROXY;
		let value = raw;

		if (raw === 'true') {
			value = true;
		} else if (raw === 'false') {
			value = false;
		} else if (/^\d+$/.test(raw)) {
			value = Number(raw);
		}

		set('http', 'trustProxy', value);
	}

	set('paths', 'titles', env.SOAP_TITLES_DIR);
	set('paths', 'data', env.SOAP_DATA_DIR);
	set('webui', 'path', env.SOAP_WEBUI_PATH);

	if (env.SOAP_WEBUI_ENABLED !== undefined && env.SOAP_WEBUI_ENABLED !== '') {
		set('webui', 'enabled', env.SOAP_WEBUI_ENABLED !== 'false' && env.SOAP_WEBUI_ENABLED !== '0');
	}

	if (env.SOAP_WEBUI_HOSTNAMES) {
		set('webui', 'hostnames', env.SOAP_WEBUI_HOSTNAMES.split(',').map(host => host.trim()).filter(Boolean));
	}

	set('admin', 'username', env.SOAP_ADMIN_USERNAME);
	set('admin', 'password', env.SOAP_ADMIN_PASSWORD);

	return out;
}

/**
 * Build a config object.
 * @param {object} [options]
 * @param {string} [options.file] config.json path (defaults to src/config.json)
 * @param {object} [options.env] environment (defaults to process.env)
 * @param {object} [options.overrides] extra values (used by tests)
 */
function loadConfig(options = {}) {
	const file = options.file || path.join(__dirname, 'config.json');
	const env = options.env || process.env;

	let config = deepMerge(DEFAULTS, readConfigFile(file));
	config = deepMerge(config, fromEnv(env));
	config = deepMerge(config, options.overrides || {});

	// Resolve directories relative to the repository root
	config.paths = {
		...config.paths,
		titles: path.resolve(ROOT, config.paths.titles),
		data: path.resolve(ROOT, config.paths.data)
	};

	// Normalise the admin UI prefix: leading slash, no trailing slash
	let prefix = String(config.webui.path || '/admin').trim();

	if (!prefix.startsWith('/')) {
		prefix = `/${prefix}`;
	}

	config.webui.path = prefix.replace(/\/+$/, '') || '/admin';

	return config;
}

module.exports = {
	ROOT,
	DEFAULTS,
	loadConfig,
	deepMerge
};
