// SOAP endpoint: turns a POSTed envelope into a call to a handler module and
// wraps the handler's result in the common BroadOn response envelope.
//
// Handler modules (src/soap/handlers/<service>.js) export:
//   {
//     service: 'ecs',
//     standbyField: true,              // emit <ServiceStandbyMode> after <ErrorCode> (default: true except nus)
//     actions: {
//       async GetAccountStatus(ctx) { return { AccountId: '...', TIV: [...] }; }
//     }
//   }
// A handler returns an object whose keys become response elements, in order
// (see ./xml.js for value rules), or throws ctx.fail(code, message[, fields]).

const crypto = require('crypto');
const { childrenXml, escapeText } = require('./xml');
const { readBody, parseEnvelope, serviceFromHeader, textOf, SoapParseError } = require('./request');
const { SoapError } = require('./errors');
const settingsModule = require('../database/settings');
const {
	matchHost,
	deviceTypeFromDeviceId,
	platformForDeviceType,
	platformForUserAgent,
	isPlatform,
	SERVICE_NAMES
} = require('../lib/platforms');

const RESPONSE_NAMESPACES = 'xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';

for (const service of Object.keys(SERVICE_NAMES)) {
	settingsModule.define(`${service}.standbyMode`, {
		group: service.toUpperCase(),
		default: false,
		description: `Report ${SERVICE_NAMES[service]} as being in maintenance (ServiceStandbyMode = true) to every console.`
	});
}

settingsModule.define('soap.defaultPlatform', {
	group: 'SOAP',
	default: 'wup',
	options: ['wup', 'ctr'],
	description: 'Platform assumed when a request\'s hostname, DeviceId and User-Agent do not identify the console.'
});

settingsModule.define('soap.logRetention', {
	group: 'SOAP',
	default: 5000,
	description: 'Number of SOAP requests kept in the request log (0 disables the log).'
});

settingsModule.define('soap.logBodies', {
	group: 'SOAP',
	default: true,
	description: 'Store request and response XML in the request log.'
});

const MAX_LOGGED_XML = 64 * 1024;

/**
 * Mask the text of sensitive request elements (any namespace prefix) before
 * the XML is written to the request log. Handler modules list them in
 * redactRequestElements, e.g. ['NewPassword'].
 */
function redactXml(xml, names) {
	if (!xml || !names || !names.length) {
		return xml;
	}

	let out = xml;

	for (const name of names) {
		const pattern = new RegExp(`(<(?:[A-Za-z0-9_]+:)?${name}(?:\\s[^>]*)?>)[^<]*(</(?:[A-Za-z0-9_]+:)?${name}>)`, 'g');
		out = out.replace(pattern, '$1[redacted]$2');
	}

	return out;
}

/** Work out which console platform a request comes from. */
function resolvePlatform(request, fields, settings, services) {
	const host = services && services.domains ? services.domains.match(request.hostname) : matchHost(request.hostname);

	if (host && host.platform) {
		return host.platform;
	}

	const deviceType = deviceTypeFromDeviceId(textOf(fields.DeviceId));
	const byDevice = platformForDeviceType(deviceType);

	if (byDevice) {
		return byDevice;
	}

	const byAgent = platformForUserAgent(request.get('user-agent'));

	if (byAgent) {
		return byAgent;
	}

	const fallback = settings.get('soap.defaultPlatform');

	return isPlatform(fallback) ? fallback : 'wup';
}

class SoapContext {
	constructor({ app, request, service, platform, action, fields }) {
		this.app = app;
		this.db = app.db;
		this.settings = app.settings;
		this.services = app.services;
		this.titles = app.titles;
		this.config = app.config;
		this.logger = app.logger;
		this.request = request;
		this.service = service;
		this.platform = platform;
		this.action = action;
		this.fields = fields;
		this.ip = request.ip;
		this.userAgent = request.get('user-agent') || '';
		this.version = this.get('Version') || (service === 'nus' ? '1.0' : '2.0');
		this.deviceId = this.get('DeviceId') || '';
		this.messageId = this.get('MessageId') || '';
		// Handlers may set this to override the logged account
		this.accountId = this.get('AccountId') || null;
		this.cache = new Map();
	}

	/** True when the request contains the element (even if empty). */
	has(name) {
		return Object.prototype.hasOwnProperty.call(this.fields, name);
	}

	/** First value of a request element as a string, or fallback. */
	get(name, fallback = undefined) {
		const value = this.fields[name];
		const first = Array.isArray(value) ? value[0] : value;
		const text = textOf(first);

		return text === undefined ? fallback : text;
	}

	/** Every value of a (possibly repeated) element, as strings. */
	getAll(name) {
		const value = this.fields[name];

		if (value === undefined || value === null) {
			return [];
		}

		return (Array.isArray(value) ? value : [value]).map(textOf).filter(text => text !== undefined);
	}

	/** Every value of a (possibly repeated) element, as parsed objects (for nested structures). */
	getObjects(name) {
		const value = this.fields[name];

		if (value === undefined || value === null) {
			return [];
		}

		return (Array.isArray(value) ? value : [value]).map(item => (typeof item === 'object' ? item : { '#text': item }));
	}

	/** Integer value of an element, or fallback when missing/invalid. */
	getInt(name, fallback = undefined) {
		const text = this.get(name);

		if (text === undefined || text === '' || !/^-?\d+$/.test(text)) {
			return fallback;
		}

		return Number(text);
	}

	/** Throw a SOAP-level error (non-zero ErrorCode + ErrorMessage), optionally with extra response fields. */
	fail(code, message, fields) {
		throw new SoapError(code, message, fields);
	}

	/** Memoise a value for the lifetime of this request (e.g. the device row). */
	memo(key, compute) {
		if (!this.cache.has(key)) {
			this.cache.set(key, compute());
		}

		return this.cache.get(key);
	}
}

function buildResponse({ service, action, ctx, errorCode, errorMessage, standby, standbyField, body }) {
	const header = {
		Version: ctx.version,
		DeviceId: ctx.deviceId,
		MessageId: ctx.messageId,
		TimeStamp: Date.now(),
		ErrorCode: errorCode
	};

	if (errorCode !== 0 && errorMessage) {
		header.ErrorMessage = errorMessage;
	}

	if (standbyField) {
		header.ServiceStandbyMode = standby;
	}

	const inner = childrenXml(header) + (typeof body === 'string' ? body : childrenXml(body || {}));

	return `<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope ${RESPONSE_NAMESPACES}><soapenv:Body><${action}Response xmlns="urn:${service}.wsapi.broadon.com">${inner}</${action}Response></soapenv:Body></soapenv:Envelope>`;
}

// Used by the dispatcher and the isolated admin preview.
async function methodResult(ctx, actions, override) {
	const { action } = ctx;
	const handler = Object.prototype.hasOwnProperty.call(actions, action) ? actions[action] : null;

	let errorCode = 0;
	let errorMessage = null;
	let body = {};
	let handled = Boolean(handler);

	if (override && override.mode === 'replace') {
		handled = true;
		errorCode = override.error_code || 0;
		errorMessage = override.error_message || null;
		body = override.xml || '';
	} else if (handler) {
		try {
			body = (await handler(ctx)) || {};
		} catch (error) {
			if (!(error instanceof SoapError)) {
				throw error;
			}

			errorCode = error.code;
			errorMessage = error.message;
			body = error.fields || {};
		}

	} else {
		ctx.logger.warn(`[SOAP] Unhandled ${ctx.service.toUpperCase()} action ${action} (${ctx.platform})`);
		errorCode = 1;
		errorMessage = `Unsupported operation ${action}`;
	}

	if (override && override.mode === 'append') {
		if (override.error_code !== null) {
			errorCode = override.error_code;
			errorMessage = override.error_message;
		}
		body = childrenXml(body) + override.xml;
	}

	return { errorCode, errorMessage, body, handled };
}

function findOverride(db, platform, service, action) {
	try {
		return db.get(`SELECT * FROM soap_overrides
			WHERE enabled = 1 AND service = ? AND action = ? AND (platform = ? OR platform = '*')
			ORDER BY CASE WHEN platform = '*' THEN 1 ELSE 0 END, id
			LIMIT 1`, [service, action, platform]);
	} catch {
		return null;
	}
}

let insertsSincePrune = 0;

function logRequest(app, entry) {
	const { db, settings } = app;
	const retention = Number(settings.get('soap.logRetention')) || 0;

	if (retention <= 0) {
		return;
	}

	const logBodies = settings.get('soap.logBodies');
	const clip = text => (logBodies && text ? String(text).slice(0, MAX_LOGGED_XML) : null);

	try {
		db.run(`INSERT INTO soap_log (created_at, platform, service, action, device_id, account_id, error_code,
			error_message, http_status, duration_ms, ip, user_agent, host, handled, request_xml, response_xml)
			VALUES (:created_at, :platform, :service, :action, :device_id, :account_id, :error_code,
			:error_message, :http_status, :duration_ms, :ip, :user_agent, :host, :handled, :request_xml, :response_xml)`, {
			created_at: Date.now(),
			platform: entry.platform || null,
			service: entry.service,
			action: entry.action || null,
			device_id: entry.deviceId || null,
			account_id: entry.accountId || null,
			error_code: entry.errorCode === undefined ? null : entry.errorCode,
			error_message: entry.errorMessage || null,
			http_status: entry.httpStatus,
			duration_ms: entry.durationMs,
			ip: entry.ip || null,
			user_agent: entry.userAgent || null,
			host: entry.host || null,
			handled: entry.handled ? 1 : 0,
			request_xml: clip(entry.requestXml),
			response_xml: clip(entry.responseXml)
		});

		insertsSincePrune++;

		if (insertsSincePrune >= 100) {
			insertsSincePrune = 0;
			db.run(`DELETE FROM soap_log WHERE id <= (
				SELECT id FROM soap_log ORDER BY id DESC LIMIT 1 OFFSET ?
			)`, [retention]);
		}
	} catch (error) {
		app.logger.error(`[SOAP] Failed to write request log: ${error.message}`);
	}
}

/**
 * Create an Express handler for one SOAP service.
 * @param {object} app shared application objects ({ db, settings, services, titles, config, logger })
 * @param {object} handlerModule see top of file
 */
function createSoapEndpoint(app, handlerModule) {
	const { service } = handlerModule;
	const standbyField = handlerModule.standbyField !== undefined ? handlerModule.standbyField : service !== 'nus';
	const actions = handlerModule.actions || {};
	const redactions = Array.isArray(handlerModule.redactRequestElements)
		? handlerModule.redactRequestElements.filter(name => /^[A-Za-z][A-Za-z0-9_]*$/.test(name))
		: [];

	const sensitive = [...redactions, 'DeviceToken', 'AccountToken', 'TargetDeviceToken', 'DeviceCert', 'DeviceCertificate', 'IVSData', 'IVS', 'Password', 'ETicket', 'ETickets', 'CommonETicket', 'ECardId', 'Challenge'];

	return async function soapEndpoint(request, response, next) {
		const started = Date.now();
		let requestXml = '';
		let ctx = null;
		let action = null;
		let platform = null;

		const send = (status, xml, details) => {
			response.status(status);
			response.set('Content-Type', 'text/xml; charset=utf-8');
			response.send(xml);

			logRequest(app, {
				platform,
				service,
				action,
				deviceId: ctx ? ctx.deviceId : null,
				accountId: ctx ? ctx.accountId : null,
				httpStatus: status,
				durationMs: Date.now() - started,
				ip: request.ip,
				userAgent: request.get('user-agent'),
				host: request.hostname,
				requestXml: redactXml(requestXml, sensitive),
				responseXml: redactXml(xml, sensitive),
				...details
			});
		};

		try {
			requestXml = await readBody(request, app.config.soap.maxBodyBytes);

			const parsed = parseEnvelope(requestXml, request.get('soapaction'));
			action = parsed.action;
			platform = resolvePlatform(request, parsed.fields, app.settings, app.services);

			const headerService = serviceFromHeader(request.get('soapaction'));

			if (headerService && headerService !== service) {
				app.logger.warn(`[SOAP] ${service.toUpperCase()} endpoint received a ${headerService} SOAPAction (${action})`);
			}

			ctx = new SoapContext({ app, request, service, platform, action, fields: parsed.fields });

			const standby = Boolean(app.settings.get(`${service}.standbyMode`));
			const override = findOverride(app.db, platform, service, action);
			const { errorCode, errorMessage, body, handled } = await methodResult(ctx, actions, override);

			const xml = buildResponse({ service, action, ctx, errorCode, errorMessage, standby, standbyField, body });

			send(200, xml, { errorCode, errorMessage, handled });
		} catch (error) {
			if (error instanceof SoapParseError) {
				app.logger.warn(`[SOAP] Bad ${service.toUpperCase()} request: ${error.message}`);

				const fault = `<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope ${RESPONSE_NAMESPACES}><soapenv:Body><soapenv:Fault><faultcode>soapenv:Client</faultcode><faultstring>${escapeText(error.message)}</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;

				return send(error.status || 400, fault, { errorMessage: error.message, handled: false });
			}

			const id = crypto.randomBytes(4).toString('hex');
			app.logger.error(`[SOAP] ${service.toUpperCase()} ${action || '?'} failed (${id}): ${error.stack || error.message}`);

			if (response.headersSent) {
				return next(error);
			}

			const fault = `<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope ${RESPONSE_NAMESPACES}><soapenv:Body><soapenv:Fault><faultcode>soapenv:Server</faultcode><faultstring>Internal error ${id}</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;

			send(500, fault, { errorMessage: `Internal error ${id}: ${error.message}`, handled: false });
		}
	};
}

module.exports = {
	methodResult,
	createSoapEndpoint,
	redactXml,
	buildResponse,
	resolvePlatform,
	SoapContext
};
