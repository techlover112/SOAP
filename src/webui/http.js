// Helpers for the admin JSON API (src/webui/api/*.js).
//
// API modules export  function register(router, app) { ... }  where router is
// created by createApiRouter(): async handlers are allowed (errors are caught),
// and throwing an HttpError sends { error } with its status.

const express = require('express');

class HttpError extends Error {
	constructor(status, message, details) {
		super(message);
		this.status = status;
		this.details = details;
	}
}

const badRequest = (message, details) => new HttpError(400, message, details);
const notFound = (message = 'Not found') => new HttpError(404, message);
const conflict = message => new HttpError(409, message);

function wrap(handler) {
	if (typeof handler !== 'function' || handler.length === 4) {
		return handler;
	}

	return function wrapped(request, response, next) {
		try {
			const result = handler(request, response, next);

			if (result && typeof result.then === 'function') {
				result.catch(next);
			}
		} catch (error) {
			next(error);
		}
	};
}

/** An express.Router whose route handlers may be async and may throw. */
function createApiRouter() {
	const router = express.Router();

	for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head', 'all', 'use']) {
		const original = router[method].bind(router);

		router[method] = (...args) => original(...args.map(wrap));
	}

	return router;
}

/** Error handler for the API router: JSON responses, no stack traces to the client. */
function apiErrorHandler(app) {
	// eslint-disable-next-line no-unused-vars
	return function (error, request, response, next) {
		if (error.type === 'entity.parse.failed') {
			return response.status(400).json({ error: 'Request body is not valid JSON' });
		}

		if (error.type === 'entity.too.large') {
			return response.status(413).json({ error: 'Request body is too large' });
		}

		const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 500;

		if (status >= 500) {
			app.logger.error(`[WEBUI] ${request.method} ${request.originalUrl}: ${error.stack || error.message}`);
		}

		// SQLite constraint violations are client errors (duplicate keys, bad references...)
		if (status === 500 && /constraint/i.test(error.message || '')) {
			return response.status(409).json({ error: error.message });
		}

		response.status(status).json({
			error: status >= 500 ? 'Internal server error (see server log)' : error.message,
			details: status >= 500 ? undefined : error.details
		});
	};
}

// ---- Validation helpers -------------------------------------------------------

/** Required string field. */
function requireString(body, key, { max = 1000, pattern, message } = {}) {
	const value = body ? body[key] : undefined;

	if (typeof value !== 'string' || !value.trim()) {
		throw badRequest(message || `${key} is required`);
	}

	if (value.length > max) {
		throw badRequest(`${key} is too long`);
	}

	if (pattern && !pattern.test(value)) {
		throw badRequest(message || `${key} is invalid`);
	}

	return value.trim();
}

/** Optional string field: undefined if absent, null if empty. */
function optionalString(body, key, { max = 10000 } = {}) {
	const value = body ? body[key] : undefined;

	if (value === undefined) {
		return undefined;
	}

	if (value === null || value === '') {
		return null;
	}

	if (typeof value !== 'string' && typeof value !== 'number') {
		throw badRequest(`${key} must be a string`);
	}

	const text = String(value);

	if (text.length > max) {
		throw badRequest(`${key} is too long`);
	}

	return text;
}

/** Optional integer field: undefined if absent, null if empty. */
function optionalInt(body, key, { min, max } = {}) {
	const value = body ? body[key] : undefined;

	if (value === undefined) {
		return undefined;
	}

	if (value === null || value === '') {
		return null;
	}

	const number = Number(value);

	if (!Number.isInteger(number)) {
		throw badRequest(`${key} must be an integer`);
	}

	if ((min !== undefined && number < min) || (max !== undefined && number > max)) {
		throw badRequest(`${key} is out of range`);
	}

	return number;
}

/** Optional boolean field. */
function optionalBool(body, key) {
	const value = body ? body[key] : undefined;

	if (value === undefined) {
		return undefined;
	}

	return value === true || value === 1 || value === '1' || value === 'true';
}

/** Integer route/query parameter or 400. */
function intParam(value, name = 'id') {
	const number = Number(value);

	if (!Number.isInteger(number) || number < 0) {
		throw badRequest(`Invalid ${name}`);
	}

	return number;
}

/** Pagination from the query string: { limit, offset } (limit capped at 500). */
function pagination(query, defaultLimit = 100) {
	const limit = Math.min(500, Math.max(1, Number(query.limit) || defaultLimit));
	const offset = Math.max(0, Number(query.offset) || 0);

	return { limit, offset };
}

/**
 * Build an UPDATE from the defined keys of `values` (undefined = leave unchanged).
 * Returns the number of changed rows.
 */
function updateRow(db, table, id, values, { idColumn = 'id', touch = true } = {}) {
	const entries = Object.entries(values).filter(([, value]) => value !== undefined);

	if (touch) {
		entries.push(['updated_at', Date.now()]);
	}

	if (!entries.length) {
		return 0;
	}

	const assignments = entries.map(([key]) => `${key} = :${key}`).join(', ');
	const params = Object.fromEntries(entries);
	params.__id = id;

	return db.run(`UPDATE ${table} SET ${assignments} WHERE ${idColumn} = :__id`, params).changes;
}

module.exports = {
	HttpError,
	badRequest,
	notFound,
	conflict,
	createApiRouter,
	apiErrorHandler,
	requireString,
	optionalString,
	optionalInt,
	optionalBool,
	intParam,
	pagination,
	updateRow,
	wrap
};
