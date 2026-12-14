// Pushmore automatic title delivery (Wii U), console-facing routes (any hostname):
//
//   GET /pushmore/r/<token>                       24-byte revision record (application/octet-stream)
//   GET /pushmo/d/<token>/<deviceRevision>        device delivery-task list (XML)
//   GET /pushmo/c/<countryListId>/<countryRevision>  country delivery-task list (XML)
//
// Firmware defaults (spec section 1): http://pushmore.wup.shop.nintendo.net for the
// revision record and https://pushmo.wup.shop.nintendo.net for the lists (the
// spelling really changes from pushmore to pushmo). Bodies are sent as raw bytes:
// a SOAP envelope, base64, JSON or a hex dump would change what NIM reads.
//
// The token is the console's 32-character lowercase hex ID-provider token; it is
// treated as an opaque key (other URL-safe shapes are accepted and logged).
// List IDs and revisions are unsigned 32-bit decimal numbers.
//
// Data, resolution and serialization live in src/services/pushmore.js. Every
// request is written to the pushmore_log table (shown on the Pushmore page).

const express = require('express');

function requestMeta(request, route) {
	return {
		route,
		method: request.method,
		path: request.originalUrl,
		ip: request.ip,
		user_agent: request.get('user-agent') || null,
		host: request.hostname || null
	};
}

function createPushmoreRouter(app) {
	const router = express.Router();
	const pushmore = () => app.services.pushmore;

	/** Log a request in pushmore_log and the console log. */
	const log = (meta, details) => {
		const entry = { ...meta, ...details };
		pushmore().log(entry);

		const where = entry.token ? ` token ${entry.token}` : '';
		const what = entry.revision !== undefined && entry.revision !== null ? ` list ${entry.list_id} rev ${entry.revision}` : '';
		const message = `[PUSHMORE] ${entry.method} ${entry.path} (${entry.route}${where}${what}) -> ${entry.http_status}${entry.note ? `: ${entry.note}` : ''}`;

		if (entry.http_status >= 400) {
			app.logger.warn(message);
		} else {
			app.logger.info(message);
		}
	};

	// Format inferred: lookup failures answer a plain 404 (NIM's recovery from a missing
	// server version has not been established; spec section 5).
	const notFound = (response, meta, note, extra = {}) => {
		response.status(404).set('Cache-Control', 'no-store').type('text/plain').send('Not found');
		log(meta, { http_status: 404, bytes: 0, note, ...extra });
	};

	/**
	 * Send raw bytes with an exact Content-Length (no transformation by Express).
	 * Format inferred: the MIME types are implementation choices (spec section 1 suggests
	 * application/octet-stream and application/xml; charset=utf-8).
	 */
	const sendBytes = (response, buffer, contentType) => {
		response.status(200);
		response.set({
			'Content-Type': contentType,
			'Content-Length': String(buffer.length),
			'Cache-Control': 'no-store'
		});
		response.end(buffer);
	};

	const later = fn => setImmediate(() => {
		try {
			fn();
		} catch (error) {
			app.logger.warn(`[PUSHMORE] Background task failed: ${error.message}`);
		}
	});

	// ---- Revision record ---------------------------------------------------------------

	router.get('/pushmore/r/:token', (request, response) => {
		const meta = requestMeta(request, 'revision');
		const token = request.params.token;
		const service = pushmore();

		if (!service.isEnabled()) {
			return notFound(response, meta, 'Pushmore is disabled (setting pushmore.enabled)', { token: String(token).slice(0, 256) });
		}

		if (!service.isSafeToken(token)) {
			return notFound(response, meta, 'rejected token (not URL-safe or longer than 128 characters)', { token: String(token).slice(0, 256) });
		}

		const notes = [];

		if (!service.isDocumentedToken(token)) {
			notes.push('token is not 32 lowercase hex digits (accepted as opaque)');
		}

		const poll = service.recordRevisionPoll(token, { ip: request.ip, userAgent: request.get('user-agent') });
		const { deviceList, countryList } = poll.resolution;

		if (poll.recorded) {
			notes.push('new console token recorded');
		}

		if (!poll.consoleRef) {
			notes.push('unknown token (not recorded: pushmore.recordUnknownConsoles is off)');
		}

		notes.push(`device ${deviceList.advertised ? `${deviceList.list_id}/${deviceList.revision} (${deviceList.source})` : `not advertised (${deviceList.reason})`}`);
		notes.push(`country ${countryList.advertised ? `${countryList.list_id}/${countryList.revision} (${countryList.source}${countryList.country ? ` ${countryList.country}` : ''})` : `not advertised (${countryList.reason})`}`);

		sendBytes(response, poll.record, 'application/octet-stream');

		log(meta, {
			http_status: 200,
			bytes: poll.record.length,
			token,
			list_id: deviceList.list_id,
			revision: deviceList.revision,
			console_ref: poll.consoleRef,
			list_ref: deviceList.list_ref,
			note: notes.join('; ')
		});

		// The ECS GetAccountStatus that belongs to this poll normally arrives after the
		// response, so linking is lazy and never delays the answer: after responding, look
		// for ECS requests from this IP around this poll (already logged ones) and around the
		// previous poll; the device-list GET, the next poll and the admin console list retry.
		if (poll.consoleRef) {
			later(() => {
				if (!service.tryAutoLink(poll.consoleRef) && poll.previous && poll.previous.ip) {
					service.tryAutoLink(poll.consoleRef, poll.previous);
				}
			});
		}
	});

	// ---- Device list --------------------------------------------------------------------

	router.get('/pushmo/d/:token/:revision', (request, response) => {
		const meta = requestMeta(request, 'device');
		const { token } = request.params;
		const service = pushmore();
		const revision = service.pathU32(request.params.revision);
		const base = { token: String(token).slice(0, 256), revision };

		if (!service.isEnabled()) {
			return notFound(response, meta, 'Pushmore is disabled (setting pushmore.enabled)', base);
		}

		if (!service.isSafeToken(token)) {
			return notFound(response, meta, 'rejected token (not URL-safe or longer than 128 characters)', base);
		}

		if (revision === null) {
			return notFound(response, meta, `revision "${String(request.params.revision).slice(0, 40)}" is not an unsigned 32-bit decimal number`, base);
		}

		const found = service.findDeviceSnapshot(token, revision);

		if (!found.snapshot) {
			service.recordDeviceGet(found.consoleRef, revision, 404);
			notFound(response, meta, `lookup failed: ${found.error}`, { ...base, console_ref: found.consoleRef });

			if (found.consoleRef) {
				later(() => service.tryAutoLink(found.consoleRef));
			}

			return;
		}

		const body = Buffer.from(found.snapshot.xml, 'utf8');
		sendBytes(response, body, 'application/xml; charset=utf-8');

		service.recordDeviceGet(found.consoleRef, revision, 200);
		log(meta, {
			...base,
			http_status: 200,
			bytes: body.length,
			list_id: found.snapshot.list_id,
			console_ref: found.consoleRef,
			list_ref: found.list.id,
			note: `${found.list.name}: ${found.snapshot.task_count} task(s)`
		});

		if (found.consoleRef) {
			later(() => service.tryAutoLink(found.consoleRef));
		}
	});

	// ---- Country list -------------------------------------------------------------------

	router.get('/pushmo/c/:listId/:revision', (request, response) => {
		const meta = requestMeta(request, 'country');
		const service = pushmore();
		const listId = service.pathU32(request.params.listId);
		const revision = service.pathU32(request.params.revision);
		const base = { list_id: listId, revision };

		if (!service.isEnabled()) {
			return notFound(response, meta, 'Pushmore is disabled (setting pushmore.enabled)', base);
		}

		if (listId === null || revision === null) {
			return notFound(response, meta, 'country list ID and revision must be unsigned 32-bit decimal numbers', base);
		}

		const found = service.findCountrySnapshot(listId, revision);

		if (!found.snapshot) {
			return notFound(response, meta, `lookup failed: ${found.error}`, { ...base, list_ref: found.list ? found.list.id : null });
		}

		const body = Buffer.from(found.snapshot.xml, 'utf8');
		sendBytes(response, body, 'application/xml; charset=utf-8');

		log(meta, {
			...base,
			http_status: 200,
			bytes: body.length,
			list_ref: found.list.id,
			note: `${found.list.name}: ${found.snapshot.task_count} task(s)`
		});
	});

	// ---- Anything else under /pushmore or /pushmo (logged for diagnosis) ------------------

	router.all(['/pushmore', '/pushmore/*', '/pushmo', '/pushmo/*'], (request, response) => {
		const meta = requestMeta(request, 'other');
		const allowed = request.method === 'GET' || request.method === 'HEAD';

		response.status(allowed ? 404 : 405).set('Cache-Control', 'no-store');

		if (!allowed) {
			response.set('Allow', 'GET');
		}

		response.type('text/plain').send(allowed ? 'Not found' : 'Method not allowed');
		log(meta, { http_status: allowed ? 404 : 405, bytes: 0, note: allowed ? 'unknown Pushmore path' : `${request.method} is not used by Pushmore` });
	});

	app.logger.info('[PUSHMORE] Revision record on /pushmore/r/<token>, lists on /pushmo/d/<token>/<rev> and /pushmo/c/<id>/<rev>');

	return router;
}

module.exports = {
	createPushmoreRouter
};
