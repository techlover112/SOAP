// CAS (CatalogingSOAP) catalogue: items, title attributes, content sets and groups, messages,
// points pricings, cash replenish amounts, eCard items and pricings, country migrate attributes.
// Shared by the CAS SOAP handler, ECS (prices) and the web UI.
//
// Cross-area contract (implementation brief):
//   getItem(platform, itemId)            -> { item_id, platform, title_id, item_code, name, license_kind,
//                                            price_amount, currency, limits: [{ Limits, LimitKind }], ... } | null
//   findItemsForTitle(platform, titleId) -> array of the same (visible items first)
//
// Admin CRUD goes through a small generic layer: every table is described in ENTITIES (fields,
// validation, filters) and handled by list/get/create/update/remove(entity, ...). Validation
// errors carry .status = 400 (404 / 409 for missing rows / conflicts), which the admin API's
// error handler sends as JSON.

const fs = require('fs');
const settingsModule = require('../database/settings');
const { parseTmd } = require('../lib/binary');
const { normalizeTitleId, platformForTitleId, isPlatform, CATEGORIES } = require('../lib/platforms');

settingsModule.define('cas.requireApplicationId', {
	group: 'CAS',
	default: false,
	description: 'Require ApplicationId and TIN on GetContentSizes like Nintendo\'s server (errors 1703 / 1711; malformed values 1704 / 1712). Off by default: only the 3DS client is documented (cleaninty: "its a must"), the Wii U request is unknown, and the content sizes are not secret.'
});

settingsModule.define('cas.applicationTins', {
	group: 'CAS',
	type: 'json',
	default: {},
	description: 'With cas.requireApplicationId on: accepted ApplicationId -> TIN pairs, e.g. { "0004013000002c02": "1234" } (error 1710 otherwise). Empty = any well-formed pair.'
});

settingsModule.define('cas.strictAttributeFilters', {
	group: 'CAS',
	default: false,
	description: 'AttributeFilters exclude entries that do not have the attribute at all. Off: a filter only excludes entries whose attribute has another value (the 3DS always sends TitleType/TitleKind filters that items rarely carry; shopdeck ignores them).'
});

settingsModule.define('cas.maxListResults', {
	group: 'CAS',
	default: 1000,
	description: 'Largest number of entries one CAS listing returns (also used when a console sends no or a zero ListResultLimit).'
});

settingsModule.define('cas.enableMigrateTitle', {
	group: 'CAS',
	default: true,
	description: 'EnableMigrateTitle sent by GetCountryMigrateAttributes for countries without their own row.'
});

settingsModule.define('cas.enableMigrateAccount', {
	group: 'CAS',
	default: true,
	description: 'EnableMigrateAccount sent by GetCountryMigrateAttributes for countries without their own row.'
});

settingsModule.define('cas.maxCashBalance', {
	group: 'CAS',
	default: 25000,
	description: 'MaxCashBalance (smallest currency unit) sent by ListCashReplenishAmounts when ecs.maxBalance is 0 (no limit). 25000 = 250.00, the eShop\'s funds limit.'
});

// LicenseKind values 3DS NIM accepts (cleaninty types.py:309-310)
const LICENSE_KINDS = ['PERMANENT', 'DEMO', 'TRIAL', 'RENTAL', 'SUBSCRIPT', 'SERVICE'];

// LimitKind values seen in clients/servers (cleaninty types.py:277: PR TR DR SR LR ET; shopdeck: CR).
// Any 1-4 character code is accepted.
const LIMIT_KINDS = ['PR', 'TR', 'DR', 'SR', 'LR', 'ET', 'CR'];

const MAX_ITEM_ID = 0x7FFFFFFF;
const MAX_JSON_ENTRIES = 256;

// ---- Errors ------------------------------------------------------------------------

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	error.expose = true;

	return error;
}

const invalid = message => httpError(400, message);

// ---- Value validators (admin input) --------------------------------------------------

const isBlank = value => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

function toInt(value, name, min, max) {
	const number = typeof value === 'string' ? Number(value.trim()) : value;

	if (typeof number !== 'number' || !Number.isInteger(number)) {
		throw invalid(`${name} must be a whole number`);
	}

	if ((min !== undefined && number < min) || (max !== undefined && number > max)) {
		throw invalid(`${name} must be between ${min} and ${max}`);
	}

	return number;
}

function toText(value, name, max) {
	if (typeof value !== 'string' && typeof value !== 'number') {
		throw invalid(`${name} must be text`);
	}

	const text = String(value).trim();

	if (text.length > max) {
		throw invalid(`${name} is too long (at most ${max} characters)`);
	}

	return text;
}

function toBool(value, name) {
	if (value === true || value === 1 || value === '1' || value === 'true') {
		return 1;
	}

	if (value === false || value === 0 || value === '0' || value === 'false') {
		return 0;
	}

	throw invalid(`${name} must be true or false`);
}

function toJsonArray(value, name) {
	let list = value;

	if (typeof list === 'string') {
		try {
			list = JSON.parse(list);
		} catch {
			throw invalid(`${name} is not valid JSON`);
		}
	}

	if (list === null) {
		return [];
	}

	if (!Array.isArray(list)) {
		throw invalid(`${name} must be a list`);
	}

	if (list.length > MAX_JSON_ENTRIES) {
		throw invalid(`${name} has too many entries (at most ${MAX_JSON_ENTRIES})`);
	}

	return list;
}

/** Read a key of an entry case-insensitively ({ Name } or { name }). */
function pick(entry, ...keys) {
	for (const key of keys) {
		for (const candidate of [key, key.toLowerCase(), key[0].toLowerCase() + key.slice(1)]) {
			if (Object.prototype.hasOwnProperty.call(entry, candidate)) {
				return entry[candidate];
			}
		}
	}

	return undefined;
}

const ATTRIBUTE_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

/** [{ Name, Value }] from a list of pairs or a { name: value } object. */
function toAttributes(value, name = 'attributes') {
	let list = value;

	if (typeof list === 'string') {
		try {
			list = JSON.parse(list);
		} catch {
			throw invalid(`${name} is not valid JSON`);
		}
	}

	if (list && typeof list === 'object' && !Array.isArray(list)) {
		list = Object.entries(list).map(([key, entry]) => ({ Name: key, Value: entry }));
	}

	return toJsonArray(list, name).map((entry, index) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw invalid(`${name}[${index}] must be { "Name": "...", "Value": "..." }`);
		}

		const key = pick(entry, 'Name');
		const raw = pick(entry, 'Value');

		if (typeof key !== 'string' || !ATTRIBUTE_NAME.test(key)) {
			throw invalid(`${name}[${index}].Name must be 1-64 letters, digits or . _ : -`);
		}

		if (raw !== undefined && raw !== null && typeof raw === 'object') {
			throw invalid(`${name}[${index}].Value must be text`);
		}

		const text = raw === undefined || raw === null ? '' : String(raw);

		if (text.length > 1024) {
			throw invalid(`${name}[${index}].Value is too long`);
		}

		return { Name: key, Value: text };
	});
}

/** [{ Limits: u32, LimitKind: 1-4 characters }] (cleaninty _content_limit_parser). */
function toLimits(value, name = 'limits') {
	return toJsonArray(value, name).map((entry, index) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw invalid(`${name}[${index}] must be { "Limits": 1, "LimitKind": "PR" }`);
		}

		const limits = toInt(pick(entry, 'Limits', 'Limit', 'Value'), `${name}[${index}].Limits`, 0, 0xFFFFFFFF);
		const kind = pick(entry, 'LimitKind', 'Kind');

		if (typeof kind !== 'string' || !/^[A-Za-z0-9]{1,4}$/.test(kind)) {
			throw invalid(`${name}[${index}].LimitKind must be 1-4 letters (e.g. ${LIMIT_KINDS.join(', ')})`);
		}

		return { Limits: limits, LimitKind: kind.toUpperCase() };
	});
}

/** [{ Name, Rating, Age, Descriptors }] (all four are required by cleaninty's parser). */
function toRatings(value, name = 'ratings') {
	return toJsonArray(value, name).map((entry, index) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw invalid(`${name}[${index}] must be { "Name": "ESRB", "Rating": "E", "Age": 6, "Descriptors": "" }`);
		}

		const ratingName = pick(entry, 'Name');
		const rating = pick(entry, 'Rating');
		const age = pick(entry, 'Age');
		const descriptors = pick(entry, 'Descriptors');

		if (typeof ratingName !== 'string' || !ratingName.trim() || ratingName.length > 64) {
			throw invalid(`${name}[${index}].Name is required (at most 64 characters)`);
		}

		return {
			Name: ratingName.trim(),
			Rating: isBlank(rating) ? '' : toText(rating, `${name}[${index}].Rating`, 64),
			Age: isBlank(age) ? 0 : toInt(age, `${name}[${index}].Age`, -1, 255),
			Descriptors: isBlank(descriptors) ? '' : toText(descriptors, `${name}[${index}].Descriptors`, 1024)
		};
	});
}

/** Content indexes: unique u16 values, sorted. */
function toIndexes(value, name = 'content_indexes') {
	let list = value;

	if (typeof list === 'string' && !list.trim().startsWith('[')) {
		list = list.split(/[\s,]+/).filter(Boolean);
	}

	const indexes = toJsonArray(list, name).map((entry, index) => toInt(entry, `${name}[${index}]`, 0, 0xFFFF));

	return [...new Set(indexes)].sort((a, b) => a - b);
}

/** Country codes (ISO 3166-1 alpha-2), unique. */
function toCountries(value, name = 'countries') {
	let list = value;

	if (typeof list === 'string' && !list.trim().startsWith('[')) {
		list = list.split(/[\s,]+/).filter(Boolean);
	}

	const codes = toJsonArray(list, name).map((entry, index) => {
		const code = typeof entry === 'string' ? entry.trim().toUpperCase() : '';

		if (!/^[A-Z]{2}$/.test(code)) {
			throw invalid(`${name}[${index}] must be a 2-letter country code`);
		}

		return code;
	});

	return [...new Set(codes)];
}

/** Item / pricing amount: "1000" (smallest unit) or "10.50" (major units), at most 31 characters. */
function toAmount(value, name) {
	const text = toText(value, name, 31);

	if (!/^\d{1,15}(\.\d{1,6})?$/.test(text)) {
		throw invalid(`${name} must be a non-negative amount such as 1000 or 10.50`);
	}

	return text;
}

function toCurrency(value, name) {
	const text = toText(value, name, 16).toUpperCase();

	if (!/^[A-Z][A-Z0-9_]{1,15}$/.test(text)) {
		throw invalid(`${name} must be a currency code such as USD, EUR or CREDIT`);
	}

	return text;
}

function toCountry(value, name, { any = false } = {}) {
	const text = toText(value, name, 2).toUpperCase();

	if (any && text === '*') {
		return text;
	}

	if (!/^[A-Z]{2}$/.test(text)) {
		throw invalid(`${name} must be a 2-letter country code${any ? ' or *' : ''}`);
	}

	return text;
}

function toLanguage(value, name) {
	const text = toText(value, name, 8).toLowerCase();

	if (!/^[a-z]{2}$/.test(text)) {
		throw invalid(`${name} must be a 2-letter language code such as en`);
	}

	return text;
}

function toTimestamp(value, name) {
	if (typeof value === 'number') {
		return toInt(value, name, 0, 8.64e15);
	}

	const text = String(value).trim();

	if (/^\d+$/.test(text)) {
		return toInt(Number(text), name, 0, 8.64e15);
	}

	const parsed = Date.parse(text);

	if (!Number.isFinite(parsed)) {
		throw invalid(`${name} must be a date`);
	}

	return parsed;
}

/** eCard type code (ListECardItems ECardIdentifier, < 64 bytes in UTF-8: cleaninty cas.py:383). */
function toECardType(value, name) {
	const text = toText(value, name, 63);

	if (!text || Buffer.byteLength(text, 'utf8') > 63 || [...text].some(character => character.charCodeAt(0) < 0x20)) {
		throw invalid(`${name} must be 1-63 bytes of text`);
	}

	return text;
}

// Field kinds: convert(value, name, field) -> stored value (null allowed when not required)
const KINDS = {
	platform: (value, name) => {
		if (!isPlatform(value)) {
			throw invalid(`${name} must be wup or ctr`);
		}

		return value;
	},
	platformAny: (value, name) => {
		if (value !== '*' && !isPlatform(value)) {
			throw invalid(`${name} must be *, wup or ctr`);
		}

		return value;
	},
	titleId: (value, name) => {
		const id = normalizeTitleId(value);

		if (!id) {
			throw invalid(`${name} must be 16 hex digits`);
		}

		return id;
	},
	int: (value, name, field) => toInt(value, name, field.min, field.max),
	text: (value, name, field) => {
		const text = toText(value, name, field.max || 200);

		if (field.pattern && text && !field.pattern.test(text)) {
			throw invalid(field.message || `${name} is invalid`);
		}

		return text === '' ? null : text;
	},
	bool: toBool,
	enum: (value, name, field) => {
		const text = String(value).trim().toUpperCase();

		if (!field.values.includes(text)) {
			throw invalid(`${name} must be one of ${field.values.join(', ')}`);
		}

		return text;
	},
	amount: toAmount,
	currency: toCurrency,
	country: (value, name) => toCountry(value, name),
	countryAny: (value, name) => toCountry(value, name, { any: true }),
	language: toLanguage,
	timestamp: toTimestamp,
	ecardType: toECardType,
	attributes: value => JSON.stringify(toAttributes(value)),
	limits: value => JSON.stringify(toLimits(value)),
	ratings: value => JSON.stringify(toRatings(value)),
	indexes: value => JSON.stringify(toIndexes(value)),
	countries: value => {
		const list = toCountries(value);

		return list.length ? JSON.stringify(list) : null;
	}
};

const JSON_KINDS = new Set(['attributes', 'limits', 'ratings', 'indexes', 'countries']);
const SORT_FIELD = { kind: 'int', min: -1e9, max: 1e9, default: 0 };

// ---- Entity definitions --------------------------------------------------------------------
//   fields:  column -> { kind, required, default, ... }   (only these columns can be written)
//   filters: query key -> column (exact match after validation with the column's kind)
//   search:  columns searched with LIKE by ?search=
//   order:   ORDER BY of admin listings

const ENTITIES = {
	items: {
		table: 'cas_items',
		label: 'Item',
		fields: {
			platform: { kind: 'platform', required: true },
			item_id: { kind: 'int', min: 0, max: MAX_ITEM_ID },
			title_id: { kind: 'titleId', required: true },
			item_code: { kind: 'text', max: 20, pattern: /^[\x21-\x7e]+$/, message: 'item_code must be at most 20 printable characters without spaces' },
			name: { kind: 'text', max: 200 },
			license_kind: { kind: 'enum', values: LICENSE_KINDS, default: 'PERMANENT' },
			price_amount: { kind: 'amount', default: '0' },
			currency: { kind: 'currency' },
			limits: { kind: 'limits' },
			attributes: { kind: 'attributes' },
			ratings: { kind: 'ratings' },
			title_included: { kind: 'bool', default: 1 },
			content_indexes: { kind: 'indexes' },
			title_version: { kind: 'int', min: 0, max: 0xFFFF },
			initial_purchase_only: { kind: 'bool', default: 0 },
			visible: { kind: 'bool', default: 1 },
			countries: { kind: 'countries' },
			sort: SORT_FIELD,
			notes: { kind: 'text', max: 2000 }
		},
		filters: { platform: 'platform', title_id: 'title_id', visible: 'visible', item_id: 'item_id' },
		search: ['name', 'item_code', 'title_id', 'notes'],
		order: 'platform, title_id, sort, item_id'
	},
	titleAttributes: {
		table: 'cas_title_attributes',
		label: 'Title attributes',
		fields: {
			platform: { kind: 'platform', required: true },
			title_id: { kind: 'titleId', required: true },
			attributes: { kind: 'attributes' },
			ratings: { kind: 'ratings' }
		},
		filters: { platform: 'platform', title_id: 'title_id' },
		search: ['title_id'],
		order: 'platform, title_id'
	},
	contentSets: {
		table: 'cas_content_sets',
		label: 'Content set',
		fields: {
			platform: { kind: 'platform', required: true },
			title_id: { kind: 'titleId', required: true },
			name: { kind: 'text', max: 200, required: true },
			title_included: { kind: 'bool', default: 0 },
			content_indexes: { kind: 'indexes' },
			attributes: { kind: 'attributes' },
			ratings: { kind: 'ratings' },
			visible: { kind: 'bool', default: 1 },
			sort: SORT_FIELD,
			notes: { kind: 'text', max: 2000 }
		},
		filters: { platform: 'platform', title_id: 'title_id', visible: 'visible' },
		search: ['name', 'title_id', 'notes'],
		order: 'platform, title_id, sort, id'
	},
	groups: {
		table: 'cas_content_set_groups',
		label: 'Content set group',
		fields: {
			platform: { kind: 'platform', required: true },
			title_id: { kind: 'titleId' },
			name: { kind: 'text', max: 200, required: true },
			size: { kind: 'int', min: 0, max: 0xFFFFFFFF },
			sort: SORT_FIELD,
			notes: { kind: 'text', max: 2000 }
		},
		filters: { platform: 'platform', title_id: 'title_id' },
		search: ['name', 'title_id', 'notes'],
		order: 'platform, sort, name, id'
	},
	messages: {
		table: 'cas_messages',
		label: 'Message',
		fields: {
			platform: { kind: 'platformAny', default: '*' },
			language: { kind: 'language' },
			country: { kind: 'country' },
			type: { kind: 'text', max: 32, pattern: /^[A-Za-z0-9_.-]+$/, message: 'type must be letters, digits or . _ -', default: 'INFO' },
			text: { kind: 'text', max: 4000, required: true },
			starts_at: { kind: 'timestamp' },
			ends_at: { kind: 'timestamp' },
			enabled: { kind: 'bool', default: 1 },
			sort: SORT_FIELD
		},
		filters: { platform: 'platform', language: 'language', country: 'country', enabled: 'enabled' },
		search: ['text', 'type'],
		order: 'sort, id'
	},
	pointsPricings: {
		table: 'cas_points_pricings',
		label: 'Points pricing',
		fields: {
			platform: { kind: 'platformAny', default: '*' },
			country: { kind: 'country' },
			item_id: { kind: 'int', min: 0, max: MAX_ITEM_ID, required: true },
			points: { kind: 'int', min: 0, max: 0x7FFFFFFF, required: true },
			price_amount: { kind: 'amount', required: true },
			currency: { kind: 'currency' },
			license_kind: { kind: 'enum', values: LICENSE_KINDS, default: 'SERVICE' },
			enabled: { kind: 'bool', default: 1 },
			sort: SORT_FIELD
		},
		filters: { platform: 'platform', country: 'country', enabled: 'enabled' },
		search: ['currency', 'country'],
		order: 'platform, country, sort, points, id'
	},
	replenishAmounts: {
		table: 'cas_cash_replenish_amounts',
		label: 'Cash replenish amount',
		fields: {
			platform: { kind: 'platformAny', default: '*' },
			country: { kind: 'country' },
			currency: { kind: 'currency', required: true },
			amount: { kind: 'int', min: 1, max: 1e12, required: true },
			enabled: { kind: 'bool', default: 1 },
			sort: SORT_FIELD
		},
		filters: { platform: 'platform', country: 'country', currency: 'currency', enabled: 'enabled' },
		search: ['currency', 'country'],
		order: 'currency, country, sort, amount, id'
	},
	ecardItems: {
		table: 'cas_ecard_items',
		label: 'eCard item',
		fields: {
			ecard_type: { kind: 'ecardType', required: true },
			// Required: given directly or as platform + item_id (resolved by the hook)
			item_ref: { kind: 'int', min: 1, max: Number.MAX_SAFE_INTEGER },
			sort: SORT_FIELD,
			notes: { kind: 'text', max: 2000 }
		},
		filters: { ecard_type: 'ecard_type', item_ref: 'item_ref' },
		search: ['ecard_type', 'notes'],
		order: 'ecard_type, sort, id'
	},
	ecardPricings: {
		table: 'cas_ecard_item_pricings',
		label: 'eCard item pricing',
		fields: {
			ecard_type: { kind: 'ecardType', required: true },
			item_ref: { kind: 'int', min: 1, max: Number.MAX_SAFE_INTEGER },
			price_amount: { kind: 'amount', default: '0' },
			currency: { kind: 'currency' },
			license_kind: { kind: 'enum', values: LICENSE_KINDS },
			limits: { kind: 'limits' }
		},
		filters: { ecard_type: 'ecard_type', item_ref: 'item_ref' },
		search: ['ecard_type'],
		order: 'ecard_type, id'
	},
	migrateAttributes: {
		table: 'cas_country_migrate_attributes',
		label: 'Country migrate attributes',
		fields: {
			country: { kind: 'countryAny', required: true },
			enable_migrate_title: { kind: 'bool', default: 1 },
			enable_migrate_account: { kind: 'bool', default: 1 },
			attributes: { kind: 'attributes' },
			notes: { kind: 'text', max: 2000 }
		},
		filters: { country: 'country' },
		search: ['country', 'notes'],
		order: 'CASE WHEN country = \'*\' THEN 0 ELSE 1 END, country'
	}
};

const BOOL_COLUMNS = new Set(Object.values(ENTITIES).flatMap(entity => Object.entries(entity.fields).filter(([, field]) => field.kind === 'bool').map(([column]) => column)));

function parseJsonColumn(text, fallback = []) {
	if (text === null || text === undefined || text === '') {
		return fallback;
	}

	try {
		const value = JSON.parse(text);

		return value === null ? fallback : value;
	} catch {
		return fallback;
	}
}

/** Row -> JSON for the API (JSON columns parsed, flags as booleans). */
function rowJson(entity, row) {
	if (!row) {
		return null;
	}

	const out = { ...row };

	for (const [column, field] of Object.entries(entity.fields)) {
		if (JSON_KINDS.has(field.kind)) {
			out[column] = parseJsonColumn(row[column], field.kind === 'countries' ? null : []);
		} else if (BOOL_COLUMNS.has(column) && row[column] !== null && row[column] !== undefined) {
			out[column] = Boolean(row[column]);
		}
	}

	return out;
}

function create(app) {
	const { db, settings } = app;
	const tmdCache = new Map();

	function getEntity(name) {
		const entity = ENTITIES[name];

		if (!entity) {
			throw new Error(`Unknown CAS entity ${name}`);
		}

		return entity;
	}

	/** Validate the writable fields of a body. partial: only the keys present are checked. */
	function cleanValues(entity, body, { partial }) {
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw invalid('Send a JSON object');
		}

		const values = {};

		for (const [column, field] of Object.entries(entity.fields)) {
			const present = Object.prototype.hasOwnProperty.call(body, column) && body[column] !== undefined;

			if (!present) {
				if (!partial) {
					if (field.required) {
						throw invalid(`${column} is required`);
					}

					values[column] = field.default !== undefined ? field.default : null;
				}

				continue;
			}

			const value = body[column];

			if (JSON_KINDS.has(field.kind) && (value === null || (typeof value === 'string' && value.trim() === ''))) {
				values[column] = KINDS[field.kind](null, column, field);
				continue;
			}

			if (isBlank(value)) {
				if (field.required) {
					throw invalid(`${column} is required`);
				}

				values[column] = field.default !== undefined ? field.default : null;
				continue;
			}

			values[column] = KINDS[field.kind](value, column, field);
		}

		return values;
	}

	function rowById(entity, id) {
		return db.get(`SELECT * FROM ${entity.table} WHERE id = ?`, [id]);
	}

	function itemRow(ref) {
		return db.get('SELECT * FROM cas_items WHERE id = ?', [ref]);
	}

	// ---- Entity hooks: cross-field checks and relations --------------------------------

	function checkTitlePlatform(values, existing) {
		const platform = values.platform !== undefined ? values.platform : existing && existing.platform;
		const titleId = values.title_id !== undefined ? values.title_id : existing && existing.title_id;
		const owner = titleId ? platformForTitleId(titleId) : null;

		if (owner && platform && owner !== platform) {
			throw invalid(`Title ID ${titleId} is a ${owner === 'wup' ? 'Wii U' : '3DS'} title`);
		}
	}

	/** Resolve { item_ref } or { platform, item_id } of a body to cas_items.id (values.item_ref). */
	function resolveItemRef(body, values, { partial }) {
		if (body && !isBlank(body.item_id) && (values.item_ref === undefined || values.item_ref === null)) {
			const platform = body.platform;

			if (!isPlatform(platform)) {
				throw invalid('platform (wup or ctr) is required with item_id');
			}

			const itemId = toInt(body.item_id, 'item_id', 0, MAX_ITEM_ID);
			const row = db.get('SELECT id FROM cas_items WHERE platform = ? AND item_id = ?', [platform, itemId]);

			if (!row) {
				throw invalid(`There is no ${platform} item ${itemId}`);
			}

			values.item_ref = row.id;
			return;
		}

		if (values.item_ref !== undefined && values.item_ref !== null) {
			if (!itemRow(values.item_ref)) {
				throw invalid(`Item ${values.item_ref} does not exist`);
			}

			return;
		}

		if (!partial || values.item_ref === null) {
			throw invalid('item_ref, or platform and item_id, is required');
		}
	}

	/** Moving an entry to the other platform would break its links (items, content sets): refuse. */
	function keepPlatform(values, existing) {
		if (existing && values.platform !== undefined && values.platform !== existing.platform) {
			throw invalid('platform cannot be changed; create a new entry for the other platform');
		}
	}

	const HOOKS = {
		items: {
			prepare(values, existing) {
				keepPlatform(values, existing);
				checkTitlePlatform(values, existing);

				if (!existing && (values.item_id === null || values.item_id === undefined)) {
					values.item_id = service.nextItemId(values.platform);
				}

				const platform = values.platform !== undefined ? values.platform : existing.platform;
				const itemId = values.item_id !== undefined && values.item_id !== null ? values.item_id : existing && existing.item_id;

				if (existing && values.item_id === null) {
					throw invalid('item_id cannot be empty');
				}

				const clash = db.get('SELECT id FROM cas_items WHERE platform = ? AND item_id = ? AND id != ?', [platform, itemId, existing ? existing.id : -1]);

				if (clash) {
					throw httpError(409, `ItemId ${itemId} is already used by another ${platform} item`);
				}
			}
		},
		titleAttributes: {
			prepare(values, existing) {
				keepPlatform(values, existing);
				checkTitlePlatform(values, existing);
				const platform = values.platform !== undefined ? values.platform : existing.platform;
				const titleId = values.title_id !== undefined ? values.title_id : existing.title_id;
				const clash = db.get('SELECT id FROM cas_title_attributes WHERE platform = ? AND title_id = ? AND id != ?', [platform, titleId, existing ? existing.id : -1]);

				if (clash) {
					throw httpError(409, `${titleId} already has CAS attributes`);
				}
			}
		},
		contentSets: {
			prepare(values, existing, body) {
				keepPlatform(values, existing);
				checkTitlePlatform(values, existing);
				const platform = values.platform !== undefined ? values.platform : existing.platform;

				if (body.item_ids !== undefined) {
					const ids = toJsonArray(body.item_ids === '' ? [] : body.item_ids, 'item_ids').map((entry, index) => toInt(entry, `item_ids[${index}]`, 0, MAX_ITEM_ID));
					const refs = [];

					for (const itemId of [...new Set(ids)]) {
						const row = db.get('SELECT id FROM cas_items WHERE platform = ? AND item_id = ?', [platform, itemId]);

						if (!row) {
							throw invalid(`There is no ${platform} item ${itemId}`);
						}

						refs.push(row.id);
					}

					return { itemRefs: refs };
				}

				return {};
			},
			relate(id, extra) {
				if (extra.itemRefs) {
					db.run('DELETE FROM cas_content_set_items WHERE content_set_id = ?', [id]);

					for (const ref of extra.itemRefs) {
						db.run('INSERT INTO cas_content_set_items (content_set_id, item_ref) VALUES (?, ?)', [id, ref]);
					}
				}
			},
			decorate(row) {
				const items = db.all(`SELECT i.item_id FROM cas_content_set_items m JOIN cas_items i ON i.id = m.item_ref
					WHERE m.content_set_id = ? ORDER BY i.sort, i.item_id`, [row.id]);

				return { ...row, item_ids: items.map(item => item.item_id) };
			}
		},
		groups: {
			prepare(values, existing, body) {
				keepPlatform(values, existing);
				checkTitlePlatform(values, existing);
				const platform = values.platform !== undefined ? values.platform : existing.platform;

				if (body.content_set_ids !== undefined) {
					const ids = toJsonArray(body.content_set_ids === '' ? [] : body.content_set_ids, 'content_set_ids')
						.map((entry, index) => toInt(entry, `content_set_ids[${index}]`, 1, Number.MAX_SAFE_INTEGER));

					for (const setId of ids) {
						const set = db.get('SELECT platform FROM cas_content_sets WHERE id = ?', [setId]);

						if (!set) {
							throw invalid(`Content set ${setId} does not exist`);
						}

						if (set.platform !== platform) {
							throw invalid(`Content set ${setId} belongs to the other platform`);
						}
					}

					return { members: [...new Set(ids)] };
				}

				return {};
			},
			relate(id, extra) {
				if (extra.members) {
					db.run('DELETE FROM cas_content_set_group_members WHERE group_id = ?', [id]);

					for (const setId of extra.members) {
						db.run('INSERT INTO cas_content_set_group_members (group_id, content_set_id) VALUES (?, ?)', [id, setId]);
					}
				}
			},
			decorate(row) {
				const members = db.all('SELECT content_set_id FROM cas_content_set_group_members WHERE group_id = ? ORDER BY content_set_id', [row.id]);
				const visible = db.get(`SELECT COUNT(*) AS count FROM cas_content_set_group_members m
					JOIN cas_content_sets s ON s.id = m.content_set_id WHERE m.group_id = ? AND s.visible = 1`, [row.id]).count;

				return { ...row, content_set_ids: members.map(member => member.content_set_id), effective_size: row.size === null ? visible : row.size };
			}
		},
		messages: {
			prepare(values, existing) {
				const starts = values.starts_at !== undefined ? values.starts_at : existing && existing.starts_at;
				const ends = values.ends_at !== undefined ? values.ends_at : existing && existing.ends_at;

				if (starts && ends && ends <= starts) {
					throw invalid('ends_at must be after starts_at');
				}
			}
		},
		ecardItems: {
			prepare(values, existing, body, options) {
				resolveItemRef(body, values, options);
				const type = values.ecard_type !== undefined ? values.ecard_type : existing.ecard_type;
				const ref = values.item_ref !== undefined ? values.item_ref : existing.item_ref;
				const clash = db.get('SELECT id FROM cas_ecard_items WHERE ecard_type = ? AND item_ref = ? AND id != ?', [type, ref, existing ? existing.id : -1]);

				if (clash) {
					throw httpError(409, `eCard type ${type} already lists this item`);
				}
			},
			decorate: row => ({ ...row, item: service.itemSummary(row.item_ref) })
		},
		ecardPricings: {
			prepare(values, existing, body, options) {
				resolveItemRef(body, values, options);
				const type = values.ecard_type !== undefined ? values.ecard_type : existing.ecard_type;
				const ref = values.item_ref !== undefined ? values.item_ref : existing.item_ref;
				const clash = db.get('SELECT id FROM cas_ecard_item_pricings WHERE ecard_type = ? AND item_ref = ? AND id != ?', [type, ref, existing ? existing.id : -1]);

				if (clash) {
					throw httpError(409, `eCard type ${type} already has a pricing for this item`);
				}
			},
			decorate: row => ({ ...row, item: service.itemSummary(row.item_ref) })
		},
		migrateAttributes: {
			prepare(values, existing) {
				const country = values.country !== undefined ? values.country : existing.country;
				const clash = db.get('SELECT id FROM cas_country_migrate_attributes WHERE country = ? AND id != ?', [country, existing ? existing.id : -1]);

				if (clash) {
					throw httpError(409, `There already is a row for ${country}`);
				}
			}
		}
	};

	function decorate(name, row) {
		const entity = getEntity(name);
		const json = rowJson(entity, row);
		const hooks = HOOKS[name] || {};

		return json && hooks.decorate ? hooks.decorate(json) : json;
	}

	/** Item JSON in the shape of the cross-area contract (plus the other columns). */
	function publicItem(row) {
		if (!row) {
			return null;
		}

		const item = rowJson(ENTITIES.items, row);

		item.item_id = Number(row.item_id);
		item.limits = Array.isArray(item.limits) ? item.limits : [];
		item.attributes = Array.isArray(item.attributes) ? item.attributes : [];
		item.ratings = Array.isArray(item.ratings) ? item.ratings : [];
		item.content_indexes = Array.isArray(item.content_indexes) ? item.content_indexes : [];

		return item;
	}

	/** Title row of the title database, or undefined. */
	function titleRow(platform, titleId) {
		return db.get('SELECT * FROM titles WHERE platform = ? AND title_id = ?', [platform, titleId]);
	}

	const service = {
		LICENSE_KINDS,
		LIMIT_KINDS,
		ENTITIES,
		ENTITY_NAMES: Object.keys(ENTITIES),
		MAX_ITEM_ID,
		toAttributes,
		toLimits,

		// ---- Cross-area contract ----------------------------------------------------------

		/** Item by its ItemId (visible or not), or null. */
		getItem(platform, itemId) {
			const id = typeof itemId === 'string' ? Number(itemId.trim()) : Number(itemId);

			if (!isPlatform(platform) || !Number.isInteger(id) || id < 0 || id > MAX_ITEM_ID) {
				return null;
			}

			return publicItem(db.get('SELECT * FROM cas_items WHERE platform = ? AND item_id = ?', [platform, id]));
		},

		/** Every item of a title: visible ones first, then by sort order and ItemId. */
		findItemsForTitle(platform, titleId) {
			const id = normalizeTitleId(titleId);

			if (!isPlatform(platform) || !id) {
				return [];
			}

			return db.all('SELECT * FROM cas_items WHERE platform = ? AND title_id = ? ORDER BY visible DESC, sort, item_id', [platform, id]).map(publicItem);
		},

		// ---- Generic admin CRUD -------------------------------------------------------------

		/**
		 * Admin listing: { items, total }. query: { search, limit, offset, <filter keys> }.
		 * Filter values are validated with the column's kind; unknown keys are ignored.
		 */
		list(name, query = {}) {
			const entity = getEntity(name);
			const where = [];
			const params = {};

			for (const [key, column] of Object.entries(entity.filters)) {
				const raw = query[key];

				if (raw === undefined || raw === null || raw === '') {
					continue;
				}

				const field = entity.fields[column];
				let value;

				if (field.kind === 'platformAny' && raw !== '*') {
					// "platform=wup" lists rows for wup and for every platform
					value = KINDS.platform(raw, key);
					where.push(`(${column} = :f_${key} OR ${column} = '*')`);
					params[`f_${key}`] = value;
					continue;
				}

				value = KINDS[field.kind](raw, key, field);
				// column comes from the fixed entity definition
				where.push(`${column} = :f_${key}`);
				params[`f_${key}`] = value;
			}

			const search = typeof query.search === 'string' ? query.search.trim() : '';

			if (search && entity.search.length) {
				params.search = `%${search.replace(/[\\%_]/g, character => `\\${character}`)}%`;
				where.push(`(${entity.search.map(column => `${column} LIKE :search ESCAPE '\\'`).join(' OR ')})`);
			}

			const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
			const limit = Math.min(500, Math.max(1, Number(query.limit) || 100));
			const offset = Math.max(0, Number(query.offset) || 0);
			const total = db.get(`SELECT COUNT(*) AS count FROM ${entity.table} ${clause}`, params).count;
			const rows = db.all(`SELECT * FROM ${entity.table} ${clause} ORDER BY ${entity.order} LIMIT :limit OFFSET :offset`, { ...params, limit, offset });

			return { items: rows.map(row => decorate(name, row)), total };
		},

		get(name, id) {
			const entity = getEntity(name);
			const row = Number.isInteger(Number(id)) ? rowById(entity, Number(id)) : null;

			return row ? decorate(name, row) : null;
		},

		create(name, body) {
			const entity = getEntity(name);
			const hooks = HOOKS[name] || {};

			return db.transaction(() => {
				const values = cleanValues(entity, body, { partial: false });
				const extra = hooks.prepare ? hooks.prepare(values, null, body || {}, { partial: false }) || {} : {};
				const now = Date.now();
				const columns = Object.keys(values);
				const id = db.run(`INSERT INTO ${entity.table} (${columns.join(', ')}, created_at, updated_at)
					VALUES (${columns.map(column => `:${column}`).join(', ')}, :created_at, :updated_at)`, { ...values, created_at: now, updated_at: now }).lastInsertRowid;

				if (hooks.relate) {
					hooks.relate(id, extra);
				}

				return service.get(name, id);
			});
		},

		update(name, id, body) {
			const entity = getEntity(name);
			const hooks = HOOKS[name] || {};

			return db.transaction(() => {
				const existing = rowById(entity, Number(id));

				if (!existing) {
					throw httpError(404, `${entity.label} not found`);
				}

				const values = cleanValues(entity, body, { partial: true });
				const extra = hooks.prepare ? hooks.prepare(values, existing, body || {}, { partial: true }) || {} : {};
				const columns = Object.keys(values);
				const relationsChanged = Object.keys(extra).length > 0;

				if (!columns.length && !relationsChanged) {
					throw invalid('Nothing to change');
				}

				const assignments = columns.map(column => `${column} = :${column}`).concat('updated_at = :updated_at').join(', ');
				db.run(`UPDATE ${entity.table} SET ${assignments} WHERE id = :__id`, { ...values, updated_at: Date.now(), __id: existing.id });

				if (hooks.relate) {
					hooks.relate(existing.id, extra);
				}

				return service.get(name, existing.id);
			});
		},

		remove(name, id) {
			const entity = getEntity(name);

			return db.run(`DELETE FROM ${entity.table} WHERE id = ?`, [Number(id)]).changes > 0;
		},

		// ---- Items ----------------------------------------------------------------------------

		/** Next free ItemId of a platform (highest + 1, starting at 1). */
		nextItemId(platform) {
			const row = db.get('SELECT MAX(item_id) AS max FROM cas_items WHERE platform = ?', [platform]);
			const next = row && row.max !== null ? Number(row.max) + 1 : 1;

			if (next > MAX_ITEM_ID) {
				throw httpError(409, 'No free ItemId left');
			}

			return next;
		},

		/** Short description of an item (for eCard rows). */
		itemSummary(ref) {
			const row = itemRow(ref);

			return row ? { id: row.id, platform: row.platform, item_id: row.item_id, title_id: row.title_id, name: row.name, item_code: row.item_code } : null;
		},

		/**
		 * Create one free item per enabled title of the title database that has none yet.
		 * options: { categories = ['title', 'demo', 'aoc'], price_amount = '0', currency = null }
		 * Demos get LicenseKind DEMO, everything else PERMANENT. Updates and system titles are skipped
		 * by default (they are not sold). Returns { created: [items], skipped }.
		 */
		createItemsFromTitles(platform, options = {}) {
			if (!isPlatform(platform)) {
				throw invalid('platform must be wup or ctr');
			}

			const categories = options.categories === undefined || options.categories === null ? ['title', 'demo', 'aoc'] : options.categories;

			if (!Array.isArray(categories) || !categories.length || categories.some(category => !CATEGORIES.includes(category))) {
				throw invalid(`categories must be a list of ${CATEGORIES.join(', ')}`);
			}

			const price = isBlank(options.price_amount) ? '0' : toAmount(options.price_amount, 'price_amount');
			const currency = isBlank(options.currency) ? null : toCurrency(options.currency, 'currency');

			return db.transaction(() => {
				const titles = db.all(`SELECT * FROM titles WHERE platform = ? AND enabled = 1
					AND category IN (${categories.map(() => '?').join(', ')}) ORDER BY title_id`, [platform, ...categories]);
				const created = [];
				let skipped = 0;
				const now = Date.now();

				for (const title of titles) {
					if (db.get('SELECT 1 AS found FROM cas_items WHERE platform = ? AND title_id = ?', [platform, title.title_id])) {
						skipped++;
						continue;
					}

					const code = title.product_code && /^[\x21-\x7e]{1,20}$/.test(title.product_code) ? title.product_code : null;
					const id = db.run(`INSERT INTO cas_items (platform, item_id, title_id, item_code, name, license_kind, price_amount, currency,
						title_included, initial_purchase_only, visible, sort, created_at, updated_at)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?, ?)`, [
						platform, service.nextItemId(platform), title.title_id, code, title.name || null,
						title.category === 'demo' ? 'DEMO' : 'PERMANENT', price, currency, now, now
					]).lastInsertRowid;

					created.push(publicItem(itemRow(id)));
				}

				return { created, skipped };
			});
		},

		// ---- Catalogue views used by the SOAP handler -----------------------------------------

		/** Is an item / pricing offered in a country? (countries NULL = everywhere; unknown country = unrestricted rows only) */
		offeredIn(countries, country) {
			if (!Array.isArray(countries) || !countries.length) {
				return true;
			}

			return Boolean(country) && countries.includes(String(country).toUpperCase());
		},

		/** Visible items of a platform offered in a country (all titles, or the given title IDs). */
		catalogItems(platform, { country, titleIds } = {}) {
			const rows = db.all('SELECT * FROM cas_items WHERE platform = ? AND visible = 1 ORDER BY sort, item_id', [platform]).map(publicItem);
			const wanted = titleIds && titleIds.length ? new Set(titleIds) : null;

			return rows.filter(item => service.offeredIn(item.countries, country) && (!wanted || wanted.has(item.title_id)));
		},

		/**
		 * Version and size of a title: the title database first, else its TMD on disk
		 * (cached by modification time). Returns { version, size, name, inDatabase, enabled }.
		 */
		titleInfo(platform, titleId) {
			const row = titleRow(platform, titleId);
			const info = {
				version: row && row.version !== null && row.version !== undefined ? Number(row.version) : null,
				size: row && row.size > 0 ? Number(row.size) : null,
				name: row ? row.name : null,
				inDatabase: Boolean(row),
				enabled: row ? Boolean(row.enabled) : true
			};

			if (info.version === null || info.size === null) {
				const tmd = service.readTmdInfo(platform, titleId);

				if (tmd) {
					info.version = info.version === null ? tmd.titleVersion : info.version;
					info.size = info.size === null ? tmd.rawSize : info.size;
				}
			}

			return info;
		},

		/**
		 * Parsed TMD for a title version as the CDN serves it (tmd.<version>, else title.tmd), with the
		 * file's size: { tmd, fileSize, titleVersion, rawSize } or null.
		 */
		readTmdInfo(platform, titleId, version = null) {
			let resolved = null;

			try {
				resolved = app.titles.resolveCdnFile(platform, titleId, version === null || version === undefined ? 'tmd' : `tmd.${version}`);
			} catch {
				resolved = null;
			}

			if (!resolved) {
				return null;
			}

			try {
				const stat = fs.statSync(resolved.path);
				const key = `${resolved.path}`;
				const cached = tmdCache.get(key);

				if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
					return cached.info;
				}

				const tmd = parseTmd(fs.readFileSync(resolved.path), { platform });
				const info = { tmd, fileSize: stat.size, titleVersion: tmd.titleVersion, rawSize: tmd.rawSize };

				if (tmdCache.size > 2000) {
					tmdCache.clear();
				}

				tmdCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, info });

				return info;
			} catch {
				return null;
			}
		},

		/**
		 * Titles listed by ListTitles(Ex): enabled title-database rows of the platform plus titles that
		 * only exist as visible items (a disabled title-database row hides the title).
		 * Returns [{ title_id, name, version, size, attributes, ratings }], by title ID.
		 */
		catalogTitles(platform, { titleIds } = {}) {
			const wanted = titleIds && titleIds.length ? new Set(titleIds) : null;
			const ids = new Set();

			for (const row of db.all('SELECT title_id FROM titles WHERE platform = ? AND enabled = 1', [platform])) {
				ids.add(row.title_id);
			}

			for (const row of db.all('SELECT DISTINCT title_id FROM cas_items WHERE platform = ? AND visible = 1', [platform])) {
				ids.add(row.title_id);
			}

			const extras = new Map(db.all('SELECT * FROM cas_title_attributes WHERE platform = ?', [platform]).map(row => [row.title_id, row]));

			return [...ids]
				.filter(titleId => !wanted || wanted.has(titleId))
				.sort()
				.map(titleId => {
					const info = service.titleInfo(platform, titleId);
					const extra = extras.get(titleId);

					return {
						title_id: titleId,
						name: info.name,
						enabled: info.enabled,
						version: info.version,
						size: info.size,
						attributes: extra ? parseJsonColumn(extra.attributes) : [],
						ratings: extra ? parseJsonColumn(extra.ratings) : []
					};
				})
				.filter(title => title.enabled);
		},

		/** Visible content sets of a platform with their items: [{ ...set, items: [item] }]. */
		catalogContentSets(platform, { titleIds } = {}) {
			const wanted = titleIds && titleIds.length ? new Set(titleIds) : null;
			const sets = db.all('SELECT * FROM cas_content_sets WHERE platform = ? AND visible = 1 ORDER BY sort, id', [platform])
				.filter(row => !wanted || wanted.has(row.title_id))
				.map(row => rowJson(ENTITIES.contentSets, row));

			for (const set of sets) {
				set.items = db.all(`SELECT i.* FROM cas_content_set_items m JOIN cas_items i ON i.id = m.item_ref
					WHERE m.content_set_id = ? AND i.visible = 1 ORDER BY i.sort, i.item_id`, [set.id]).map(publicItem);
			}

			return sets;
		},

		/** Content set groups of a platform: [{ name, size, title_id, titleIds: [member set title IDs] }]. */
		catalogGroups(platform) {
			return db.all('SELECT * FROM cas_content_set_groups WHERE platform = ? ORDER BY sort, name, id', [platform]).map(group => {
				const members = db.all(`SELECT s.title_id, s.visible FROM cas_content_set_group_members m
					JOIN cas_content_sets s ON s.id = m.content_set_id WHERE m.group_id = ?`, [group.id]);
				const visible = members.filter(member => member.visible);

				return {
					id: group.id,
					name: group.name,
					title_id: group.title_id,
					size: group.size === null ? visible.length : Number(group.size),
					titleIds: [...new Set(members.map(member => member.title_id))]
				};
			});
		},

		/** Enabled messages for a console at a time (platform, language, country, date window). */
		catalogMessages(platform, { language, country, now = Date.now() } = {}) {
			const lang = language ? String(language).toLowerCase().slice(0, 2) : null;
			const code = country ? String(country).toUpperCase() : null;

			return db.all(`SELECT * FROM cas_messages WHERE enabled = 1 AND (platform = '*' OR platform = :platform)
				AND (starts_at IS NULL OR starts_at <= :now) AND (ends_at IS NULL OR ends_at > :now)
				ORDER BY sort, id`, { platform, now })
				.filter(row => (!row.language || row.language === lang) && (!row.country || row.country === code))
				.map(row => rowJson(ENTITIES.messages, row));
		},

		/** Enabled points pricings for a platform and country (country rows win over country-less ones). */
		catalogPointsPricings(platform, country) {
			const code = country ? String(country).toUpperCase() : null;
			const rows = db.all(`SELECT * FROM cas_points_pricings WHERE enabled = 1 AND (platform = '*' OR platform = ?)
				ORDER BY sort, points, id`, [platform]);
			const specific = rows.filter(row => code && row.country === code);

			return (specific.length ? specific : rows.filter(row => !row.country)).map(row => rowJson(ENTITIES.pointsPricings, row));
		},

		/**
		 * Replenish amounts (smallest unit) for a platform / country / currency: rows for the country
		 * win over country-less rows; with no rows at all, ECS's free top-up amounts (ecs.replenishAmounts).
		 * Returns { amounts: [int], source: 'cas' | 'ecs' | 'none' }.
		 */
		catalogReplenishAmounts(platform, country, currency) {
			const code = country ? String(country).toUpperCase() : null;
			const rows = db.all(`SELECT * FROM cas_cash_replenish_amounts WHERE enabled = 1 AND currency = ?
				AND (platform = '*' OR platform = ?) ORDER BY sort, amount, id`, [currency, platform]);
			const specific = rows.filter(row => code && row.country === code);
			const chosen = specific.length ? specific : rows.filter(row => !row.country);

			if (chosen.length) {
				return { amounts: [...new Set(chosen.map(row => Number(row.amount)))], source: 'cas' };
			}

			const anyConfigured = db.get('SELECT COUNT(*) AS count FROM cas_cash_replenish_amounts').count > 0;
			const fallback = settings.get('ecs.replenishAmounts');

			if (!anyConfigured && Array.isArray(fallback) && fallback.length) {
				return { amounts: fallback.map(Number).filter(value => Number.isInteger(value) && value > 0), source: 'ecs' };
			}

			return { amounts: [], source: 'none' };
		},

		/** Items an eCard type lists (ListECardItems), visible only: [item]. */
		ecardTypeItems(ecardType) {
			return db.all(`SELECT i.* FROM cas_ecard_items e JOIN cas_items i ON i.id = e.item_ref
				WHERE e.ecard_type = ? AND i.visible = 1 ORDER BY e.sort, i.sort, i.item_id`, [ecardType]).map(publicItem);
		},

		/** Pricing of an item for an eCard type, or null: { price_amount, currency, license_kind, limits }. */
		ecardPricing(ecardType, itemRef) {
			const row = db.get('SELECT * FROM cas_ecard_item_pricings WHERE ecard_type = ? AND item_ref = ?', [ecardType, itemRef]);

			return row ? rowJson(ENTITIES.ecardPricings, row) : null;
		},

		/** Pricings of an eCard type with their (visible) items: [{ pricing, item }]. */
		ecardTypePricings(ecardType) {
			return db.all(`SELECT p.id AS pricing_id, i.* FROM cas_ecard_item_pricings p JOIN cas_items i ON i.id = p.item_ref
				WHERE p.ecard_type = ? AND i.visible = 1 ORDER BY i.sort, i.item_id`, [ecardType])
				.map(row => ({ pricing: rowJson(ENTITIES.ecardPricings, rowById(ENTITIES.ecardPricings, row.pricing_id)), item: publicItem(row) }));
		},

		/** { enableMigrateTitle, enableMigrateAccount, attributes, source } for a country. */
		migrateAttributesFor(country) {
			const code = country ? String(country).toUpperCase() : null;
			const row = (code && db.get('SELECT * FROM cas_country_migrate_attributes WHERE country = ?', [code]))
				|| db.get('SELECT * FROM cas_country_migrate_attributes WHERE country = \'*\'');

			if (!row) {
				return {
					enableMigrateTitle: Boolean(settings.get('cas.enableMigrateTitle')),
					enableMigrateAccount: Boolean(settings.get('cas.enableMigrateAccount')),
					attributes: [],
					source: 'settings'
				};
			}

			return {
				enableMigrateTitle: Boolean(row.enable_migrate_title),
				enableMigrateAccount: Boolean(row.enable_migrate_account),
				attributes: parseJsonColumn(row.attributes),
				source: row.country
			};
		},

		// ---- Money (shared with ECS) ------------------------------------------------------------

		/** Currency of a console: its account's, else its country's (ECS / countries services). */
		currencyFor(device, country) {
			const ecs = app.services.ecs;

			if (ecs && typeof ecs.currencyFor === 'function') {
				return ecs.currencyFor(device || { country: country || null });
			}

			if (device && device.currency) {
				return device.currency;
			}

			const countries = app.services.countries;

			return countries ? countries.currencyFor(country || (device && device.country), device && device.region) : 'USD';
		},

		/** Wire text of a stored price ("1000" / "10.50") as ecs.amountFormat says. */
		wireAmount(text, currency) {
			const ecs = app.services.ecs;

			if (ecs && typeof ecs.parseAmount === 'function' && typeof ecs.formatAmount === 'function') {
				const minor = ecs.parseAmount(text, currency);

				if (minor !== null) {
					return ecs.formatAmount(minor, currency);
				}
			}

			return String(text === null || text === undefined ? '0' : text);
		},

		/** Wire text of an amount in the smallest unit. */
		wireMinor(minor, currency) {
			const ecs = app.services.ecs;

			return ecs && typeof ecs.formatAmount === 'function' ? ecs.formatAmount(minor, currency) : String(Math.trunc(Number(minor) || 0));
		},

		// ---- Overview ------------------------------------------------------------------------

		counts() {
			const count = table => db.get(`SELECT COUNT(*) AS count FROM ${table}`).count;
			const byPlatform = db.all('SELECT platform, COUNT(*) AS count, SUM(visible) AS visible FROM cas_items GROUP BY platform');

			return {
				items: Object.fromEntries(byPlatform.map(row => [row.platform, { total: row.count, visible: row.visible || 0 }])),
				itemsTotal: count('cas_items'),
				titleAttributes: count('cas_title_attributes'),
				contentSets: count('cas_content_sets'),
				groups: count('cas_content_set_groups'),
				messages: count('cas_messages'),
				pointsPricings: count('cas_points_pricings'),
				replenishAmounts: count('cas_cash_replenish_amounts'),
				ecardItems: count('cas_ecard_items'),
				ecardPricings: count('cas_ecard_item_pricings'),
				migrateAttributes: count('cas_country_migrate_attributes')
			};
		}
	};

	return service;
}

module.exports = {
	create,
	LICENSE_KINDS,
	LIMIT_KINDS,
	ENTITIES,
	toAttributes,
	toLimits,
	toRatings,
	toIndexes
};
