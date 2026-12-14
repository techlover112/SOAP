// Outbound HTTP(S) requests to Nintendo's servers (CDN downloader, IDBE mirror).
//
// - TLS verification always stays on. Nintendo's hosts use certificates from
//   Nintendo's own roots ("Nintendo CA - G3", "Nintendo Class 2 CA - G3"), so
//   those public roots are added to the normal trusted CAs (upstream.trustNintendoCa).
// - Proxies from the standard environment variables are honoured
//   (HTTPS_PROXY / HTTP_PROXY / NO_PROXY), via CONNECT for https URLs.
// - An optional client certificate (PEM file containing the certificate and its
//   private key) can be configured for upstreams that require one
//   (setting upstream.clientCertFile, a path relative to the data folder). Verified
//   Dec 2026: the IDBE hosts need none; ccs.wup.shop.nintendo.net (https) requires one.

const fs = require('fs');
const net = require('net');
const tls = require('tls');
const path = require('path');
const http = require('http');
const https = require('https');
const settingsModule = require('../database/settings');
const { NINTENDO_CLASS2_CA_G3, NINTENDO_ROOTS } = require('./nintendo-ca');

settingsModule.define('upstream.trustNintendoCa', {
	group: 'Upstream',
	default: true,
	description: 'Trust Nintendo\'s public root certificates (Nintendo CA - G3, Nintendo Class 2 CA - G3) for downloads from Nintendo\'s servers, whose certificates they sign. Verification stays on either way.'
});

settingsModule.define('upstream.clientCertFile', {
	group: 'Upstream',
	default: '',
	description: 'Optional client certificate for upstream HTTPS (a PEM file with the certificate and private key), as a path relative to the data folder. Leave empty unless an upstream requires mutual TLS.'
});

settingsModule.define('upstream.userAgent', {
	group: 'Upstream',
	default: 'SOAP-server-mirror/1.0',
	description: 'User-Agent sent to upstream servers.'
});

class UpstreamError extends Error {
	constructor(message, status) {
		super(message);
		this.status = status;
	}
}

function defaultCaList() {
	// tls.getCACertificates('default') includes NODE_EXTRA_CA_CERTS (Node 22.15+); fall back to the bundled roots
	if (typeof tls.getCACertificates === 'function') {
		return tls.getCACertificates('default');
	}

	const list = [...tls.rootCertificates];

	if (process.env.NODE_EXTRA_CA_CERTS) {
		try {
			list.push(fs.readFileSync(process.env.NODE_EXTRA_CA_CERTS, 'utf8'));
		} catch {
			// ignore unreadable extra CA file
		}
	}

	return list;
}

function noProxyMatches(hostname) {
	const value = process.env.NO_PROXY || process.env.no_proxy || '';

	return value.split(',').map(entry => entry.trim().toLowerCase()).filter(Boolean).some(entry => {
		if (entry === '*') {
			return true;
		}

		const bare = entry.replace(/^\*?\./, '');

		return hostname === bare || hostname.endsWith(`.${bare}`);
	});
}

function proxyFor(url) {
	if (noProxyMatches(url.hostname.toLowerCase())) {
		return null;
	}

	const value = url.protocol === 'https:'
		? process.env.HTTPS_PROXY || process.env.https_proxy
		: process.env.HTTP_PROXY || process.env.http_proxy;

	if (!value) {
		return null;
	}

	try {
		return new URL(value);
	} catch {
		return null;
	}
}

/** Open a CONNECT tunnel through an HTTP proxy. Resolves with the raw socket. */
function connectTunnel(proxy, host, port, timeoutMs) {
	return new Promise((resolve, reject) => {
		const request = http.request({
			host: proxy.hostname,
			port: proxy.port || 80,
			method: 'CONNECT',
			path: `${host}:${port}`,
			headers: { Host: `${host}:${port}` },
			timeout: timeoutMs
		});

		request.once('connect', (response, socket) => {
			if (response.statusCode !== 200) {
				socket.destroy();
				reject(new UpstreamError(`Proxy refused the connection to ${host} (${response.statusCode})`, 502));
				return;
			}

			// The TLS socket layered on top reports errors to the request; keep the raw socket from crashing the process
			socket.on('error', () => {});
			resolve(socket);
		});
		request.once('timeout', () => request.destroy(new UpstreamError(`Proxy connection to ${host} timed out`, 504)));
		request.once('error', reject);
		request.end();
	});
}

/**
 * Build TLS options for a request.
 * @param {object} app shared app (settings + config) or null
 */
function tlsOptions(app, extraCa = null) {
	const options = {};
	const trustNintendo = app ? app.settings.get('upstream.trustNintendoCa') : true;
	const extra = Array.isArray(extraCa) ? extraCa.filter(Boolean) : [];

	if (trustNintendo || extra.length) {
		options.ca = [...defaultCaList(), ...(trustNintendo ? NINTENDO_ROOTS : []), ...extra];
	}

	const certFile = app ? String(app.settings.get('upstream.clientCertFile') || '').trim() : '';

	if (certFile) {
		const dataDir = path.resolve(app.config.paths.data);
		const file = path.resolve(dataDir, certFile);

		if (file !== dataDir && !file.startsWith(dataDir + path.sep)) {
			throw new UpstreamError('upstream.clientCertFile must be inside the data folder', 400);
		}

		const pem = fs.readFileSync(file, 'utf8');
		options.cert = pem;
		options.key = pem;
	}

	return options;
}

/**
 * Perform a GET request. Resolves with the response stream once headers arrive.
 * Follows up to 5 redirects. Rejects on network errors and timeouts.
 * @param {object|null} app shared app (for settings); null uses defaults
 * @param {string} urlText absolute http(s) URL
 * @param {object} [options] { timeoutMs = 30000, signal, headers, extraCa: [PEM...] }
 */
async function get(app, urlText, options = {}, redirects = 0) {
	const url = new URL(urlText);

	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new UpstreamError(`Unsupported URL scheme ${url.protocol}`, 400);
	}

	const timeoutMs = options.timeoutMs || 30000;
	const headers = {
		'User-Agent': app ? app.settings.get('upstream.userAgent') : 'SOAP-server-mirror/1.0',
		Accept: '*/*',
		...(options.headers || {})
	};
	const proxy = proxyFor(url);
	const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
	let requestOptions;

	if (url.protocol === 'https:') {
		const tlsExtra = tlsOptions(app, options.extraCa);
		requestOptions = {
			host: url.hostname,
			port,
			path: `${url.pathname}${url.search}`,
			method: 'GET',
			headers,
			servername: net.isIP(url.hostname) ? undefined : url.hostname,
			...tlsExtra
		};

		if (proxy) {
			const socket = await connectTunnel(proxy, url.hostname, port, timeoutMs);
			// No agent: Node then uses createConnection for this request's socket
			requestOptions.createConnection = () => tls.connect({
				socket,
				servername: requestOptions.servername,
				ca: tlsExtra.ca,
				cert: tlsExtra.cert,
				key: tlsExtra.key
			});
		}
	} else if (proxy) {
		requestOptions = {
			host: proxy.hostname,
			port: Number(proxy.port) || 80,
			path: url.toString(),
			method: 'GET',
			headers: { ...headers, Host: url.host }
		};
	} else {
		requestOptions = { host: url.hostname, port, path: `${url.pathname}${url.search}`, method: 'GET', headers };
	}

	const transport = url.protocol === 'https:' ? https : http;

	const response = await new Promise((resolve, reject) => {
		const request = transport.request(requestOptions, resolve);
		const onAbort = () => request.destroy(new UpstreamError('Request cancelled', 499));

		request.setTimeout(timeoutMs, () => request.destroy(new UpstreamError(`Request to ${url.host} timed out`, 504)));
		request.once('error', reject);

		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
			} else {
				options.signal.addEventListener('abort', onAbort, { once: true });
				request.once('close', () => options.signal.removeEventListener('abort', onAbort));
			}
		}

		request.end();
	});

	if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
		response.resume();

		if (redirects >= 5) {
			throw new UpstreamError('Too many redirects', 502);
		}

		return get(app, new URL(response.headers.location, url).toString(), options, redirects + 1);
	}

	return response;
}

/**
 * GET a URL into memory. Resolves with { status, headers, body }.
 * Rejects when the body exceeds maxBytes (default 32 MiB).
 */
async function getBuffer(app, urlText, options = {}) {
	const response = await get(app, urlText, options);
	const maxBytes = options.maxBytes || 32 * 1024 * 1024;
	const chunks = [];
	let size = 0;

	await new Promise((resolve, reject) => {
		let failure = null;

		response.on('data', chunk => {
			size += chunk.length;

			if (size > maxBytes && !failure) {
				failure = new UpstreamError('Upstream response is too large', 502);
				reject(failure);
				response.destroy();
				return;
			}

			chunks.push(chunk);
		});
		response.once('end', resolve);
		response.once('error', error => reject(failure || error));
		response.once('aborted', () => reject(failure || new UpstreamError('Upstream connection closed early', 502)));
	});

	return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) };
}

/**
 * GET a URL into a file (written to "<file>.part", renamed on success).
 * Resolves with { status, size }; non-200 answers reject with UpstreamError (status set).
 * @param {object} [options] { timeoutMs, signal, onProgress(bytes, total) }
 */
async function downloadToFile(app, urlText, file, options = {}) {
	const response = await get(app, urlText, options);

	if (response.statusCode !== 200) {
		response.resume();
		throw new UpstreamError(`${urlText} answered HTTP ${response.statusCode}`, response.statusCode);
	}

	const total = Number(response.headers['content-length']) || null;
	const partial = `${file}.part`;
	let size = 0;

	await new Promise((resolve, reject) => {
		const output = fs.createWriteStream(partial);
		const fail = error => {
			output.destroy();
			fs.rm(partial, { force: true }, () => reject(error));
		};

		response.on('data', chunk => {
			size += chunk.length;

			if (options.onProgress) {
				options.onProgress(size, total);
			}
		});
		response.once('error', fail);
		response.once('aborted', () => fail(new UpstreamError('Upstream connection closed early', 502)));
		output.once('error', fail);
		output.once('finish', resolve);
		response.pipe(output);
	});

	if (total !== null && size !== total) {
		fs.rmSync(partial, { force: true });
		throw new UpstreamError(`Incomplete download from ${urlText} (${size} of ${total} bytes)`, 502);
	}

	fs.renameSync(partial, file);

	return { status: response.statusCode, size };
}

module.exports = {
	UpstreamError,
	get,
	getBuffer,
	downloadToFile,
	tlsOptions,
	NINTENDO_CLASS2_CA_G3
};
