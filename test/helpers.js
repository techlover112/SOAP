// Shared test helpers.
//
//   const t = await startTestApp();        // temp titles/data dirs, in-memory DB, random port
//   const res = await t.soap('ecs', 'GetAccountStatus', { DeviceId: '...' }, { platform: 'wup' });
//   res.status, res.xml, res.body (parsed <XResponse> element, namespace-stripped, values as strings)
//   const admin = await t.admin();          // logged-in web UI client
//   await admin.get('titles'); await admin.post('titles', {...}); await admin.put('cdn/file', buffer, { query })
//   await t.close();
//
// Synthetic binary fixtures (no real Nintendo data):
//   makeTicket({ ticketId, titleId, consoleId, accountId, titleVersion })
//   makeTmd({ titleId, version, contents: [{ id, index, type, size }] })

const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { XMLParser } = require('fast-xml-parser');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');

const silentLogger = {
	info() {},
	warn() {},
	error() {},
	success() {}
};

const responseParser = new XMLParser({
	ignoreAttributes: true,
	removeNSPrefix: true,
	parseTagValue: false,
	trimValues: true
});

const DEVICE_IDS = {
	// device_id | (device_type << 32)
	wup: String((5n << 32n) | 0x12345678n),
	ctr: String((4n << 32n) | 0x0ABCDEF0n)
};

const USER_AGENTS = {
	wup: { ec: 'EVL EC 040800 Sep 18 2012 20:20:02', nup: 'EVL NUP 040800 Sep 18 2012 20:20:02' },
	ctr: { ec: 'CTR EC 040600 Mar 14 2012 13:32:39', nup: 'CTR NUP 040600 Mar 14 2012 13:32:39' }
};

const HOSTS = {
	wup: { ecs: 'ecs.wup.shop.nintendo.net', ias: 'ias.wup.shop.nintendo.net', cas: 'cas.wup.shop.nintendo.net', nus: 'nus.wup.shop.nintendo.net', ccs: 'ccs.wup.shop.nintendo.net' },
	ctr: { ecs: 'ecs.c.shop.nintendowifi.net', ias: 'ias.c.shop.nintendowifi.net', cas: 'cas.c.shop.nintendowifi.net', nus: 'nus.c.shop.nintendowifi.net', ccs: 'ccs.c.shop.nintendowifi.net' }
};

const SERVICE_PATHS = {
	ecs: '/ecs/services/ECommerceSOAP',
	ias: '/ias/services/IdentityAuthenticationSOAP',
	cas: '/cas/services/CatalogingSOAP',
	nus: '/nus/services/NetUpdateSOAP'
};

function escapeXml(text) {
	return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Render request fields as prefixed elements. Values: string/number (text),
 * array (repeated element), object (nested elements), null (empty element).
 */
function fieldsXml(prefix, fields) {
	let out = '';

	for (const [name, value] of Object.entries(fields)) {
		const items = Array.isArray(value) ? value : [value];

		for (const item of items) {
			if (item === undefined) {
				continue;
			}

			if (item !== null && typeof item === 'object') {
				out += `<${prefix}:${name}>${fieldsXml(prefix, item)}</${prefix}:${name}>`;
			} else {
				out += `<${prefix}:${name}>${item === null ? '' : escapeXml(item)}</${prefix}:${name}>`;
			}
		}
	}

	return out;
}

/** Build a SOAP request envelope exactly like a console does. */
function buildSoapRequest(service, action, fields = {}, { platform = 'wup' } = {}) {
	const version = service === 'nus' ? '1.0' : '2.0';
	const deviceId = fields.DeviceId !== undefined ? fields.DeviceId : DEVICE_IDS[platform];
	const all = {
		Version: version,
		DeviceId: deviceId,
		MessageId: `EC-${deviceId}-${Math.floor(Math.random() * 1e9)}`,
		...fields
	};

	return '<?xml version="1.0" encoding="UTF-8"?>\n'
		+ '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" '
		+ 'xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" '
		+ 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
		+ 'xmlns:xsd="http://www.w3.org/2001/XMLSchema" '
		+ `xmlns:${service}="urn:${service}.wsapi.broadon.com">`
		+ '<SOAP-ENV:Body>'
		+ `<${service}:${action} xsi:type="${service}:${action}RequestType">`
		+ fieldsXml(service, all)
		+ `</${service}:${action}>`
		+ '</SOAP-ENV:Body>'
		+ '</SOAP-ENV:Envelope>';
}

/** Parse a SOAP response; returns the <XResponse> element's content (or the Fault). */
function parseSoapResponse(xml, action) {
	const document = responseParser.parse(xml);
	const body = document.Envelope && document.Envelope.Body;

	if (!body) {
		return null;
	}

	return body[`${action}Response`] || body.Fault || body;
}

function tmpDir(prefix) {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Synthetic version-1 ticket with an RSA-2048 signature block (zeroed). */
function makeTicket({ ticketId = '1234567890123', titleId = '0005000010101A00', consoleId = 0x12345678, accountId = 0, titleVersion = 0, appendCerts = false, contentIndexes = null } = {}) {
	const o = 0x140;
	const contentIndexSize = 0xAC;
	const buffer = Buffer.alloc(o + 0x164 + contentIndexSize);

	buffer.writeUInt32BE(0x00010004, 0);
	buffer.write('Root-CA00000003-XS0000000c', o, 'latin1');
	buffer.writeUInt8(1, o + 0x7C);
	buffer.writeBigUInt64BE(BigInt(ticketId), o + 0x90);
	buffer.writeUInt32BE(consoleId >>> 0, o + 0x98);
	Buffer.from(titleId, 'hex').copy(buffer, o + 0x9C);
	buffer.writeUInt16BE(titleVersion, o + 0xA6);
	buffer.writeUInt32BE(accountId >>> 0, o + 0xDC);
	// content index header: 0x0001, 0x0014, total size
	buffer.writeUInt16BE(1, o + 0x164);
	buffer.writeUInt16BE(0x14, o + 0x166);
	buffer.writeUInt32BE(contentIndexSize, o + 0x168);

	// Content rights (DLC): one type 3 section with one record, first index 0, lowest bit first
	if (contentIndexes) {
		const start = o + 0x164;
		buffer.writeUInt32BE(0x14, start + 8);
		buffer.writeUInt16BE(1, start + 12);
		buffer.writeUInt16BE(0x14, start + 14);
		buffer.writeUInt32BE(0x28, start + 0x14);
		buffer.writeUInt32BE(1, start + 0x18);
		buffer.writeUInt32BE(0x84, start + 0x1C);
		buffer.writeUInt32BE(0x84, start + 0x20);
		buffer.writeUInt16BE(3, start + 0x24);

		for (const index of contentIndexes) {
			buffer[start + 0x2C + (index >> 3)] |= 1 << (index & 7);
		}
	}

	return appendCerts ? Buffer.concat([buffer, Buffer.alloc(0x700, 0xCC)]) : buffer;
}

/** Synthetic version-1 TMD with an RSA-2048 signature block (zeroed). */
function makeTmd({ titleId = '0005000010101A00', version = 0, contents = [{ id: 0, index: 0, type: 0x2001, size: 16 }] } = {}) {
	const o = 0x140;
	const buffer = Buffer.alloc(o + 0x9C4 + contents.length * 0x30);

	buffer.writeUInt32BE(0x00010004, 0);
	buffer.write('Root-CA00000003-CP0000000b', o, 'latin1');
	buffer.writeUInt8(1, o + 0x40);
	Buffer.from(titleId, 'hex').copy(buffer, o + 0x4C);
	buffer.writeUInt16BE(version, o + 0x9C);
	buffer.writeUInt16BE(contents.length, o + 0x9E);

	contents.forEach((content, i) => {
		const r = o + 0x9C4 + i * 0x30;
		buffer.writeUInt32BE(content.id, r);
		buffer.writeUInt16BE(content.index !== undefined ? content.index : i, r + 4);
		buffer.writeUInt16BE(content.type !== undefined ? content.type : 0x2001, r + 6);
		buffer.writeBigUInt64BE(BigInt(content.size || 0), r + 8);
	});

	return buffer;
}

/**
 * Start an app on a random port with temporary directories.
 * @param {object} [options] { config: overrides, adminPassword }
 */
async function startTestApp(options = {}) {
	const titlesDir = tmpDir('soap-titles-');
	const dataDir = tmpDir('soap-data-');
	const adminPassword = options.adminPassword || 'test-password-123';

	const config = loadConfig({
		file: path.join(dataDir, 'missing-config.json'),
		env: {},
		overrides: {
			paths: { titles: titlesDir, data: dataDir },
			admin: { username: 'admin', password: adminPassword },
			...(options.config || {})
		}
	});

	const app = createApp({ config, databaseFile: ':memory:', logger: silentLogger, requestLog: false });

	// Most tests assert the real ticket IDs inside the files, i.e. the ecs.sequentialTicketIds = off
	// behaviour. The setting ships on (see its definition); a test opts into that with
	// startTestApp({ sequentialTicketIds: true }).
	app.settings.set('ecs.sequentialTicketIds', Boolean(options.sequentialTicketIds));

	const server = await new Promise(resolve => {
		const listener = app.express.listen(0, '127.0.0.1', () => resolve(listener));
	});
	const base = `http://127.0.0.1:${server.address().port}`;

	/**
	 * HTTP request with an explicit Host header. (Node's fetch silently replaces Host,
	 * so host-based routing must be tested with the http module.)
	 * Resolves { status, headers: { get(name) }, body: Buffer }.
	 */
	function request(method, requestPath, { headers = {}, body } = {}) {
		return new Promise((resolve, reject) => {
			const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: requestPath, headers }, res => {
				const chunks = [];
				res.on('data', chunk => chunks.push(chunk));
				res.on('end', () => resolve({
					status: res.statusCode,
					headers: { get: name => res.headers[String(name).toLowerCase()] ?? null, raw: res.headers },
					body: Buffer.concat(chunks)
				}));
				res.on('error', reject);
			});

			req.on('error', reject);
			req.end(body);
		});
	}

	async function soap(service, action, fields = {}, { platform = 'wup', host, userAgent, headers = {} } = {}) {
		const xml = buildSoapRequest(service, action, fields, { platform });
		const response = await request('POST', SERVICE_PATHS[service], {
			headers: {
				'Content-Type': 'text/xml; charset=utf-8',
				SOAPAction: `urn:${service}.wsapi.broadon.com/${action}`,
				Host: host || HOSTS[platform][service],
				'User-Agent': userAgent || USER_AGENTS[platform][service === 'nus' ? 'nup' : 'ec'],
				...headers
			},
			body: xml
		});
		const text = response.body.toString('utf8');

		return {
			status: response.status,
			xml: text,
			body: parseSoapResponse(text, action),
			request: xml
		};
	}

	async function cdn(platform, titleId, file, { host } = {}) {
		return request('GET', `/ccs/download/${titleId}/${file}`, {
			headers: { Host: host || HOSTS[platform].ccs }
		});
	}

	async function admin({ username = 'admin', password = adminPassword } = {}) {
		const prefix = config.webui.path;
		const login = await fetch(`${base}${prefix}/api/auth/login`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username, password })
		});

		if (!login.ok) {
			throw new Error(`Admin login failed: ${login.status} ${await login.text()}`);
		}

		const cookie = login.headers.get('set-cookie').split(';')[0];
		const { csrfToken } = await login.json();

		const call = async (method, apiPath, body, { query, raw = false, headers = {} } = {}) => {
			const url = new URL(`${base}${prefix}/api/${apiPath.replace(/^\/+/, '')}`);

			for (const [key, value] of Object.entries(query || {})) {
				url.searchParams.set(key, value);
			}

			const init = { method, headers: { Cookie: cookie, ...headers } };

			if (method !== 'GET') {
				init.headers['X-CSRF-Token'] = csrfToken;
			}

			if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
				init.headers['Content-Type'] = 'application/octet-stream';
				init.body = body;
			} else if (body !== undefined) {
				init.headers['Content-Type'] = 'application/json';
				init.body = JSON.stringify(body);
			}

			const response = await fetch(url, init);

			if (raw) {
				return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
			}

			const text = await response.text();
			let data = null;

			try {
				data = text ? JSON.parse(text) : null;
			} catch {
				data = text;
			}

			return { status: response.status, data, headers: response.headers };
		};

		return {
			cookie,
			csrfToken,
			get: (apiPath, options) => call('GET', apiPath, undefined, options),
			post: (apiPath, body, options) => call('POST', apiPath, body === undefined ? {} : body, options),
			put: (apiPath, body, options) => call('PUT', apiPath, body === undefined ? {} : body, options),
			patch: (apiPath, body, options) => call('PATCH', apiPath, body === undefined ? {} : body, options),
			del: (apiPath, options) => call('DELETE', apiPath, undefined, options),
			call
		};
	}

	async function close() {
		await new Promise(resolve => server.close(resolve));
		app.db.close();
		fs.rmSync(titlesDir, { recursive: true, force: true });
		fs.rmSync(dataDir, { recursive: true, force: true });
	}

	return { app, base, server, titlesDir, dataDir, config, soap, cdn, admin, close, request, fetch: (p, init) => fetch(base + p, init) };
}

module.exports = {
	startTestApp,
	buildSoapRequest,
	parseSoapResponse,
	makeTicket,
	makeTmd,
	DEVICE_IDS,
	USER_AGENTS,
	HOSTS,
	silentLogger
};
