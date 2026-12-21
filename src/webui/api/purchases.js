// Admin API: known tickets / purchase records (see src/services/purchases.js).
//
// A purchase record ties a ticket ID (the TIV a console syncs) to a title, an
// owning device and the library ticket file served for it. A personal ticket has
// one record; a common ticket can have one per device (POST /purchases/issue).
//
//   GET    /purchases                      list (filters below) -> { items, total }
//   GET    /purchases/stats                counters for the page header
//   POST   /purchases                      create a record
//   GET    /purchases/export               ?format=json|csv (attachment; takes the list filters)
//   POST   /purchases/import               { format, data, mode } -> { created, updated, skipped, errors, warnings }
//   POST   /purchases/bulk                 { ids, action, device_ref } (assign|unassign|revoke|activate|delete)
//   POST   /purchases/issue                { ticket_refs | titles, devices: [...] | "all", notes } -> a record of each
//                                          common ticket for each device
//   POST   /purchases/claim                link library tickets, then give unowned records to devices by console ID
//   GET    /purchases/unknown              ticket IDs consoles asked for that the server could not serve
//   DELETE /purchases/unknown              clear that list
//   DELETE /purchases/unknown/:id          dismiss one entry
//   POST   /purchases/unknown/:id/resolve  { title_id, device_ref? } -> create the record for that ticket ID
//   GET    /purchases/:id                  record + linked ticket file + device
//   PUT    /purchases/:id                  edit any field
//   DELETE /purchases/:id                  remove the record (the library ticket stays)
//
// List filters: platform, status, device_ref, device_id, account_id, title_id, q,
// unassigned=1, missing_ticket=1, mismatch=1, sort, dir, limit, offset.
//
// Devices can be given as device_ref (row id), device_id (SOAP DeviceId),
// account_id, or "device" (a DeviceId or AccountId typed in the web UI).

const { HttpError, badRequest, notFound, conflict, optionalString, optionalInt, intParam, pagination, updateRow } = require('../http');
const { normalizeTitleId, platformForTitleId, isPlatform, getPlatform } = require('../../lib/platforms');
const { normalizeTicketId, tivOf, PurchaseConflictError } = require('../../services/purchases');

const STATUSES = ['active', 'revoked', 'deleted'];
const BULK_ACTIONS = ['assign', 'unassign', 'revoke', 'activate', 'delete'];
const MAX_BULK_IDS = 10000;
const MAX_ISSUED_RECORDS = 50000;

// ECS LicenseKind values known from the 3DS client: PERMANENT, DEMO, TRIAL,
// RENTAL, SUBSCRIPT, SERVICE (cleaninty types.py, notes §6).
// Format inferred: the full set is not documented (and Wii U values are unconfirmed),
// so any upper-case word up to 16 characters is accepted.
const LICENSE_KIND_PATTERN = /^[A-Z][A-Z_]{0,15}$/;

// Columns written by the export, in order. Import reads the same names;
// ticket_id_hex, title_name and ticket_file are informational and ignored on import
// (ticket_id_hex is used when ticket_id is empty).
const EXPORT_COLUMNS = [
	'ticket_id', 'ticket_id_hex', 'tiv_version', 'platform', 'title_id', 'title_name',
	'device_id', 'account_id', 'status', 'license_kind', 'price_amount', 'currency', 'limits',
	'item_id', 'transaction_id', 'purchased_at', 'source', 'notes', 'ticket_file', 'numbered'
];

const IMPORT_FIELDS = [
	'ticket_id', 'numbered', 'tiv_version', 'platform', 'title_id', 'status', 'license_kind', 'price_amount', 'currency',
	'limits', 'item_id', 'transaction_id', 'purchased_at', 'source', 'notes'
];

const MAX_IMPORT_ROWS = 100000;

// Purchase rows joined with their device, title name and the ticket file that
// would be served (the linked ticket_ref, else the best library ticket with the
// same ticket ID and title: the same rule as purchases.ticketForRecord()).
// shared_ticket_id: another active record of the device has this ticket ID for another title.
// console_id and device_console_id are both the owning device's console ID
// (console_id is the name other pages use; device_console_id is unambiguous next to ticket_console_id).
const SELECT_COLUMNS = `p.*,
	d.device_id AS device_id, d.account_id AS account_id, d.console_id AS console_id, d.console_id AS device_console_id,
	d.platform AS device_platform, d.status AS device_status,
	ti.name AS title_name,
	tk.id AS ticket_file_id, tk.kind AS ticket_kind, tk.console_id AS ticket_console_id, tk.platform AS ticket_platform,
	(p.status = 'active' AND p.device_ref IS NOT NULL AND EXISTS (SELECT 1 FROM purchases o WHERE o.device_ref = p.device_ref
		AND o.ticket_id = p.ticket_id AND o.title_id <> p.title_id AND o.status = 'active')) AS shared_ticket_id`;

const FROM = `FROM purchases p
	LEFT JOIN devices d ON d.id = p.device_ref
	LEFT JOIN titles ti ON ti.platform = p.platform AND ti.title_id = p.title_id
	LEFT JOIN tickets tk ON tk.id = COALESCE(p.ticket_ref,
		(SELECT t2.id FROM tickets t2 WHERE p.numbered = 0 AND t2.ticket_id = p.ticket_id AND t2.title_id = p.title_id
			ORDER BY CASE WHEN t2.kind = 'common' THEN 1 WHEN t2.console_id = d.console_id THEN 0 ELSE 2 END, t2.id LIMIT 1),
		(SELECT t3.id FROM tickets t3 WHERE p.numbered = 1 AND t3.platform = p.platform AND t3.title_id = p.title_id AND t3.kind = 'common'
			ORDER BY COALESCE(t3.title_version, 0) DESC, t3.id DESC LIMIT 1))`;

// The record that answers an unknown_ticket_requests row (u, its device d): the console's own, or one
// that is not made from a common ticket (another console's record of a common ticket does not count)
const ANSWERING_RECORD = `(SELECT p.id FROM purchases p WHERE p.ticket_id = u.ticket_id AND (p.device_ref = d.id OR (p.numbered = 0
	AND NOT EXISTS (SELECT 1 FROM tickets c WHERE c.ticket_id = p.ticket_id AND c.title_id = p.title_id AND c.kind = 'common')))
	ORDER BY (p.device_ref IS d.id) DESC, p.id LIMIT 1)`;

// A personal ticket only works on the console it was issued to
const MISMATCH_SQL = `(tk.kind = 'personal' AND d.console_id IS NOT NULL AND tk.console_id IS NOT NULL
	AND UPPER(tk.console_id) <> UPPER(d.console_id))`;

// Sort keys -> ORDER BY expressions (fixed allowlist; the direction is appended to each)
const SORTS = {
	purchased: ['p.purchased_at'],
	created: ['p.created_at'],
	updated: ['p.updated_at'],
	ticket: ['LENGTH(p.ticket_id)', 'p.ticket_id'],
	title: ['COALESCE(ti.name, p.title_id) COLLATE NOCASE', 'p.title_id'],
	device: ['d.device_id']
};

// ---- Helpers -----------------------------------------------------------------------

function escapeLike(text) {
	return text.replace(/[\\%_]/g, character => `\\${character}`);
}

/** 16 hex digits for a decimal ticket ID (or null). */
function ticketIdHex(ticketId) {
	try {
		return BigInt(String(ticketId)).toString(16).toUpperCase().padStart(16, '0');
	} catch {
		return null;
	}
}

/**
 * Decimal ticket IDs a search term may mean. A 16-digit string of decimal digits
 * is ambiguous (decimal, or hex as shown in the web UI), so both are tried.
 */
function ticketIdSearchValues(text) {
	const values = new Set();
	const decimal = normalizeTicketId(text);

	if (decimal) {
		values.add(decimal);
	}

	if (/^(0x)?[0-9a-fA-F]{16}$/.test(text)) {
		values.add(BigInt(`0x${text.replace(/^0x/i, '')}`).toString());
	}

	return [...values];
}

function parseJson(text) {
	if (text === null || text === undefined || text === '') {
		return null;
	}

	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function platformName(id) {
	const platform = getPlatform(id);

	return platform ? platform.name : id;
}

/** Device fields safe to show in the web UI (never the token). */
function deviceSummary(device) {
	if (!device) {
		return null;
	}

	return {
		id: device.id,
		platform: device.platform,
		device_id: device.device_id,
		account_id: device.account_id,
		console_id: device.console_id,
		status: device.status,
		serial_no: device.serial_no,
		country: device.country
	};
}

/** Add derived fields to a joined purchase row. */
function decorate(row) {
	if (!row) {
		return row;
	}

	const mismatch = Boolean(row.ticket_kind === 'personal' && row.ticket_console_id && row.device_console_id
		&& row.ticket_console_id.toUpperCase() !== row.device_console_id.toUpperCase());

	return {
		...row,
		ticket_id_hex: ticketIdHex(row.ticket_id),
		tiv: tivOf(row),
		limits: parseJson(row.limits),
		ticket_present: row.ticket_file_id !== null && row.ticket_file_id !== undefined,
		console_mismatch: mismatch,
		shared_ticket_id: Boolean(row.shared_ticket_id)
	};
}

/**
 * Device chosen in a request body.
 * Returns undefined when no device field is present, null when the field was
 * cleared (unassign), otherwise the device row. Throws 400 if nothing matches.
 */
function resolveDevice(app, body) {
	const { devices } = app.services;
	const keys = ['device_ref', 'device_id', 'account_id', 'device'];
	const present = keys.filter(key => body[key] !== undefined);

	if (!present.length) {
		return undefined;
	}

	const key = present.find(name => body[name] !== null && String(body[name]).trim() !== '');

	if (!key) {
		return null;
	}

	if (typeof body[key] === 'object') {
		throw badRequest(`${key} must be a string or number`);
	}

	const value = String(body[key]).trim();
	let device;

	if (value.length > 40) {
		throw badRequest(`${key} is too long`);
	}

	switch (key) {
		case 'device_ref':
			device = devices.findById(intParam(value, 'device_ref'));
			break;

		case 'device_id':
			device = devices.findByDeviceId(value);
			break;

		case 'account_id':
			device = devices.findByAccountId(value);
			break;

		default:
			// Free text from the web UI: a SOAP DeviceId, an AccountId or "#<row id>"
			device = devices.findByDeviceId(value) || devices.findByAccountId(value)
				|| (/^#\d+$/.test(value) ? devices.findById(Number(value.slice(1))) : undefined);
	}

	if (!device) {
		throw badRequest(`No device matches ${key === 'device' ? '' : `${key} `}"${value}"`);
	}

	return device;
}

/** Timestamp in ms from a number or a date string. null/'' -> undefined (keep / default). */
function parseTimestamp(value, key) {
	if (value === undefined || value === null || value === '') {
		return undefined;
	}

	const text = String(value).trim();
	const number = /^\d+$/.test(text) ? Number(text) : Date.parse(text);

	if (!Number.isSafeInteger(number) || number <= 0) {
		throw badRequest(`${key} must be a date or a timestamp in milliseconds`);
	}

	return number;
}

/** Limits JSON: [{ Limits: u32, LimitKind: 'PR' }] (ECS/CAS <Limits> elements). */
function parseLimits(value) {
	if (value === undefined) {
		return undefined;
	}

	if (value === null || value === '') {
		return null;
	}

	let list = value;

	if (typeof value === 'string') {
		try {
			list = JSON.parse(value);
		} catch {
			throw badRequest('limits must be JSON, e.g. [{"Limits": 0, "LimitKind": "PR"}]');
		}
	}

	if (list && typeof list === 'object' && !Array.isArray(list)) {
		list = [list];
	}

	if (!Array.isArray(list) || list.length > 16) {
		throw badRequest('limits must be a list of { Limits, LimitKind } objects');
	}

	// Limits is a u32 and LimitKind at most 4 characters (cleaninty notes §6).
	// Format inferred: kinds seen are PR, TR, DR, SR, LR, ET (cleaninty) and CR (replacement servers);
	// the meaning of most is unknown, so any 1-4 letter code is accepted.
	// ECS emits each entry as <Limits><Limits>n</Limits><LimitKind>KIND</LimitKind></Limits>.
	const normalized = list.map(item => {
		if (!item || typeof item !== 'object' || Array.isArray(item)) {
			throw badRequest('limits must be a list of { Limits, LimitKind } objects');
		}

		const limit = Number(item.Limits === undefined ? 0 : item.Limits);
		const kind = String(item.LimitKind === undefined || item.LimitKind === null ? '' : item.LimitKind).trim().toUpperCase();

		if (!Number.isInteger(limit) || limit < 0 || limit > 0xFFFFFFFF) {
			throw badRequest('Limits must be an integer between 0 and 4294967295');
		}

		if (!/^[A-Z]{1,4}$/.test(kind)) {
			throw badRequest('LimitKind must be 1 to 4 letters (PR, TR, DR, SR, LR, ET...)');
		}

		return { Limits: limit, LimitKind: kind };
	});

	return normalized.length ? JSON.stringify(normalized) : null;
}

/** 409 that remembers the record in the way (never sent to the client). */
function recordConflict(message, purchase) {
	const error = conflict(message);
	error.purchase = purchase;

	return error;
}

/**
 * Validate a purchase body for create (existing = null) or update.
 * A new record can be described by its ticket ID, by a library file (ticket_ref), or by a title
 * ID alone when the library has a common ticket of that title.
 * importing: a row whose ID is not the common ticket's is kept as a record without a file
 * (its personal ticket may be added later) instead of being refused.
 * Returns the column values to write (update: only the changed ones).
 */
function parsePurchaseInput(app, body, existing = null, { importing = false } = {}) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw badRequest('Expected a JSON object');
	}

	const { purchases, tickets, devices } = app.services;
	const values = {};

	const given = key => body[key] !== undefined && body[key] !== null && body[key] !== '';

	// Title ID
	if (given('title_id')) {
		const titleId = normalizeTitleId(body.title_id);

		if (!titleId) {
			throw badRequest('title_id must be 16 hex digits');
		}

		values.title_id = titleId;
	}

	// Platform
	let requestedPlatform = null;

	if (given('platform')) {
		if (!isPlatform(body.platform)) {
			throw badRequest('platform must be wup or ctr');
		}

		requestedPlatform = body.platform;
	}

	// Ticket file named in the request
	let chosen = null;

	if (given('ticket_ref')) {
		const ticketRef = optionalInt(body, 'ticket_ref', { min: 1 });
		chosen = tickets.get(ticketRef);

		if (!chosen) {
			throw badRequest(`Ticket file #${ticketRef} is not in the ticket library`);
		}
	} else if (!existing && !given('ticket_id') && values.title_id) {
		// Only a title: use its common ticket as the template
		const platform = requestedPlatform || platformForTitleId(values.title_id);
		chosen = (platform && tickets.findCommon(platform, values.title_id)) || null;

		if (!chosen) {
			throw badRequest(`ticket_id is required: the ticket library has no common ticket for title ${values.title_id}`);
		}
	}

	// Ticket ID
	let requestedId = null;

	if (given('ticket_id') || (!chosen && (body.ticket_id !== undefined || !existing))) {
		requestedId = normalizeTicketId(body.ticket_id);

		if (!requestedId) {
			throw badRequest('ticket_id must be a decimal number below 2^64 or 16 hex digits');
		}
	}

	const ticketIdChanged = Boolean(existing && requestedId && requestedId !== existing.ticket_id);
	let ticket = existing && existing.ticket_ref && !ticketIdChanged ? tickets.get(existing.ticket_ref) : null;

	if (chosen) {
		if (chosen.kind === 'personal' && requestedId && chosen.ticket_id !== requestedId) {
			throw badRequest(`Ticket file #${chosen.id} is for ticket ID ${chosen.ticket_id}, not ${requestedId}`);
		}

		ticket = chosen;
	} else if (body.ticket_ref === null || body.ticket_ref === '') {
		ticket = null;
		values.ticket_ref = null;
	} else if (!existing || ticketIdChanged) {
		// The library file with this ticket ID (IDs are shared between titles, so the title decides),
		// else the title's common ticket
		const titleId = values.title_id || (existing && existing.title_id);
		const samePlatform = entry => !requestedPlatform || entry.platform === requestedPlatform;

		if (titleId) {
			const platform = requestedPlatform || platformForTitleId(titleId);
			const [other] = app.db.all('SELECT id FROM tickets WHERE ticket_id = ? LIMIT 1', [requestedId]);

			ticket = tickets.findByTicketId(requestedId, titleId).find(samePlatform)
				|| (platform && tickets.findCommon(platform, titleId)) || (other && tickets.get(other.id)) || null;
		} else {
			const candidates = app.db.all('SELECT id, title_id, platform FROM tickets WHERE ticket_id = ? ORDER BY id', [requestedId]).filter(samePlatform);

			if (new Set(candidates.map(entry => entry.title_id)).size > 1) {
				throw badRequest(`Several titles in the ticket library have ticket ID ${requestedId}; give the title ID too`);
			}

			ticket = candidates.length ? tickets.get(candidates[0].id) : null;
		}
	} else if (values.title_id && ticket && ticket.kind === 'common' && ticket.title_id !== values.title_id) {
		// A numbered record moves to another title: use that title's common ticket
		ticket = tickets.findCommon(ticket.platform, values.title_id) || ticket;
	}

	const explicitNumber = body.numbered === true || Number(body.numbered) === 1;

	if (importing && ticket && ticket.kind === 'common' && !explicitNumber && requestedId && requestedId !== ticket.ticket_id
		&& ticket.title_id === values.title_id) {
		ticket = null;
		values.ticket_ref = null;
	}

	if (ticket && (!existing || ticket.id !== existing.ticket_ref)) {
		values.ticket_ref = ticket.id;
	}

	if (ticket && ticket.kind === 'common') {
		// The record carries the ID inside the file, so the console finds the ticket it was told about
		const numbering = app.settings.get('ecs.numberCommonTicketRecords');

		if (requestedId && requestedId !== ticket.ticket_id && !(existing && requestedId === existing.ticket_id)) {
			if (!numbering && !explicitNumber && ticket.title_id === (values.title_id || ticket.title_id)) {
				throw badRequest(`The common ticket for title ${ticket.title_id} has ticket ID ${ticket.ticket_id}, not ${requestedId}. Leave the ticket ID empty to use it.`);
			}

			values.ticket_id = requestedId;
			values.numbered = 1;
		} else if (!existing) {
			values.ticket_id = ticket.ticket_id;
		} else if (ticket.ticket_id !== existing.ticket_id && (requestedId === ticket.ticket_id || (!existing.numbered && ticket.id !== existing.ticket_ref))) {
			values.ticket_id = ticket.ticket_id;
			values.numbered = 0;
		}
	} else if (requestedId) {
		values.ticket_id = requestedId;
	} else if (ticket) {
		values.ticket_id = ticket.ticket_id;
	}

	const finalTicketId = values.ticket_id || (existing ? existing.ticket_id : requestedId || '0');

	const finalTitleId = values.title_id || (existing && !ticketIdChanged ? existing.title_id : null) || (ticket && ticket.title_id)
		|| (existing && existing.title_id);

	if (!finalTitleId) {
		throw badRequest('title_id is required (no ticket file with this ticket ID is in the ticket library)');
	}

	if (ticket && ticket.title_id !== finalTitleId) {
		throw badRequest(`The ticket file for ticket ${requestedId || finalTicketId} is for title ${ticket.title_id}, not ${finalTitleId}`);
	}

	if (values.title_id === undefined && (!existing || finalTitleId !== existing.title_id)) {
		values.title_id = finalTitleId;
	}

	// Final platform: requested, else from the title ID, else the ticket's/existing one
	const titlePlatform = platformForTitleId(finalTitleId);
	const finalPlatform = requestedPlatform || titlePlatform || (ticket && ticket.platform) || (existing && existing.platform);

	if (!finalPlatform) {
		throw badRequest(`Cannot tell the platform of title ${finalTitleId}; choose Wii U or 3DS`);
	}

	if (titlePlatform && titlePlatform !== finalPlatform) {
		throw badRequest(`Title ${finalTitleId} is a ${platformName(titlePlatform)} title, not ${platformName(finalPlatform)}`);
	}

	if (ticket && ticket.platform !== finalPlatform) {
		throw badRequest(`The ticket file for ticket ${finalTicketId} is a ${platformName(ticket.platform)} ticket`);
	}

	if (!existing || finalPlatform !== existing.platform) {
		values.platform = finalPlatform;
	}

	// Device
	const device = resolveDevice(app, body);

	if (device) {
		if (device.platform !== finalPlatform) {
			throw badRequest(`Device ${device.device_id} is a ${platformName(device.platform)}, but this record is for ${platformName(finalPlatform)}`);
		}

		values.device_ref = device.id;
	} else if (device === null) {
		values.device_ref = null;
	} else if (!existing && ticket && ticket.kind === 'personal' && ticket.console_id) {
		// No device given: assign to the console the personal ticket was issued to, if it is known
		const owner = devices.findByConsoleId(finalPlatform, ticket.console_id);
		values.device_ref = owner ? owner.id : null;
	} else if (existing && existing.device_ref && finalPlatform !== existing.platform) {
		const current = devices.findById(existing.device_ref);

		if (current && current.platform !== finalPlatform) {
			throw badRequest(`The record belongs to ${platformName(current.platform)} device ${current.device_id}; choose another device or unassign it`);
		}
	}

	// One record per personal ticket; one per device for a common ticket
	const finalDevice = values.device_ref !== undefined ? values.device_ref : (existing ? existing.device_ref : null);
	const moved = existing && (finalTicketId !== existing.ticket_id || finalTitleId !== existing.title_id || (finalDevice && finalDevice !== existing.device_ref));

	if (!existing || moved) {
		const known = ticket || purchases.ticketForRecord({ ticket_id: finalTicketId, title_id: finalTitleId, platform: finalPlatform, numbered: values.numbered });
		const clash = purchases.conflictFor({ ticket_id: finalTicketId, title_id: finalTitleId, device_ref: finalDevice, ticket: known }, existing ? existing.id : null);

		if (clash) {
			throw recordConflict(purchases.conflictMessage(clash, known), clash);
		}
	}

	// Plain fields
	const tivVersion = optionalInt(body, 'tiv_version', { min: 0, max: 0x7FFFFFFF });

	if (tivVersion !== undefined) {
		values.tiv_version = tivVersion === null ? 0 : tivVersion;
	}

	if (body.status !== undefined && body.status !== null && body.status !== '') {
		if (!STATUSES.includes(body.status)) {
			throw badRequest(`status must be one of ${STATUSES.join(', ')}`);
		}

		values.status = body.status;
	}

	const licenseKind = optionalString(body, 'license_kind', { max: 16 });

	if (licenseKind !== undefined) {
		const kind = licenseKind === null ? 'PERMANENT' : licenseKind.trim().toUpperCase();

		if (!LICENSE_KIND_PATTERN.test(kind)) {
			throw badRequest('license_kind must be an upper-case word such as PERMANENT, DEMO, TRIAL, RENTAL, SUBSCRIPT or SERVICE');
		}

		values.license_kind = kind;
	}

	const price = optionalString(body, 'price_amount', { max: 32 });

	if (price !== undefined) {
		if (price !== null && !/^-?\d+(\.\d+)?$/.test(price.trim())) {
			throw badRequest('price_amount must be a number such as 0, 500 or 4.99');
		}

		values.price_amount = price === null ? null : price.trim();
	}

	const currency = optionalString(body, 'currency', { max: 8 });

	if (currency !== undefined) {
		if (currency !== null && !/^[A-Za-z]{3}$/.test(currency.trim())) {
			throw badRequest('currency must be a 3-letter ISO code such as USD');
		}

		values.currency = currency === null ? null : currency.trim().toUpperCase();
	}

	const limits = parseLimits(body.limits);

	if (limits !== undefined) {
		values.limits = limits;
	}

	const itemId = optionalInt(body, 'item_id', { min: 0, max: Number.MAX_SAFE_INTEGER });

	if (itemId !== undefined) {
		values.item_id = itemId;
	}

	const transactionId = optionalString(body, 'transaction_id', { max: 20 });

	if (transactionId !== undefined) {
		if (transactionId !== null && !/^\d{1,20}$/.test(transactionId.trim())) {
			throw badRequest('transaction_id must be a decimal number');
		}

		values.transaction_id = transactionId === null ? null : transactionId.trim();
	}

	const purchasedAt = parseTimestamp(body.purchased_at, 'purchased_at');

	if (purchasedAt !== undefined) {
		values.purchased_at = purchasedAt;
	}

	const source = optionalString(body, 'source', { max: 64 });

	if (source !== undefined && source !== null) {
		values.source = source.trim();
	}

	const notes = optionalString(body, 'notes', { max: 10000 });

	if (notes !== undefined) {
		values.notes = notes;
	}

	return values;
}

/** Positive integer ids from a request body (deduplicated). */
function parseIds(value, name = 'ids') {
	if (!Array.isArray(value) || !value.length) {
		throw badRequest(`${name} must be a non-empty list of row ids`);
	}

	if (value.length > MAX_BULK_IDS) {
		throw badRequest(`At most ${MAX_BULK_IDS} records can be changed at once`);
	}

	return [...new Set(value.map(id => {
		const number = Number(id);

		if (!Number.isSafeInteger(number) || number < 1) {
			throw badRequest(`${name} must be row ids`);
		}

		return number;
	}))];
}

// ---- CSV ---------------------------------------------------------------------------

// Cells that a spreadsheet would run as a formula get a leading apostrophe on
// export; import removes exactly one again. Text that already starts with
// apostrophes before a formula character gets one more, so the round trip is
// lossless ("'=x" -> "''=x" -> "'=x").
const ESCAPED_FORMULA = /^'*[=+\-@\t\r]/;
const NUMBER = /^-?\d+(\.\d+)?$/;

function csvCell(value) {
	let text = value === null || value === undefined ? '' : String(value);

	if (ESCAPED_FORMULA.test(text) && !NUMBER.test(text)) {
		text = `'${text}`;
	}

	return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

function uncsvCell(text) {
	return /^'+[=+\-@\t\r]/.test(text) ? text.slice(1) : text;
}

/** Parse CSV text (RFC 4180: quoted fields, "" escapes, CRLF or LF) into rows of strings. */
function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;

	for (; i < text.length; i++) {
		const character = text[i];

		if (quoted) {
			if (character === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i++;
				} else {
					quoted = false;
				}
			} else {
				field += character;
			}

			continue;
		}

		if (character === '"' && field === '') {
			quoted = true;
		} else if (character === ',') {
			row.push(field);
			field = '';
		} else if (character === '\n' || character === '\r') {
			if (character === '\r' && text[i + 1] === '\n') {
				i++;
			}

			row.push(field);
			rows.push(row);
			row = [];
			field = '';
		} else {
			field += character;
		}
	}

	if (quoted) {
		throw badRequest('CSV ends inside a quoted field');
	}

	if (field !== '' || row.length) {
		row.push(field);
		rows.push(row);
	}

	// Drop blank lines
	return rows.filter(cells => cells.some(cell => cell.trim() !== ''));
}

/** CSV text -> [{ column: value }] using the header row. */
function csvRecords(text) {
	const rows = parseCsv(text);

	if (!rows.length) {
		return [];
	}

	const header = rows[0].map(name => name.trim().toLowerCase().replace(/[\s-]+/g, '_'));

	if (!header.includes('ticket_id') && !header.includes('ticket_id_hex')) {
		throw badRequest('The CSV header row must contain a ticket_id column');
	}

	return rows.slice(1).map(cells => {
		const record = {};

		header.forEach((name, index) => {
			if (name) {
				record[name] = uncsvCell(cells[index] === undefined ? '' : cells[index]);
			}
		});

		return record;
	});
}

/** A decorated row in export form (same keys as EXPORT_COLUMNS). */
function exportRecord(row, { forCsv }) {
	const limits = row.limits === null || row.limits === undefined ? null : row.limits;

	return {
		ticket_id: row.ticket_id,
		ticket_id_hex: row.ticket_id_hex,
		numbered: row.numbered ? 1 : 0,
		tiv_version: row.tiv_version,
		platform: row.platform,
		title_id: row.title_id,
		title_name: row.title_name || null,
		device_id: row.device_id || null,
		account_id: row.account_id || null,
		status: row.status,
		license_kind: row.license_kind,
		price_amount: row.price_amount,
		currency: row.currency,
		limits: forCsv ? (limits === null ? '' : JSON.stringify(limits)) : limits,
		item_id: row.item_id,
		transaction_id: row.transaction_id,
		purchased_at: row.purchased_at ? new Date(row.purchased_at).toISOString() : null,
		source: row.source,
		notes: row.notes,
		ticket_file: row.ticket_present ? 'yes' : 'no'
	};
}

// ---- Routes ------------------------------------------------------------------------

module.exports = function register(router, app) {
	const { db } = app;

	/** WHERE clause + params for the list filters. */
	function buildFilter(query) {
		const where = [];
		const params = {};

		if (query.platform) {
			if (!isPlatform(query.platform)) {
				throw badRequest('platform must be wup or ctr');
			}

			where.push('p.platform = :platform');
			params.platform = query.platform;
		}

		if (query.status) {
			if (!STATUSES.includes(query.status)) {
				throw badRequest(`status must be one of ${STATUSES.join(', ')}`);
			}

			where.push('p.status = :status');
			params.status = query.status;
		}

		if (query.device_ref) {
			where.push('p.device_ref = :device_ref');
			params.device_ref = intParam(query.device_ref, 'device_ref');
		}

		if (query.device_id) {
			where.push('d.device_id = :device_id');
			params.device_id = String(query.device_id).trim();
		}

		if (query.account_id) {
			where.push('d.account_id = :account_id');
			params.account_id = String(query.account_id).trim();
		}

		if (query.title_id) {
			const titleId = normalizeTitleId(String(query.title_id));

			if (!titleId) {
				throw badRequest('title_id must be 16 hex digits');
			}

			where.push('p.title_id = :title_id');
			params.title_id = titleId;
		}

		if (query.unassigned === '1' || query.unassigned === 'true') {
			where.push('p.device_ref IS NULL');
		}

		if (query.missing_ticket === '1' || query.missing_ticket === 'true') {
			where.push('tk.id IS NULL');
		}

		if (query.mismatch === '1' || query.mismatch === 'true') {
			where.push(MISMATCH_SQL);
		}

		const q = typeof query.q === 'string' ? query.q.trim().slice(0, 200) : '';

		if (q) {
			const like = ['p.ticket_id', 'p.title_id', 'ti.name', 'd.device_id', 'd.account_id', 'p.notes', 'p.transaction_id']
				.map(column => `${column} LIKE :q ESCAPE '\\'`);

			ticketIdSearchValues(q).forEach((ticketId, index) => {
				like.push(`p.ticket_id = :q_ticket${index}`);
				params[`q_ticket${index}`] = ticketId;
			});

			where.push(`(${like.join(' OR ')})`);
			params.q = `%${escapeLike(q)}%`;
		}

		return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
	}

	function orderBy(query) {
		const sort = SORTS[query.sort] || SORTS.purchased;
		const direction = query.dir === 'asc' ? 'ASC' : 'DESC';

		return [...sort, 'p.id'].map(part => `${part} ${direction}`).join(', ');
	}

	function selectOne(id) {
		return decorate(db.get(`SELECT ${SELECT_COLUMNS} ${FROM} WHERE p.id = ?`, [id]));
	}

	function requirePurchase(id) {
		const purchase = app.services.purchases.get(intParam(id));

		if (!purchase) {
			throw notFound('Purchase record not found');
		}

		return purchase;
	}

	/** Full record for the detail view. */
	function detail(id) {
		const row = selectOne(id);
		const { tickets, devices } = app.services;
		const ticket = row.ticket_file_id ? tickets.get(row.ticket_file_id) : null;

		return {
			...row,
			ticket: ticket ? tickets.publicRow(ticket) : null,
			ticket_linked: Boolean(row.ticket_ref),
			library_tickets: (ticket && ticket.kind === 'common' ? [ticket] : tickets.findByTicketId(row.ticket_id, row.title_id)).map(entry => tickets.publicRow(entry)),
			device: deviceSummary(row.device_ref ? devices.findById(row.device_ref) : null),
			// Other titles of this device with the same ticket ID: the console can only be sent one of them
			shared_ticket_id_records: app.services.purchases.sharedTicketIdRecords(row).map(entry => ({ id: entry.id, title_id: entry.title_id, purchased_at: entry.purchased_at }))
		};
	}

	function createPurchase(values, defaults = {}) {
		try {
			return app.services.purchases.create({ ...defaults, ...values });
		} catch (error) {
			if (error instanceof HttpError || /constraint|SQLITE/i.test(error.message)) {
				throw error;
			}

			if (error instanceof PurchaseConflictError) {
				throw recordConflict(error.message, error.purchase);
			}

			// The service validates too; its messages are client errors
			throw badRequest(error.message);
		}
	}

	/**
	 * The record an imported row describes, or null for a new one. A common ticket has many records
	 * with the same ticket ID (or numbered ones): the device and the transaction ID tell them apart.
	 */
	function matchImport(input) {
		const { purchases, tickets } = app.services;
		const titleId = input.title_id ? normalizeTitleId(input.title_id) : null;
		const transactionId = input.transaction_id ? String(input.transaction_id).trim() : null;
		const common = titleId && platformForTitleId(titleId) ? tickets.findCommon(platformForTitleId(titleId), titleId) : null;

		if (common && (common.ticket_id === input.ticket_id || Number(input.numbered) === 1)) {
			const own = (input.device_ref && purchases.findForTicket(common, input.device_ref))
				|| (transactionId && db.get('SELECT * FROM purchases WHERE platform = ? AND title_id = ? AND transaction_id = ? ORDER BY id LIMIT 1', [common.platform, titleId, transactionId]));

			if (own) {
				return own;
			}
		}

		const rows = purchases.listByTicketId(input.ticket_id, titleId);

		if (!rows.length) {
			return null;
		}

		if (new Set(rows.map(row => row.title_id)).size > 1) {
			throw badRequest(`Several titles have records for ticket ${input.ticket_id}; give the title_id too`);
		}

		const exact = (input.device_ref && rows.find(row => row.device_ref === input.device_ref))
			|| (transactionId && rows.find(row => row.transaction_id === transactionId));

		if (exact) {
			return exact;
		}

		const files = tickets.findByTicketId(input.ticket_id, rows[0].title_id);

		if (files.some(ticket => ticket.kind === 'personal')) {
			return rows[0];
		}

		// Common ticket, or no file to tell: another transaction is another console's record
		if (transactionId || (files.length && input.device_ref !== undefined)) {
			return null;
		}

		if (rows.length > 1) {
			throw badRequest(`Ticket ${input.ticket_id} has ${rows.length} records; give the device_id or transaction_id too`);
		}

		return rows[0];
	}

	// ---- List / stats ----------------------------------------------------------------

	router.get('/purchases', (request, response) => {
		const { clause, params } = buildFilter(request.query);
		const { limit, offset } = pagination(request.query, 50);
		const total = db.get(`SELECT COUNT(*) AS count ${FROM} ${clause}`, params).count;
		const items = db.all(`SELECT ${SELECT_COLUMNS} ${FROM} ${clause} ORDER BY ${orderBy(request.query)} LIMIT :limit OFFSET :offset`, {
			...params,
			limit,
			offset
		}).map(decorate);

		response.json({ items, total, limit, offset });
	});

	router.get('/purchases/stats', (request, response) => {
		const row = db.get(`SELECT COUNT(*) AS total,
			SUM(p.status = 'active') AS active,
			SUM(p.status = 'revoked') AS revoked,
			SUM(p.status = 'deleted') AS deleted,
			SUM(p.device_ref IS NULL) AS unassigned,
			SUM(tk.id IS NULL) AS missing_ticket,
			SUM(${MISMATCH_SQL}) AS console_mismatch
			${FROM}`);
		const unknown = db.get('SELECT COUNT(*) AS count FROM unknown_ticket_requests').count;
		const out = { unknown };

		for (const [key, value] of Object.entries(row)) {
			out[key] = Number(value) || 0;
		}

		response.json(out);
	});

	// ---- Export / import -------------------------------------------------------------

	router.get('/purchases/export', (request, response) => {
		const format = request.query.format || 'csv';

		if (!['csv', 'json'].includes(format)) {
			throw badRequest('format must be csv or json');
		}

		const { clause, params } = buildFilter(request.query);
		const rows = db.all(`SELECT ${SELECT_COLUMNS} ${FROM} ${clause} ORDER BY p.purchased_at, p.id`, params).map(decorate);
		const stamp = new Date().toISOString().slice(0, 10);

		response.attachment(`purchases-${stamp}.${format}`);

		if (format === 'json') {
			response.type('application/json');
			response.send(JSON.stringify(rows.map(row => exportRecord(row, { forCsv: false })), null, '\t'));
			return;
		}

		const lines = [EXPORT_COLUMNS.join(',')];

		for (const row of rows) {
			const record = exportRecord(row, { forCsv: true });
			lines.push(EXPORT_COLUMNS.map(column => csvCell(record[column])).join(','));
		}

		response.type('text/csv; charset=utf-8');
		response.send(`${lines.join('\r\n')}\r\n`);
	});

	router.post('/purchases/import', (request, response) => {
		const body = request.body || {};
		const mode = body.mode || 'upsert';
		let format = body.format;

		if (!['upsert', 'skip'].includes(mode)) {
			throw badRequest('mode must be upsert or skip');
		}

		if (body.data === undefined || body.data === null || body.data === '') {
			throw badRequest('data is required (the CSV or JSON text)');
		}

		if (!format) {
			format = typeof body.data !== 'string' || /^\s*[[{]/.test(body.data) ? 'json' : 'csv';
		}

		if (!['csv', 'json'].includes(format)) {
			throw badRequest('format must be csv or json');
		}

		let records;

		if (format === 'json') {
			let data = body.data;

			if (typeof data === 'string') {
				try {
					data = JSON.parse(data.replace(/^\uFEFF/, ''));
				} catch (error) {
					throw badRequest(`The JSON could not be parsed: ${error.message}`);
				}
			}

			if (data && !Array.isArray(data) && typeof data === 'object') {
				data = data.purchases || data.items;
			}

			if (!Array.isArray(data)) {
				throw badRequest('The JSON must be a list of purchase records');
			}

			records = data;
		} else {
			if (typeof body.data !== 'string') {
				throw badRequest('data must be the CSV text');
			}

			records = csvRecords(body.data);
		}

		if (records.length > MAX_IMPORT_ROWS) {
			throw badRequest(`At most ${MAX_IMPORT_ROWS} records can be imported at once`);
		}

		const { devices } = app.services;
		const result = { created: 0, updated: 0, skipped: 0, errors: [], warnings: [] };

		db.transaction(() => {
			records.forEach((record, index) => {
				const row = index + 1;

				try {
					if (!record || typeof record !== 'object' || Array.isArray(record)) {
						throw badRequest('Not an object');
					}

					const input = {};

					for (const key of IMPORT_FIELDS) {
						if (Object.prototype.hasOwnProperty.call(record, key)) {
							const value = record[key];
							input[key] = typeof value === 'string' && value.trim() === '' ? null : value;
						}
					}

					if ((input.ticket_id === undefined || input.ticket_id === null) && record.ticket_id_hex) {
						input.ticket_id = record.ticket_id_hex;
					}

					// Empty cells in required columns mean "default / unchanged"
					for (const key of ['title_id', 'platform', 'status', 'license_kind', 'tiv_version', 'purchased_at', 'source']) {
						if (input[key] === null) {
							delete input[key];
						}
					}

					// Device: by DeviceId, else AccountId. An unknown device imports the record unassigned.
					const hasDeviceColumns = Object.prototype.hasOwnProperty.call(record, 'device_id')
						|| Object.prototype.hasOwnProperty.call(record, 'account_id');

					if (hasDeviceColumns) {
						const deviceId = record.device_id === undefined || record.device_id === null ? '' : String(record.device_id).trim();
						const accountId = record.account_id === undefined || record.account_id === null ? '' : String(record.account_id).trim();
						const device = (deviceId && devices.findByDeviceId(deviceId)) || (accountId && devices.findByAccountId(accountId)) || null;

						if (!device && (deviceId || accountId)) {
							result.warnings.push({ row, warning: `Device ${deviceId || `with account ${accountId}`} is unknown; the record was imported unassigned` });
						}

						input.device_ref = device ? device.id : null;
					}

					const ticketId = normalizeTicketId(input.ticket_id);

					if (!ticketId) {
						throw badRequest('ticket_id must be a decimal number below 2^64 or 16 hex digits');
					}

					input.ticket_id = ticketId;
					const existing = matchImport(input);

					if (existing && mode === 'skip') {
						result.skipped++;
						return;
					}

					// Each row in its own savepoint so a failing row leaves no partial changes
					db.transaction(() => {
						if (existing) {
							const values = parsePurchaseInput(app, input, existing, { importing: true });

							if (values.ticket_ref === undefined && !existing.ticket_ref) {
								const ticket = app.services.purchases.ticketForRecord({ ...existing, ...values }, null);

								if (ticket && ticket.platform === (values.platform || existing.platform)) {
									values.ticket_ref = ticket.id;
								}
							}

							updateRow(db, 'purchases', existing.id, values);
							result.updated++;
						} else {
							createPurchase(parsePurchaseInput(app, input, null, { importing: true }), { source: 'import' });
							result.created++;
						}
					});
				} catch (error) {
					if (!(error instanceof HttpError) && !/constraint/i.test(error.message)) {
						throw error;
					}

					result.errors.push({ row, error: error.message });
				}
			});
		});

		response.json(result);
	});

	// ---- Bulk actions / claim ----------------------------------------------------------

	router.post('/purchases/bulk', (request, response) => {
		const body = request.body || {};
		const ids = parseIds(body.ids);
		const action = body.action;

		if (!BULK_ACTIONS.includes(action)) {
			throw badRequest(`action must be one of ${BULK_ACTIONS.join(', ')}`);
		}

		const idList = JSON.stringify(ids);
		const now = Date.now();
		const inIds = 'id IN (SELECT value FROM json_each(:ids))';
		let device = null;

		if (action === 'assign') {
			device = resolveDevice(app, body);

			if (!device) {
				throw badRequest('Choose the device to assign the records to');
			}
		}

		const result = db.transaction(() => {
			const found = db.get(`SELECT COUNT(*) AS count FROM purchases WHERE ${inIds}`, { ids: idList }).count;
			let changed = 0;

			switch (action) {
				case 'assign':
					// Records of the other platform cannot belong to this device, nor
					// records of a ticket the device already has one for (one record per device and ticket)
					for (const row of db.all(`SELECT * FROM purchases WHERE ${inIds} AND platform = :platform ORDER BY id`, { ids: idList, platform: device.platform })) {
						const { purchases } = app.services;

						if (!purchases.conflictFor({ ...row, device_ref: device.id, ticket: purchases.ticketForRecord(row) }, row.id)) {
							changed += db.run('UPDATE OR IGNORE purchases SET device_ref = ?, updated_at = ? WHERE id = ?', [device.id, now, row.id]).changes;
						}
					}

					break;

				case 'unassign':
					changed = db.run(`UPDATE purchases SET device_ref = NULL, updated_at = :now WHERE ${inIds}`, { ids: idList, now }).changes;
					break;

				case 'revoke':
				case 'activate':
					changed = db.run(`UPDATE purchases SET status = :status, updated_at = :now WHERE ${inIds}`, {
						ids: idList, now, status: action === 'revoke' ? 'revoked' : 'active'
					}).changes;
					break;

				case 'delete':
					changed = db.run(`DELETE FROM purchases WHERE ${inIds}`, { ids: idList }).changes;
					break;
			}

			return { action, requested: ids.length, found, changed, skipped: found - changed };
		});

		if (device) {
			result.device = deviceSummary(device);
		}

		response.json(result);
	});

	// A record of each common ticket for each device: the ticket is the template, its bytes and ID stay as they are
	router.post('/purchases/issue', (request, response) => {
		const body = request.body || {};
		const { tickets, purchases, devices } = app.services;
		const chosen = new Map();

		if (body.ticket_refs !== undefined && body.titles !== undefined) {
			throw badRequest('Give ticket_refs or titles, not both');
		}

		if (body.titles !== undefined) {
			if (!Array.isArray(body.titles) || !body.titles.length || body.titles.length > MAX_BULK_IDS) {
				throw badRequest(`titles must be a list of 1 to ${MAX_BULK_IDS} title IDs`);
			}

			for (const value of body.titles) {
				const titleId = normalizeTitleId(String(value));
				const platform = titleId && platformForTitleId(titleId);
				const ticket = platform && tickets.findCommon(platform, titleId);

				if (!titleId) {
					throw badRequest(`"${String(value).slice(0, 40)}" is not a title ID (16 hex digits)`);
				}

				if (!ticket) {
					throw badRequest(`The ticket library has no common ticket for title ${titleId}`);
				}

				chosen.set(ticket.id, ticket);
			}
		} else {
			for (const id of parseIds(body.ticket_refs, 'ticket_refs')) {
				const ticket = tickets.get(id);

				if (!ticket) {
					throw badRequest(`Ticket file #${id} is not in the ticket library`);
				}

				if (ticket.kind !== 'common') {
					throw badRequest(`Ticket ${ticket.ticket_id} is a personal ticket: it belongs to one console and one record`);
				}

				chosen.set(ticket.id, ticket);
			}
		}

		let targets;

		if (body.devices === 'all') {
			targets = db.all('SELECT * FROM devices WHERE status IN (\'R\', \'T\') ORDER BY id');
		} else {
			if (!Array.isArray(body.devices) || !body.devices.length || body.devices.length > MAX_BULK_IDS) {
				throw badRequest('devices must be "all" or a list of DeviceIds / AccountIds');
			}

			targets = [...new Map(body.devices.map(value => {
				const device = typeof value === 'number' ? devices.findById(value) : resolveDevice(app, { device: value });

				if (!device) {
					throw badRequest(`No device matches "${String(value).slice(0, 40)}"`);
				}

				return [device.id, device];
			})).values()];
		}

		if (chosen.size * targets.length > MAX_ISSUED_RECORDS) {
			throw badRequest(`At most ${MAX_ISSUED_RECORDS} records can be created at once`);
		}

		const notes = optionalString(body, 'notes', { max: 10000 });
		const totals = { created: 0, reactivated: 0, existing: 0, skipped: 0 };

		db.transaction(() => {
			for (const ticket of chosen.values()) {
				const outcome = purchases.issue(ticket, targets, { notes });

				for (const key of Object.keys(totals)) {
					totals[key] += outcome[key];
				}
			}
		});

		app.logger.info(`[TICKETS] ${request.admin ? request.admin.username : 'admin'} issued ${chosen.size} common ticket(s) to ${targets.length} device(s): ${totals.created} record(s) created`);
		response.json({ tickets: chosen.size, devices: targets.length, ...totals });
	});

	router.post('/purchases/claim', (request, response) => {
		const { devices } = app.services;

		const result = db.transaction(() => {
			const now = Date.now();

			// Records without a ticket file link get the library ticket with the same ticket ID
			// (claimPurchases matches devices through the linked ticket's console ID)
			const linked = db.run(`UPDATE purchases SET updated_at = :now, ticket_ref = (
					SELECT t.id FROM tickets t WHERE t.title_id = purchases.title_id AND t.platform = purchases.platform AND (t.ticket_id = purchases.ticket_id OR (purchases.numbered = 1 AND t.kind = 'common'))
					ORDER BY t.kind = 'personal' DESC, COALESCE(t.title_version, 0) DESC, t.id DESC LIMIT 1)
				WHERE ticket_ref IS NULL AND EXISTS (
					SELECT 1 FROM tickets t WHERE t.title_id = purchases.title_id AND t.platform = purchases.platform AND (t.ticket_id = purchases.ticket_id OR (purchases.numbered = 1 AND t.kind = 'common')))`, { now }).changes;

			const rows = db.all('SELECT * FROM devices WHERE console_id IS NOT NULL ORDER BY id');
			const perDevice = [];
			let claimed = 0;

			for (const device of rows) {
				const count = devices.claimPurchases(device);

				if (count) {
					claimed += count;
					perDevice.push({ id: device.id, device_id: device.device_id, account_id: device.account_id, claimed: count });
				}
			}

			const unassigned = db.get('SELECT COUNT(*) AS count FROM purchases WHERE device_ref IS NULL').count;

			return { linked, devices: rows.length, claimed, unassigned, per_device: perDevice };
		});

		response.json(result);
	});

	// ---- Unknown ticket requests -------------------------------------------------------

	router.get('/purchases/unknown', (request, response) => {
		const where = [];
		const params = {};

		if (request.query.platform) {
			if (!isPlatform(request.query.platform)) {
				throw badRequest('platform must be wup or ctr');
			}

			where.push('u.platform = :platform');
			params.platform = request.query.platform;
		}

		const q = typeof request.query.q === 'string' ? request.query.q.trim().slice(0, 200) : '';

		if (q) {
			const like = ['u.ticket_id', 'u.device_id', 'd.account_id'].map(column => `${column} LIKE :q ESCAPE '\\'`);

			ticketIdSearchValues(q).forEach((ticketId, index) => {
				like.push(`u.ticket_id = :q_ticket${index}`);
				params[`q_ticket${index}`] = ticketId;
			});

			where.push(`(${like.join(' OR ')})`);
			params.q = `%${escapeLike(q)}%`;
		}

		const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
		const from = 'FROM unknown_ticket_requests u LEFT JOIN devices d ON d.device_id = u.device_id AND u.device_id <> \'\'';
		const { limit, offset } = pagination(request.query, 50);
		const total = db.get(`SELECT COUNT(*) AS count ${from} ${clause}`, params).count;
		const items = db.all(`SELECT u.*, d.id AS device_ref, d.account_id AS account_id, d.console_id AS device_console_id,
				d.status AS device_status, d.platform AS device_platform,
				${ANSWERING_RECORD} AS purchase_id,
				(SELECT COUNT(DISTINCT t.title_id) FROM tickets t WHERE t.ticket_id = u.ticket_id) AS library_title_count,
				(SELECT t.id FROM tickets t WHERE t.ticket_id = u.ticket_id ORDER BY t.id LIMIT 1) AS library_ticket_id,
				(SELECT t.title_id FROM tickets t WHERE t.ticket_id = u.ticket_id GROUP BY t.ticket_id HAVING COUNT(DISTINCT t.title_id) = 1) AS library_title_id
			${from} ${clause} ORDER BY u.last_seen_at DESC, u.id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset })
			.map(row => ({ ...row, ticket_id_hex: ticketIdHex(normalizeTicketId(row.ticket_id) || row.ticket_id) }));

		response.json({ items, total, limit, offset });
	});

	router.delete('/purchases/unknown', (request, response) => {
		const removed = db.run('DELETE FROM unknown_ticket_requests').changes;

		response.json({ ok: true, removed });
	});

	router.delete('/purchases/unknown/:id', (request, response) => {
		const removed = db.run('DELETE FROM unknown_ticket_requests WHERE id = ?', [intParam(request.params.id)]).changes;

		if (!removed) {
			throw notFound('Unknown ticket request not found');
		}

		response.json({ ok: true });
	});

	router.post('/purchases/unknown/:id/resolve', (request, response) => {
		const entry = db.get('SELECT * FROM unknown_ticket_requests WHERE id = ?', [intParam(request.params.id)]);

		if (!entry) {
			throw notFound('Unknown ticket request not found');
		}

		const ticketId = normalizeTicketId(entry.ticket_id);

		if (!ticketId) {
			throw badRequest(`"${entry.ticket_id}" is not a valid ticket ID; dismiss this entry instead`);
		}

		const body = { ...(request.body || {}), ticket_id: ticketId };
		const { purchases, devices } = app.services;

		const result = db.transaction(() => {
			// Default to the console that asked for the ticket
			if (resolveDevice(app, body) === undefined && entry.device_id) {
				const asker = devices.findByDeviceId(entry.device_id);

				if (asker) {
					body.device_ref = asker.id;
				}
			}

			// The asking console's platform picks between library tickets, or decides it for odd title IDs
			const titleId = normalizeTitleId(body.title_id || '');

			if (!body.platform && isPlatform(entry.platform) && (!titleId || !platformForTitleId(titleId))) {
				body.platform = entry.platform;
			}

			const answer = db.get(`SELECT ${ANSWERING_RECORD} AS id FROM unknown_ticket_requests u
				LEFT JOIN devices d ON d.device_id = u.device_id AND u.device_id <> '' WHERE u.id = ?`, [entry.id]);
			let purchase = answer && answer.id ? purchases.get(answer.id) : null;
			let created = false;

			try {
				if (!purchase) {
					purchase = createPurchase(parsePurchaseInput(app, body, null), { source: 'unknown-request' });
					created = true;
				}
			} catch (error) {
				// The ticket has its record already: the request is answered by that one
				if (!error.purchase) {
					throw error;
				}

				purchase = error.purchase;
			}

			// A common ticket's record answers this console only; any other record answers every request for the ID
			const file = purchases.ticketForRecord(purchase);
			const removed = file && file.kind === 'common'
				? db.run('DELETE FROM unknown_ticket_requests WHERE id = ? OR (ticket_id IN (?, ?) AND device_id = ?)', [entry.id, entry.ticket_id, ticketId, entry.device_id]).changes
				: db.run('DELETE FROM unknown_ticket_requests WHERE id = ? OR ticket_id IN (?, ?)', [entry.id, entry.ticket_id, ticketId]).changes;

			return { purchase: selectOne(purchase.id), created, removed };
		});

		response.status(result.created ? 201 : 200).json(result);
	});

	// ---- Records -----------------------------------------------------------------------

	router.post('/purchases', (request, response) => {
		const values = parsePurchaseInput(app, request.body, null);
		const purchase = createPurchase(values, { source: 'manual' });

		response.status(201).json(detail(purchase.id));
	});

	router.get('/purchases/:id', (request, response) => {
		const purchase = requirePurchase(request.params.id);

		response.json(detail(purchase.id));
	});

	router.put('/purchases/:id', (request, response) => {
		const existing = requirePurchase(request.params.id);
		const values = parsePurchaseInput(app, request.body, existing);

		updateRow(db, 'purchases', existing.id, values);
		response.json(detail(existing.id));
	});

	router.delete('/purchases/:id', (request, response) => {
		const purchase = requirePurchase(request.params.id);

		db.run('DELETE FROM purchases WHERE id = ?', [purchase.id]);
		response.json({ ok: true });
	});
};

// Exposed for the ticket library API and tests
module.exports.ticketIdHex = ticketIdHex;
module.exports.ticketIdSearchValues = ticketIdSearchValues;
module.exports.deviceSummary = deviceSummary;
module.exports.parseCsv = parseCsv;
