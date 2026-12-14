// Web UI: a single-page admin app (./public) and its JSON API (./api).
//
// Mounted at config.webui.path (default /admin) on HTTPS-capable service names by default.
// An explicit hostnames list replaces that default for dedicated admin hosts.
//
//   GET  <prefix>/                 the app (index.html)
//   GET  <prefix>/static/...       JS/CSS (./public)
//   *    <prefix>/api/...          JSON API
//
// API modules: every .js file in ./api exports  register(router, app)  and is
// mounted behind authentication + CSRF checks. Page modules: every .js file in
// ./public/pages is listed by GET <prefix>/api/ui/pages and loaded by the app.

const fs = require('fs');
const path = require('path');
const express = require('express');
const { PLATFORMS } = require('../lib/platforms');
const { AdminAuth } = require('./auth');
const { createApiRouter, apiErrorHandler, HttpError, requireString } = require('./http');

const PUBLIC_DIR = path.join(__dirname, 'public');
const API_DIR = path.join(__dirname, 'api');

const SECURITY_HEADERS = {
	'Content-Security-Policy': [
		'default-src \'self\'',
		'script-src \'self\'',
		'style-src \'self\' \'unsafe-inline\'',
		'img-src \'self\' data: https: http:',
		'connect-src \'self\'',
		'object-src \'none\'',
		'base-uri \'none\'',
		'form-action \'self\'',
		'frame-ancestors \'none\''
	].join('; '),
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
	'Referrer-Policy': 'no-referrer',
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Cross-Origin-Resource-Policy': 'same-origin'
};

function listPages() {
	const dir = path.join(PUBLIC_DIR, 'pages');

	if (!fs.existsSync(dir)) {
		return [];
	}

	return fs.readdirSync(dir).filter(file => file.endsWith('.js')).sort();
}

function servesAdminHost(app, hostname) {
	const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
	const allowed = app.config.webui.hostnames || [];
	if (allowed.length) return allowed.some(name => name.toLowerCase().replace(/\.$/, '') === host);
	const domains = app.services.domains;
	const match = domains.match(host);
	if (!match || domains.getSchemes()[match.kind] !== 'https') return false;
	// Console routing also accepts arbitrary suffixes. Admin access uses registered
	// service names and the platform's actual original hostnames.
	return match.configured || PLATFORMS[match.platform].officialHosts[match.kind] === host;
}

function createWebUi(app) {
	const router = express.Router();
	const auth = new AdminAuth(app);
	app.auth = auth;

	auth.ensureInitialAdmin();

	router.use((request, response, next) => {
		if (!servesAdminHost(app, request.hostname)) {
			return response.sendStatus(404);
		}

		response.set(SECURITY_HEADERS);
		next();
	});

	// The app is served at "<prefix>/" so relative asset URLs resolve under the prefix
	router.get('/', (request, response, next) => {
		if (!request.originalUrl.split('?')[0].endsWith('/')) {
			return response.redirect(301, `${request.baseUrl}/`);
		}

		response.set('Cache-Control', 'no-store');
		response.sendFile(path.join(PUBLIC_DIR, 'index.html'), error => error && next(error));
	});

	router.use('/static', express.static(PUBLIC_DIR, {
		index: false,
		dotfiles: 'deny',
		fallthrough: false,
		setHeaders: response => response.set('Cache-Control', 'no-cache')
	}));

	// ---- API ---------------------------------------------------------------------
	const api = createApiRouter();

	api.use(express.json({ limit: '20mb' }));

	api.use((request, response, next) => {
		response.set('Cache-Control', 'no-store');
		next();
	});

	api.get('/auth/me', (request, response) => {
		const session = auth.getSession(request);

		if (!session) {
			return response.json({ authenticated: false });
		}

		response.json({
			authenticated: true,
			username: session.username,
			csrfToken: session.csrf_token
		});
	});

	api.post('/auth/login', (request, response) => {
		if (auth.isRateLimited(request.ip)) {
			throw new HttpError(429, 'Too many failed logins, try again in 15 minutes');
		}

		const username = requireString(request.body, 'username', { max: 64 });
		const password = requireString(request.body, 'password', { max: 1024 });
		const user = auth.authenticate(username, password);

		if (!user) {
			auth.recordFailure(request.ip);
			app.logger.warn(`[WEBUI] Failed login for "${username}" from ${request.ip}`);
			throw new HttpError(401, 'Invalid username or password');
		}

		const { token, csrfToken } = auth.createSession(user, request);
		auth.setCookie(response, token, request);
		app.logger.info(`[WEBUI] ${user.username} logged in from ${request.ip}`);

		response.json({ authenticated: true, username: user.username, csrfToken });
	});

	api.post('/auth/logout', (request, response) => {
		auth.destroySession(request);
		auth.clearCookie(response);
		response.json({ ok: true });
	});

	// Everything below requires a session and, for writes, the CSRF token
	api.use((request, response, next) => {
		const session = auth.getSession(request);

		if (!session) {
			throw new HttpError(401, 'Not logged in');
		}

		if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.get('x-csrf-token') !== session.csrf_token) {
			throw new HttpError(403, 'Missing or invalid CSRF token');
		}

		request.admin = session;
		next();
	});

	api.get('/ui/pages', (request, response) => {
		response.json({ pages: listPages() });
	});

	if (fs.existsSync(API_DIR)) {
		for (const file of fs.readdirSync(API_DIR).filter(name => name.endsWith('.js')).sort()) {
			const register = require(path.join(API_DIR, file));

			if (typeof register !== 'function') {
				throw new Error(`webui/api/${file} must export register(router, app)`);
			}

			register(api, app);
		}
	}

	api.use((request, response) => {
		response.status(404).json({ error: 'Unknown API endpoint' });
	});

	api.use(apiErrorHandler(app));

	router.use('/api', api);

	return router;
}

module.exports = {
	servesAdminHost,
	createWebUi
};
