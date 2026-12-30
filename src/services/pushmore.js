// Pushmore automatic title delivery (Wii U NIM "auto_title_delivery").
//
// Source of every wire fact below: the project's "Wii U Pushmore SOAP Server Spec"
// (handoff of 14 December 2026; static analysis of IOS-NIM-BOSS nimboss.elf
// SHA-256 2cd8f18f...527b5 plus one console transport capture). Section numbers
// in comments refer to that document.
//
// Flow (spec section 1): the console GETs the 24-byte revision record from
// /pushmore/r/<token>, compares both advertised (list ID, revision) pairs with its
// stored state, calls ECS GetAccountStatus (ServiceLevel SYSTEM), then GETs the
// device list (/pushmo/d/<token>/<rev>) and the country list (/pushmo/c/<id>/<rev>).
// A list advertises title IDs only: content still comes from the CDN with tickets
// as usual.
//
// Evidence boundary (spec, top): the console accepted the binary record, called
// ECS and fetched the lists. Retail acceptance of populated XML manifests,
// registration, transfer and installation are NOT verified.
//
// Model:
//   pushmore_lists      device / country lists (list_id, advertised current_revision)
//   pushmore_tasks      the editable draft of each list
//   pushmore_revisions  immutable published snapshots (exact XML bytes)
//   pushmore_consoles   console tokens with their device list / country assignment
//   pushmore_country_assignments  country code -> country list
//   pushmore_log        every console request to the three routes
//
//   app.services.pushmore.serializeList(list, tasks, revision)  -> XML string
//   app.services.pushmore.encodeRevision(devId, devRev, ctyId, ctyRev) -> 24-byte Buffer
//   app.services.pushmore.resolveConsole(token, ip)  -> what a revision poll would advertise
//   app.services.pushmore.publish(listRef, { revision, note })
//   app.services.pushmore.parse(xml) -> { formatVersion, type, lists: [{ list_id, revision, tasks }] }

const crypto = require('crypto');
const { XMLParser } = require('fast-xml-parser');
const settingsModule = require('../database/settings');
const { normalizeTitleId, categoryForTitleId } = require('../lib/platforms');
const { TITLE_TYPES, TASK_TYPES, titleTypeForCategory, describeResult } = require('../lib/pushmore-types');

// ---- Constants -------------------------------------------------------------------

// Revision record word 0 must equal 1 (spec section 2: NIM checks equality to 1).
const REVISION_FORMAT_MARKER = 1;
// A list whose ID is 0xFFFFFFFF is skipped by the update worker (spec section 2;
// follows the worker branch, not tried on a console). Advertised with revision 0.
const NOT_ADVERTISED = 0xFFFFFFFF;
const MAX_U32 = 0xFFFFFFFF;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_S64 = (1n << 63n) - 1n;
const MIN_S64 = -(1n << 63n);
// 0-64 tasks per list; up to 64 add-on indices (spec section 4)
const MAX_TASKS = 64;
const MAX_ADD_ONS = 64;
// Reader capacities: the measured length must be below the capacity (spec section 4)
const TITLE_TAG_CAPACITY = 1024;
const PATH_CAPACITY = 256;
const ACCOUNT_TYPES = ['none', 'network', 'device'];
const LIST_KINDS = ['device', 'country'];
const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_TOKEN_LENGTH = 128;

const DUMMY_DEFAULTS = {
	execMode: 0,
	initialState: 0,
	idbePath: '',
	installTitlePath: '',
	totalDownloadSize: '0',
	totalInstallSize: '0',
	downloadDuration: '0',
	installDuration: '0',
	intentionalErrorDuration: '0',
	intentionalResultError: { Result: 0, ErrorCode: 0 }
};

// Spec section 3 fixtures (USA titles; task IDs illustrative). Used by the trial helpers.
const SPEC_DEVICE_TASKS = [
	{ task_id: '1001', title_id: '000500021012BD01', name: 'Pikmin 3 demo' },
	{ task_id: '1002', title_id: '0005000010139500', name: 'Rayman Legends Challenges App' }
];
const SPEC_COUNTRY_TASKS = [
	{ task_id: '1003', title_id: '000500001012DC00', name: 'The Wonderful 101' },
	{ task_id: '1004', title_id: '000500001012D800', name: 'Kung Fu Rabbit' }
];

// Spec section 6 console trials (plus the follow-up multi-title publication).
const TRIALS = [
	{
		id: 1,
		name: 'Zero tasks',
		revision: 10000,
		summary: 'Both lists published empty (a complete root with an empty taskList) at the same revision.',
		deviceTasks: [],
		countryTasks: [],
		evidence: [
			'Server trace: revision GET, ECS GetAccountStatus (SYSTEM), device list GET, country list GET, all at the trial revision.',
			'A newly committed two-list status document (task_register_status_list.xml) with the trial revision in both slots supports successful parsing.',
			'Compare device_download_task_list.xml and country_download_task_list.xml with the served bytes; distinguish a zero-byte file from a parsed zero-task document.'
		]
	},
	{
		id: 2,
		name: 'One task',
		revision: 10001,
		summary: 'Device list with the first section 3 task (task 1001, Pikmin 3 demo 000500021012BD01); country list empty.',
		deviceTasks: [SPEC_DEVICE_TASKS[0]],
		countryTasks: [],
		evidence: [
			'Server trace: the device list GET at the trial revision returned the one-task document.',
			'A newly committed status entry for task 1001 and the Pikmin 3 demo supports successful task decoding. Capture its condition, result and error code.',
			'An entry in the status file establishes less than a transfer or installation.'
		]
	},
	{
		id: 3,
		name: 'Multi-title (follow-up)',
		revision: 10002,
		summary: 'After a successful one-task trial: the section 3 manifests (device tasks 1001 and 1002, country tasks 1003 and 1004) at a fresh revision pair.',
		deviceTasks: SPEC_DEVICE_TASKS,
		countryTasks: SPEC_COUNTRY_TASKS,
		evidence: [
			'Registration and independent transfer evidence for at least two title IDs, such as matching Download Management entries with progress or title-specific CDN/ticket requests.',
			'The titles\' content and tickets must already be available through this server\'s CDN and ticket library; a manifest only advertises title IDs.',
			'A committed task followed by no transfer points to downstream account, version, entitlement, installed-state or scheduler checks.'
		]
	}
];

// Console files to compare after a trial (spec section 6)
const CONSOLE_FILES = {
	firmwarePath: '/vol/storage_mlc01/usr/save/system/nim/auto_title_delivery/',
	ftpPath: '/storage_mlc/usr/save/system/nim/auto_title_delivery/',
	files: [
		{ name: 'device_download_task_list.xml', use: 'Saved device list body. Compare with the served bytes; presence alone establishes no parser result.' },
		{ name: 'country_download_task_list.xml', use: 'Saved country list body. Compare with the served bytes.' },
		{ name: 'task_register_status_list.tmp.xml', use: 'Opened for writing before the merge completes; a zero-byte temporary file is possible at that stage.' },
		{ name: 'task_register_status_list.xml', use: 'NIM\'s persistent registration state (root type tsl), committed after the merge.' }
	]
};

// ---- Settings ----------------------------------------------------------------------

settingsModule.define('pushmore.enabled', {
	group: 'Pushmore',
	default: true,
	description: 'Answer the Pushmore routes (/pushmore/r/..., /pushmo/d/..., /pushmo/c/...). When off, all three return 404.'
});

settingsModule.define('pushmore.defaultDeviceList', {
	group: 'Pushmore',
	type: 'number',
	default: -1,
	description: 'List ID of the device list advertised to consoles without their own device list (-1 = none: such consoles get the 0xFFFFFFFF "not advertised" ID).'
});

settingsModule.define('pushmore.defaultCountryList', {
	group: 'Pushmore',
	type: 'number',
	default: -1,
	description: 'List ID of the country list advertised when neither the console nor its country has one (-1 = none).'
});

settingsModule.define('pushmore.revisionRetention', {
	group: 'Pushmore',
	default: 0,
	description: 'Published revisions kept per list (0 = keep all). The advertised revision is always kept; keep at least 2 so in-flight polls and retries still work.'
});

settingsModule.define('pushmore.recordUnknownConsoles', {
	group: 'Pushmore',
	default: true,
	description: 'Record console tokens the server has not seen before (on their first revision poll) so lists can be assigned to them.'
});

settingsModule.define('pushmore.autoLinkDevices', {
	group: 'Pushmore',
	default: true,
	description: 'Link a console token to the device whose ECS request (the GetAccountStatus SYSTEM call that follows a revision poll) came from the same IP address. Uses the SOAP request log: it needs soap.logRetention above 0, and soap.logBodies on to recognise the SYSTEM call and the request Country.'
});

settingsModule.define('pushmore.autoCreateRecords', {
	group: 'Pushmore',
	default: true,
	description: 'Before a console gets its ticket list from ECS, give it a purchase record for every title in the Pushmore lists it was just advertised, using a common ticket in the ticket library or generating one when ecs.autoGenerateTicket is on. DLC pack tasks need add-on indices to identify their pack rights. Titles it already has a record for (also a revoked or deleted one) are left alone.'
});

settingsModule.define('pushmore.autoLinkWindowSeconds', {
	group: 'Pushmore',
	default: 120,
	description: 'How close (seconds, before or after the revision poll) an ECS request from the same IP must be to auto-link a console token to its device.'
});

settingsModule.define('pushmore.logRetention', {
	group: 'Pushmore',
	default: 5000,
	description: 'Number of Pushmore requests kept in the Pushmore request log (0 disables the log).'
});

// ---- Errors and numeric domains ------------------------------------------------------

class PushmoreError extends Error {
	constructor(message, status = 400, details) {
		super(message);
		this.status = status;
		this.details = details;
	}
}

const invalid = message => new PushmoreError(message, 400);

function isBlank(value) {
	return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** Decimal integer text from a number/string/bigint input, or throw. */
function decimalText(value, name) {
	if (typeof value === 'bigint') {
		return value.toString();
	}

	if (typeof value === 'number') {
		if (!Number.isInteger(value)) {
			throw invalid(`${name} must be an integer`);
		}

		if (!Number.isSafeInteger(value)) {
			throw invalid(`${name} is too large for a JSON number: send it as a decimal string`);
		}

		return String(value);
	}

	if (typeof value === 'string') {
		const text = value.trim();

		if (!/^[+-]?\d{1,40}$/.test(text)) {
			throw invalid(`${name} must be a decimal integer`);
		}

		return text.replace(/^\+/, '');
	}

	throw invalid(`${name} must be a decimal integer`);
}

function bigRange(value, name, min, max) {
	const number = BigInt(decimalText(value, name));

	if (number < min || number > max) {
		throw invalid(`${name} must be between ${min} and ${max}`);
	}

	return number;
}

/** Unsigned 32-bit (list IDs, revisions, Result): 0-4294967295. Returns a Number. */
function parseU32(value, name = 'value') {
	return Number(bigRange(value, name, 0n, BigInt(MAX_U32)));
}

/** Signed 32-bit (titleVersion, ErrorCode): -2147483648-2147483647. Returns a Number. */
function parseS32(value, name = 'value') {
	return Number(bigRange(value, name, -(2n ** 31n), 2n ** 31n - 1n));
}

/** One byte (titleType, taskType, execMode, initialState): 0-255. */
function parseU8(value, name = 'value') {
	return Number(bigRange(value, name, 0n, 255n));
}

/** Unsigned 16-bit (add-on index value): 0-65535. */
function parseU16(value, name = 'value') {
	return Number(bigRange(value, name, 0n, 65535n));
}

/** Unsigned 64-bit (taskId, titleId, account id) as a canonical decimal string. */
function parseU64(value, name = 'value') {
	return bigRange(value, name, 0n, MAX_U64).toString();
}

/** Signed 64-bit (dummy sizes and durations) as a canonical decimal string. */
function parseS64(value, name = 'value') {
	return bigRange(value, name, MIN_S64, MAX_S64).toString();
}

function parseBool(value, name = 'value') {
	if (value === true || value === false) {
		return value;
	}

	if (value === 1 || value === '1' || value === 'true') {
		return true;
	}

	if (value === 0 || value === '0' || value === 'false' || value === '' || value === null || value === undefined) {
		return false;
	}

	throw invalid(`${name} must be true or false`);
}

/** A list ID a list may use: 0-4294967294 (0xFFFFFFFF is the "not advertised" sentinel). */
function parseListId(value, name = 'list_id') {
	const id = parseU32(value, name);

	if (id === NOT_ADVERTISED) {
		throw invalid(`${name} 4294967295 (0xFFFFFFFF) is reserved: the revision record uses it for "not advertised"`);
	}

	return id;
}

/** Title ID (16 hex digits, optional 0x) -> 16 upper-case hex digits. */
function parseTitleIdHex(value, name = 'title_id') {
	const id = normalizeTitleId(typeof value === 'string' ? value.trim() : value);

	if (!id) {
		throw invalid(`${name} must be 16 hexadecimal digits (e.g. 000500001012DC00)`);
	}

	return id;
}

/** 16-hex title ID -> unsigned 64-bit decimal (the form the XML reader expects; spec section 3). */
function titleIdToDecimal(hex) {
	return BigInt(`0x${parseTitleIdHex(hex)}`).toString(10);
}

/** Unsigned 64-bit decimal -> 16 upper-case hex digits. */
function decimalToTitleId(decimal) {
	return BigInt(parseU64(decimal, 'titleId')).toString(16).toUpperCase().padStart(16, '0');
}

// Characters XML 1.0 allows (tab, LF, CR and the Unicode ranges); anything else, including
// lone surrogates, cannot be written into the document.
// eslint-disable-next-line no-control-regex
const XML_INVALID_CHAR = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

function checkXmlText(text, name) {
	if (XML_INVALID_CHAR.test(text)) {
		throw invalid(`${name} contains a character XML cannot carry`);
	}
}

function escapeText(text) {
	return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function utf8Length(text) {
	return Buffer.byteLength(text, 'utf8');
}

// ---- Task model ------------------------------------------------------------------------

/**
 * Validate a task. Accepts the API/JSON shape
 *   { task_id, title_id (hex) | title_id_dec, title_version, title_type, task_type, is_dummy,
 *     account: { type, id } | null   (or account_type + account_id),
 *     add_on_indices: [u16] | "0, 1" | null, title_tag: string | null, dummy_info: {...} | null,
 *     enabled, notes }
 * and returns the canonical model (same keys; 64-bit values as decimal strings).
 * With base (an existing model), missing keys keep their current value.
 */
function validateTask(input, base = null) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw invalid('A task must be an object');
	}

	const has = key => Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined;
	const pick = (key, fallback) => (has(key) ? input[key] : (base ? base[key] : fallback));
	const out = {};

	// taskId: unsigned 64-bit decimal (spec section 4). Missing -> caller assigns one.
	const taskId = pick('task_id', null);
	out.task_id = isBlank(taskId) ? null : parseU64(taskId, 'task_id');

	if (has('title_id_dec') && !isBlank(input.title_id_dec) && !has('title_id')) {
		out.title_id = decimalToTitleId(input.title_id_dec);
	} else {
		const titleId = pick('title_id', null);

		if (isBlank(titleId)) {
			throw invalid('title_id is required (16 hexadecimal digits)');
		}

		out.title_id = parseTitleIdHex(titleId);
	}

	out.title_version = parseS32(isBlank(pick('title_version', 0)) ? 0 : pick('title_version', 0), 'title_version');
	out.title_type = parseU8(isBlank(pick('title_type', 0)) ? 0 : pick('title_type', 0), 'title_type');
	out.task_type = parseU8(isBlank(pick('task_type', 0)) ? 0 : pick('task_type', 0), 'task_type');
	out.is_dummy = parseBool(pick('is_dummy', false), 'is_dummy');

	// <account type id>: optional; defaults none / 0 (spec section 4)
	let account;

	if (has('account')) {
		account = input.account;
	} else if (has('account_type')) {
		account = isBlank(input.account_type) ? null : { type: input.account_type, id: input.account_id };
	} else {
		account = base ? base.account : null;

		if (account && has('account_id')) {
			account = { ...account, id: input.account_id };
		}
	}

	if (account === null || account === undefined || account === false || account === '') {
		out.account = null;
	} else {
		if (typeof account !== 'object' || Array.isArray(account)) {
			throw invalid('account must be { type, id } or null');
		}

		const type = isBlank(account.type) ? 'none' : String(account.type).trim();

		if (!ACCOUNT_TYPES.includes(type)) {
			throw invalid(`account type must be one of: ${ACCOUNT_TYPES.join(', ')}`);
		}

		out.account = { type, id: isBlank(account.id) ? '0' : parseU64(account.id, 'account id') };
	}

	// <addOnContents><index value/>...: up to 64 unsigned 16-bit values
	let addOns = pick('add_on_indices', null);

	if (typeof addOns === 'string') {
		addOns = addOns.trim() ? addOns.split(/[\s,;]+/).filter(Boolean) : null;
	}

	if (addOns === null || addOns === undefined) {
		out.add_on_indices = null;
	} else {
		if (!Array.isArray(addOns)) {
			throw invalid('add_on_indices must be a list of numbers');
		}

		if (addOns.length > MAX_ADD_ONS) {
			throw invalid(`add_on_indices may hold at most ${MAX_ADD_ONS} entries`);
		}

		out.add_on_indices = addOns.length ? addOns.map((value, index) => parseU16(value, `add_on_indices[${index}]`)) : null;
	}

	// <titleTag><![CDATA[...]]></titleTag>: measured length must stay below 1024
	const tag = pick('title_tag', null);

	if (tag === null || tag === undefined || tag === '') {
		out.title_tag = null;
	} else {
		if (typeof tag !== 'string') {
			throw invalid('title_tag must be text');
		}

		if (tag.includes(']]>')) {
			throw invalid('title_tag must not contain "]]>" (it is written as CDATA)');
		}

		checkXmlText(tag, 'title_tag');

		if (utf8Length(tag) >= TITLE_TAG_CAPACITY) {
			throw invalid(`title_tag must be shorter than ${TITLE_TAG_CAPACITY} bytes (UTF-8)`);
		}

		out.title_tag = tag;
	}

	const dummy = pick('dummy_info', null);
	out.dummy_info = dummy === null || dummy === undefined || dummy === false ? null : validateDummyInfo(dummy);

	out.enabled = parseBool(pick('enabled', true), 'enabled');

	const notes = pick('notes', null);
	out.notes = isBlank(notes) ? null : String(notes).slice(0, 2000);

	return out;
}

/** Validate <dummyInfo> (spec section 4, "Dummy configuration"); missing children get defaults. */
function validateDummyInfo(input) {
	if (typeof input === 'string') {
		try {
			input = JSON.parse(input);
		} catch {
			throw invalid('dummy_info must be an object');
		}
	}

	if (input === true) {
		input = {};
	}

	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw invalid('dummy_info must be an object');
	}

	const value = (key, fallback) => (isBlank(input[key]) ? fallback : input[key]);
	const path = key => {
		const text = isBlank(input[key]) ? '' : String(input[key]);
		checkXmlText(text, `dummy_info.${key}`);

		if (utf8Length(text) >= PATH_CAPACITY) {
			throw invalid(`dummy_info.${key} must be shorter than ${PATH_CAPACITY} bytes`);
		}

		return text;
	};
	const error = input.intentionalResultError && typeof input.intentionalResultError === 'object' ? input.intentionalResultError : {};

	return {
		execMode: parseU8(value('execMode', 0), 'dummy_info.execMode'),
		initialState: parseU8(value('initialState', 0), 'dummy_info.initialState'),
		idbePath: path('idbePath'),
		installTitlePath: path('installTitlePath'),
		totalDownloadSize: parseS64(value('totalDownloadSize', 0), 'dummy_info.totalDownloadSize'),
		totalInstallSize: parseS64(value('totalInstallSize', 0), 'dummy_info.totalInstallSize'),
		downloadDuration: parseS64(value('downloadDuration', 0), 'dummy_info.downloadDuration'),
		installDuration: parseS64(value('installDuration', 0), 'dummy_info.installDuration'),
		intentionalErrorDuration: parseS64(value('intentionalErrorDuration', 0), 'dummy_info.intentionalErrorDuration'),
		intentionalResultError: {
			Result: parseU32(isBlank(error.Result) ? 0 : error.Result, 'dummy_info.intentionalResultError.Result'),
			ErrorCode: parseS32(isBlank(error.ErrorCode) ? 0 : error.ErrorCode, 'dummy_info.intentionalResultError.ErrorCode')
		}
	};
}

/** Non-fatal remarks about a valid task (shown in the web UI). */
function taskWarnings(model) {
	const warnings = [];
	const isUpdate = model.title_id.startsWith('0005000E');

	if (model.title_type === 1 && !isUpdate) {
		warnings.push(`Title type 1 is for updates, but ${model.title_id} is not an update title ID (0005000E...).`);
	} else if (isUpdate && model.title_type !== 1) {
		warnings.push(`${model.title_id} is an update title: title type 1 is expected.`);
	}

	if (!TITLE_TYPES.some(entry => entry.value === model.title_type)) {
		warnings.push(`Title type ${model.title_type} has no known meaning.`);
	}

	if (!TASK_TYPES.some(entry => entry.value === model.task_type)) {
		warnings.push(`Task type ${model.task_type} has no known meaning.`);
	}

	if (!model.title_id.startsWith('0005')) {
		warnings.push(`Title ${model.title_id} is not a Wii U title ID (0005xxxx...).`);
	}

	// The writer formats 64-bit fields with signed %lld (spec section 4)
	if (model.task_id && BigInt(model.task_id) > MAX_S64) {
		warnings.push(`Task ID ${model.task_id} is above 2^63-1; NIM writes it back as a negative number (%lld).`);
	}

	if (model.account && BigInt(model.account.id) > MAX_S64) {
		warnings.push('The account ID is above 2^63-1; NIM writes it back as a negative number (%lld).');
	}

	return warnings;
}

function parseJson(text, fallback) {
	if (text === null || text === undefined || text === '') {
		return fallback;
	}

	try {
		return JSON.parse(text);
	} catch {
		return fallback;
	}
}

/** pushmore_tasks row -> model. */
function rowToModel(row) {
	return {
		task_id: row.task_id,
		title_id: row.title_id,
		title_version: row.title_version,
		title_type: row.title_type,
		task_type: row.task_type,
		is_dummy: Boolean(row.is_dummy),
		account: row.account_type ? { type: row.account_type, id: row.account_id || '0' } : null,
		add_on_indices: parseJson(row.add_on_indices, null),
		title_tag: row.title_tag === null || row.title_tag === undefined ? null : row.title_tag,
		dummy_info: parseJson(row.dummy_info, null),
		enabled: row.enabled === undefined ? true : Boolean(row.enabled),
		notes: row.notes || null
	};
}

/** model -> pushmore_tasks columns. */
function modelToColumns(model) {
	return {
		task_id: model.task_id,
		title_id: model.title_id,
		title_version: model.title_version,
		title_type: model.title_type,
		task_type: model.task_type,
		is_dummy: model.is_dummy ? 1 : 0,
		account_type: model.account ? model.account.type : null,
		account_id: model.account ? model.account.id : null,
		add_on_indices: model.add_on_indices && model.add_on_indices.length ? JSON.stringify(model.add_on_indices) : null,
		title_tag: model.title_tag,
		dummy_info: model.dummy_info ? JSON.stringify(model.dummy_info) : null,
		enabled: model.enabled === false ? 0 : 1,
		notes: model.notes || null
	};
}

// ---- Serialization (spec section 3/4) ----------------------------------------------------
//
// Format inferred: the firmware's XML reader is not known to depend on whitespace; this
// server copies the spec's printing so its output can be compared byte for byte.
// Whitespace choice: LF line endings, two-space indentation, no trailing newline, exactly
// as the spec's section 3 examples are printed. Attributes in the spec's order (taskId,
// titleId, titleVersion, titleType, taskType, isDummy); isDummy is always written (the
// spec's fixtures do). Optional children only when set, in the spec's order: account,
// addOnContents, titleTag, dummyInfo. A status element is never written (spec section 4:
// omit status on fresh server tasks).

function dummyInfoLines(dummy, indent) {
	const pad = ' '.repeat(indent);
	const inner = ' '.repeat(indent + 2);
	const deeper = ' '.repeat(indent + 4);
	// Empty paths as <idbePath/> like the spec's fragment (the reader's handling of an
	// absent element is unknown, so every dummyInfo child is always written)
	const pathElement = (name, text) => (text ? `${inner}<${name}>${escapeText(text)}</${name}>` : `${inner}<${name}/>`);

	return [
		`${pad}<dummyInfo>`,
		`${inner}<execMode>${dummy.execMode}</execMode>`,
		`${inner}<initialState>${dummy.initialState}</initialState>`,
		pathElement('idbePath', dummy.idbePath),
		`${inner}<totalDownloadSize>${dummy.totalDownloadSize}</totalDownloadSize>`,
		`${inner}<totalInstallSize>${dummy.totalInstallSize}</totalInstallSize>`,
		`${inner}<downloadDuration>${dummy.downloadDuration}</downloadDuration>`,
		`${inner}<installDuration>${dummy.installDuration}</installDuration>`,
		`${inner}<intentionalErrorDuration>${dummy.intentionalErrorDuration}</intentionalErrorDuration>`,
		`${inner}<intentionalResultError>`,
		`${deeper}<Result>${dummy.intentionalResultError.Result}</Result>`,
		`${deeper}<ErrorCode>${dummy.intentionalResultError.ErrorCode}</ErrorCode>`,
		`${inner}</intentionalResultError>`,
		pathElement('installTitlePath', dummy.installTitlePath),
		`${pad}</dummyInfo>`
	];
}

function taskLines(input) {
	// Re-validate so a stored value can never produce an out-of-domain document
	const task = validateTask(input);

	if (task.task_id === null) {
		throw invalid('Every task needs a task_id before it can be serialized');
	}

	const attributes = `taskId="${task.task_id}" titleId="${titleIdToDecimal(task.title_id)}" titleVersion="${task.title_version}" titleType="${task.title_type}" taskType="${task.task_type}" isDummy="${task.is_dummy ? 'true' : 'false'}"`;
	const children = [];

	if (task.account) {
		children.push(`      <account type="${task.account.type}" id="${task.account.id}"/>`);
	}

	if (task.add_on_indices && task.add_on_indices.length) {
		children.push('      <addOnContents>');

		for (const value of task.add_on_indices) {
			children.push(`        <index value="${value}"/>`);
		}

		children.push('      </addOnContents>');
	}

	if (task.title_tag !== null) {
		children.push(`      <titleTag><![CDATA[${task.title_tag}]]></titleTag>`);
	}

	if (task.dummy_info) {
		children.push(...dummyInfoLines(task.dummy_info, 6));
	}

	if (!children.length) {
		return [`    <task ${attributes}/>`];
	}

	return [`    <task ${attributes}>`, ...children, '    </task>'];
}

/**
 * Serialize one delivery-task list: root autoTitleDelivery formatVersion="1" type="dtl"
 * with one taskList (the update worker takes the first decoded slot; spec section 4).
 * @param {object|number} list { list_id } (or the list ID itself)
 * @param {Array} tasks task models or rows, in order (disabled tasks are skipped)
 * @param {number} revision unsigned 32-bit revision written in <taskList revision>
 */
function serializeList(list, tasks, revision) {
	const listId = parseU32(typeof list === 'object' && list !== null ? (list.list_id !== undefined ? list.list_id : list.listId) : list, 'listId');
	const rev = parseU32(revision, 'revision');
	// Accept database rows (account_type column, JSON text columns) as well as models
	const models = (tasks || [])
		.map(task => (task && Object.prototype.hasOwnProperty.call(task, 'account_type') ? rowToModel(task) : task))
		.filter(task => task && task.enabled !== false && task.enabled !== 0);

	if (models.length > MAX_TASKS) {
		throw invalid(`A list may hold at most ${MAX_TASKS} tasks (this one has ${models.length} enabled)`);
	}

	const seen = new Set();

	for (const task of models) {
		const key = String(task.task_id);

		if (seen.has(key)) {
			throw invalid(`Task ID ${key} appears twice in the list`);
		}

		seen.add(key);
	}

	const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<autoTitleDelivery formatVersion="1" type="dtl">'];

	if (!models.length) {
		// An empty set is a complete root with an empty taskList (spec sections 2 and 6)
		lines.push(`  <taskList listId="${listId}" revision="${rev}"></taskList>`);
	} else {
		lines.push(`  <taskList listId="${listId}" revision="${rev}">`);

		for (const task of models) {
			lines.push(...taskLines(task));
		}

		lines.push('  </taskList>');
	}

	lines.push('</autoTitleDelivery>');

	return lines.join('\n');
}

// ---- Revision record (spec section 2) -----------------------------------------------------

/**
 * The 24-byte revision record: six big-endian u32 words
 * (1, 0, deviceListId, deviceRevision, countryListId, countryRevision).
 * Word 1 is unknown; zero as in the capture.
 */
function encodeRevision(deviceListId, deviceRevision, countryListId, countryRevision) {
	if (deviceListId && typeof deviceListId === 'object') {
		({ deviceListId, deviceRevision, countryListId, countryRevision } = deviceListId);
	}

	const words = [
		REVISION_FORMAT_MARKER,
		// Format inferred: the meaning of word 1 (offset 0x04) is unknown; zero as captured
		0,
		parseU32(deviceListId, 'deviceListId'),
		parseU32(deviceRevision, 'deviceRevision'),
		parseU32(countryListId, 'countryListId'),
		parseU32(countryRevision, 'countryRevision')
	];
	const buffer = Buffer.alloc(24);

	words.forEach((word, index) => buffer.writeUInt32BE(word, index * 4));

	return buffer;
}

const RECORD_WORDS = [
	{ offset: 0x00, key: 'marker', label: 'Format marker (NIM checks equality to 1)' },
	{ offset: 0x04, key: 'reserved', label: 'Unknown word (zero, as captured)' },
	{ offset: 0x08, key: 'deviceListId', label: 'Device list ID' },
	{ offset: 0x0C, key: 'deviceRevision', label: 'Device revision (used in the device URL)' },
	{ offset: 0x10, key: 'countryListId', label: 'Country list ID (used in the country URL)' },
	{ offset: 0x14, key: 'countryRevision', label: 'Country revision (used in the country URL)' }
];

/** Decode a 24-byte record into its words (with labels and hex for the web UI). */
function decodeRevision(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length !== 24) {
		throw invalid('A revision record is exactly 24 bytes');
	}

	const out = { words: [] };

	for (const word of RECORD_WORDS) {
		const value = buffer.readUInt32BE(word.offset);
		out[word.key] = value;
		out.words.push({
			offset: `0x${word.offset.toString(16).toUpperCase().padStart(2, '0')}`,
			key: word.key,
			label: word.label,
			value,
			hex: value.toString(16).toUpperCase().padStart(8, '0'),
			notAdvertised: (word.key === 'deviceListId' || word.key === 'countryListId') && value === NOT_ADVERTISED
		});
	}

	out.hex = buffer.toString('hex').toUpperCase().match(/.{8}/g).join(' ');

	return out;
}

// ---- Parser --------------------------------------------------------------------------------

const xmlParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: '',
	attributesGroupName: '@',
	parseAttributeValue: false,
	parseTagValue: false,
	trimValues: false,
	cdataPropName: '#cdata',
	ignoreDeclaration: true,
	ignorePiTags: true,
	isArray: name => ['taskList', 'task', 'index', 'account', 'addOnContents', 'titleTag', 'dummyInfo', 'status'].includes(name)
});

function nodeText(node) {
	if (node === undefined || node === null) {
		return '';
	}

	if (typeof node !== 'object') {
		return String(node);
	}

	let text = '';

	if (node['#cdata'] !== undefined) {
		text += Array.isArray(node['#cdata']) ? node['#cdata'].join('') : String(node['#cdata']);
	}

	if (node['#text'] !== undefined) {
		text += String(node['#text']);
	}

	return text;
}

function attr(node, name) {
	return node && typeof node === 'object' && node['@'] ? node['@'][name] : undefined;
}

function requireAttr(node, name, where) {
	const value = attr(node, name);

	if (value === undefined) {
		throw invalid(`${where} is missing the required ${name} attribute`);
	}

	return value;
}

/** The single child object of a repeated element (first one). */
function firstChild(node, name) {
	const value = node && typeof node === 'object' ? node[name] : undefined;

	return Array.isArray(value) ? value[0] : value;
}

/**
 * Parse an autoTitleDelivery document (dtl or tsl). Returns
 *   { formatVersion, type, lists: [{ list_id, revision, tasks: [model + status?] }], warnings }
 * Numeric domains are validated as in serializeList; titleId is converted to hex.
 */
function parse(xml) {
	const text = Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml || '');

	if (!text.trim()) {
		throw invalid('The document is empty (a zero-byte body is not a parsed zero-task document)');
	}

	if (utf8Length(text) > MAX_XML_BYTES) {
		throw invalid('The document is too large');
	}

	if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
		throw invalid('DOCTYPE and entity declarations are not accepted');
	}

	let document;

	try {
		document = xmlParser.parse(text, true);
	} catch (error) {
		throw invalid(`Not well-formed XML: ${error.message}`);
	}

	const root = document && document.autoTitleDelivery;

	if (!root || typeof root !== 'object') {
		throw invalid('The root element must be autoTitleDelivery');
	}

	const formatVersion = requireAttr(root, 'formatVersion', 'autoTitleDelivery');
	const type = requireAttr(root, 'type', 'autoTitleDelivery');
	const warnings = [];

	if (formatVersion !== '1') {
		warnings.push(`formatVersion is "${formatVersion}" (the firmware requires 1)`);
	}

	if (type !== 'dtl' && type !== 'tsl') {
		warnings.push(`Root type "${type}" is not in the firmware's table (dtl, tsl)`);
	}

	const lists = (root.taskList || []).map((listNode, listIndex) => {
		const where = `taskList ${listIndex + 1}`;
		const list = {
			list_id: parseU32(requireAttr(listNode, 'listId', where), `${where} listId`),
			revision: parseU32(requireAttr(listNode, 'revision', where), `${where} revision`),
			tasks: []
		};
		const tasks = typeof listNode === 'object' && listNode !== null ? listNode.task || [] : [];

		if (tasks.length > MAX_TASKS) {
			warnings.push(`${where} has ${tasks.length} tasks (the reader holds at most ${MAX_TASKS})`);
		}

		tasks.forEach((taskNode, taskIndex) => {
			const at = `${where} task ${taskIndex + 1}`;

			try {
				list.tasks.push(parseTask(taskNode, at));
			} catch (error) {
				throw invalid(error.message.startsWith(at) ? error.message : `${at}: ${error.message}`);
			}
		});

		return list;
	});

	if (!lists.length) {
		warnings.push('The document has no taskList');
	}

	return { formatVersion, type, lists, warnings };
}

/** One <task> node -> validated model (+ status when present). */
function parseTask(taskNode, at) {
	const input = {
		task_id: requireAttr(taskNode, 'taskId', at),
		title_id: decimalToTitleId(requireAttr(taskNode, 'titleId', at)),
		title_version: requireAttr(taskNode, 'titleVersion', at),
		title_type: requireAttr(taskNode, 'titleType', at),
		task_type: requireAttr(taskNode, 'taskType', at),
		is_dummy: attr(taskNode, 'isDummy') === undefined ? false : attr(taskNode, 'isDummy')
	};

	if (input.is_dummy !== false && input.is_dummy !== 'true' && input.is_dummy !== 'false') {
		throw invalid(`${at}: isDummy must be true or false`);
	}

	const account = firstChild(taskNode, 'account');

	if (account !== undefined) {
		input.account = {
			type: attr(account, 'type') === undefined ? 'none' : attr(account, 'type'),
			id: attr(account, 'id') === undefined ? '0' : attr(account, 'id')
		};
	}

	const addOns = firstChild(taskNode, 'addOnContents');

	if (addOns !== undefined) {
		input.add_on_indices = (typeof addOns === 'object' && addOns.index ? addOns.index : []).map(index => requireAttr(index, 'value', `${at} addOnContents/index`));
	}

	const tag = firstChild(taskNode, 'titleTag');

	if (tag !== undefined) {
		input.title_tag = nodeText(tag);
	}

	const dummy = firstChild(taskNode, 'dummyInfo');

	if (dummy !== undefined) {
		const child = name => nodeText(firstChild(dummy, name));
		const resultNode = firstChild(dummy, 'intentionalResultError');

		input.dummy_info = {
			execMode: child('execMode') || 0,
			initialState: child('initialState') || 0,
			idbePath: child('idbePath'),
			installTitlePath: child('installTitlePath'),
			totalDownloadSize: child('totalDownloadSize') || 0,
			totalInstallSize: child('totalInstallSize') || 0,
			downloadDuration: child('downloadDuration') || 0,
			installDuration: child('installDuration') || 0,
			intentionalErrorDuration: child('intentionalErrorDuration') || 0,
			intentionalResultError: {
				Result: nodeText(firstChild(resultNode, 'Result')) || 0,
				ErrorCode: nodeText(firstChild(resultNode, 'ErrorCode')) || 0
			}
		};
	}

	const model = validateTask(input);

	delete model.enabled;
	delete model.notes;

	const status = firstChild(taskNode, 'status');

	if (status !== undefined) {
		model.status = {
			condition: attr(status, 'condition'),
			result: attr(status, 'result'),
			errorCode: attr(status, 'errorCode'),
			decoded: describeResult(attr(status, 'result'))
		};
	}

	return model;
}

// ---- Tokens and helpers ------------------------------------------------------------------

/** Tokens the routes accept: opaque URL-safe text (the console sends 32 lowercase hex digits). */
function isSafeToken(token) {
	return typeof token === 'string' && token.length >= 1 && token.length <= MAX_TOKEN_LENGTH
		&& /^[A-Za-z0-9._~-]+$/.test(token) && token !== '.' && token !== '..';
}

/** The documented token shape (spec section 1): 32 lowercase hex digits. */
function isDocumentedToken(token) {
	return typeof token === 'string' && /^[0-9a-f]{32}$/.test(token);
}

/** Decimal u32 from a URL path segment, or null. */
function pathU32(text) {
	if (typeof text !== 'string' || !/^\d{1,10}$/.test(text)) {
		return null;
	}

	const value = Number(text);

	return value <= MAX_U32 ? value : null;
}

function sha256(text) {
	return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function countryFromXml(xml) {
	if (!xml) {
		return null;
	}

	const match = /<(?:[A-Za-z0-9_]+:)?Country>\s*([A-Za-z]{2})\s*</.exec(xml);

	return match ? match[1].toUpperCase() : null;
}

function normalizeCountry(value, name = 'country') {
	if (isBlank(value)) {
		return null;
	}

	const code = String(value).trim().toUpperCase();

	if (!/^[A-Z]{2}$/.test(code)) {
		throw invalid(`${name} must be a two-letter country code (ISO 3166-1 alpha-2)`);
	}

	return code;
}

function likePattern(text) {
	return `%${String(text).replace(/[\\%_]/g, character => `\\${character}`)}%`;
}

// ---- Service ---------------------------------------------------------------------------

function create(app) {
	const { db, settings } = app;
	let logInsertsSincePrune = 0;

	const now = () => Date.now();
	const notFound = message => new PushmoreError(message, 404);
	const conflict = message => new PushmoreError(message, 409);

	// -- Lists ------------------------------------------------------------------------

	function listRow(id) {
		return db.get('SELECT * FROM pushmore_lists WHERE id = ?', [id]);
	}

	function requireList(id) {
		const list = Number.isInteger(Number(id)) ? listRow(Number(id)) : null;

		if (!list) {
			throw notFound('Unknown Pushmore list');
		}

		return list;
	}

	function listByListId(kind, listId) {
		return db.get('SELECT * FROM pushmore_lists WHERE kind = ? AND list_id = ?', [kind, listId]);
	}

	function taskRows(listRef) {
		return db.all('SELECT * FROM pushmore_tasks WHERE list_ref = ? ORDER BY sort_order, id', [listRef]);
	}

	function currentSnapshot(list) {
		if (!list || list.current_revision === null || list.current_revision === undefined) {
			return null;
		}

		return db.get('SELECT * FROM pushmore_revisions WHERE list_ref = ? AND revision = ?', [list.id, list.current_revision]) || null;
	}

	function defaultListId(kind) {
		const value = Number(settings.get(kind === 'device' ? 'pushmore.defaultDeviceList' : 'pushmore.defaultCountryList'));

		return Number.isInteger(value) && value >= 0 && value < NOT_ADVERTISED ? value : null;
	}

	function titleNames(titleIds) {
		const names = new Map();
		const unique = [...new Set(titleIds)];

		for (let i = 0; i < unique.length; i += 200) {
			const chunk = unique.slice(i, i + 200);
			const rows = db.all(`SELECT title_id, name, category, version FROM titles WHERE platform = 'wup' AND title_id IN (${chunk.map(() => '?').join(', ')})`, chunk);

			for (const row of rows) {
				names.set(row.title_id, row);
			}
		}

		return names;
	}

	/** Task row -> API JSON (model + identifiers, decimal title ID, catalogue name, warnings). */
	function taskJson(row, names) {
		const model = rowToModel(row);
		const title = names ? names.get(row.title_id) : null;

		return {
			id: row.id,
			list_ref: row.list_ref,
			...model,
			title_id_dec: titleIdToDecimal(row.title_id),
			title_name: title ? title.name : null,
			title_category: title ? title.category : categoryForTitleId('wup', row.title_id),
			catalog_version: title ? title.version : null,
			sort_order: row.sort_order,
			warnings: taskWarnings(model),
			created_at: row.created_at,
			updated_at: row.updated_at
		};
	}

	/** Draft state vs the advertised snapshot: never-published | changed | in-sync | empty. */
	function draftState(list, rows, snapshot) {
		const enabled = rows.filter(row => row.enabled);

		if (!snapshot) {
			return { state: 'unpublished', changed: true };
		}

		let xml;

		try {
			xml = serializeList(list, enabled.map(rowToModel), snapshot.revision);
		} catch (error) {
			return { state: 'invalid', changed: true, error: error.message };
		}

		const changed = xml !== snapshot.xml;

		return { state: changed ? 'changed' : 'in-sync', changed };
	}

	function listJson(list, { withState = true } = {}) {
		const rows = taskRows(list.id);
		const snapshot = currentSnapshot(list);
		const state = withState ? draftState(list, rows, snapshot) : null;
		const consoles = db.get('SELECT COUNT(*) AS count FROM pushmore_consoles WHERE device_list_ref = :id OR country_list_ref = :id', { id: list.id }).count;
		const countries = db.all('SELECT country FROM pushmore_country_assignments WHERE list_ref = ? ORDER BY country', [list.id]).map(row => row.country);
		const revisions = db.get('SELECT COUNT(*) AS count FROM pushmore_revisions WHERE list_ref = ?', [list.id]).count;
		const isDefault = defaultListId(list.kind) === list.list_id;

		return {
			...list,
			enabled: Boolean(list.enabled),
			advertised_list_id: snapshot ? snapshot.list_id : null,
			advertised_revision: snapshot ? snapshot.revision : null,
			next_revision: list.current_revision === null ? 1 : (list.current_revision < MAX_U32 ? list.current_revision + 1 : null),
			task_count: rows.length,
			enabled_task_count: rows.filter(row => row.enabled).length,
			published_task_count: snapshot ? snapshot.task_count : null,
			draft_state: state ? state.state : null,
			draft_changed: state ? state.changed : null,
			draft_error: state && state.error ? state.error : null,
			console_count: consoles,
			countries,
			country_count: countries.length,
			revision_count: revisions,
			is_default: isDefault
		};
	}

	function nextListId(kind) {
		if (!LIST_KINDS.includes(kind)) {
			throw invalid('kind must be device or country');
		}

		const used = db.all('SELECT list_id FROM pushmore_lists WHERE kind = ? ORDER BY list_id', [kind]).map(row => row.list_id);

		if (!used.length) {
			return 1;
		}

		const max = used[used.length - 1];

		if (max + 1 < NOT_ADVERTISED) {
			return max + 1;
		}

		const taken = new Set(used);
		let candidate = 1;

		while (taken.has(candidate)) {
			candidate++;
		}

		return candidate;
	}

	function validateListValues(values, existing) {
		const out = {};

		if (!existing) {
			if (!LIST_KINDS.includes(values.kind)) {
				throw invalid('kind must be device or country');
			}

			out.kind = values.kind;
		}

		const kind = existing ? existing.kind : out.kind;

		if (values.list_id !== undefined && !(existing && isBlank(values.list_id))) {
			out.list_id = isBlank(values.list_id) ? nextListId(kind) : parseListId(values.list_id);
		} else if (!existing) {
			out.list_id = nextListId(kind);
		}

		if (out.list_id !== undefined) {
			const other = listByListId(kind, out.list_id);

			if (other && (!existing || other.id !== existing.id)) {
				throw conflict(`A ${kind} list with ID ${out.list_id} already exists (${other.name})`);
			}
		}

		if (values.name !== undefined || !existing) {
			const name = isBlank(values.name) ? `${kind === 'device' ? 'Device' : 'Country'} list ${out.list_id !== undefined ? out.list_id : existing.list_id}` : String(values.name).trim();

			if (name.length > 200) {
				throw invalid('name is too long');
			}

			out.name = name;
		}

		if (values.notes !== undefined) {
			out.notes = isBlank(values.notes) ? null : String(values.notes).slice(0, 5000);
		}

		if (values.enabled !== undefined) {
			out.enabled = parseBool(values.enabled, 'enabled') ? 1 : 0;
		}

		return out;
	}

	// -- Task IDs ------------------------------------------------------------------------

	const TASK_ID_HIGH_WATER = 'pushmore.taskIdHighWater';

	/** Highest task ID ever handed out or stored (task IDs are never reused). */
	function taskIdHighWater() {
		let high = 0n;

		try {
			const stored = settings.get(TASK_ID_HIGH_WATER, '0');
			high = BigInt(/^\d+$/.test(String(stored)) ? String(stored) : '0');
		} catch {
			high = 0n;
		}

		// IDs above 2^63-1 (entered by hand) do not move the automatic counter
		for (const row of db.all('SELECT DISTINCT task_id FROM pushmore_tasks')) {
			const value = /^\d+$/.test(row.task_id) ? BigInt(row.task_id) : 0n;

			if (value > high && value <= MAX_S64) {
				high = value;
			}
		}

		return high;
	}

	function rememberTaskId(taskId) {
		const value = BigInt(taskId);
		let stored = 0n;

		try {
			const text = String(settings.get(TASK_ID_HIGH_WATER, '0'));
			stored = /^\d+$/.test(text) ? BigInt(text) : 0n;
		} catch {
			stored = 0n;
		}

		if (value > stored && value <= MAX_S64) {
			settings.set(TASK_ID_HIGH_WATER, value.toString());
		}
	}

	/** Allocate the next automatic task ID (unique across every list). */
	function allocateTaskId() {
		const next = taskIdHighWater() + 1n;

		if (next > MAX_S64) {
			throw invalid('No automatic task IDs left; enter task IDs by hand');
		}

		rememberTaskId(next);

		return next.toString();
	}

	function duplicateTaskIdWarnings(listRef, taskId, excludeTaskRef) {
		const rows = db.all(`SELECT t.id, l.name, l.kind, l.list_id FROM pushmore_tasks t JOIN pushmore_lists l ON l.id = t.list_ref
			WHERE t.task_id = ? AND t.list_ref != ? AND t.id != ?`, [taskId, listRef, excludeTaskRef || 0]);

		return rows.map(row => `Task ID ${taskId} is also used in ${row.kind} list ${row.list_id} (${row.name}); task IDs are normally unique across all lists.`);
	}

	function nextSortOrder(listRef) {
		const row = db.get('SELECT MAX(sort_order) AS max FROM pushmore_tasks WHERE list_ref = ?', [listRef]);

		return row && row.max !== null ? row.max + 1 : 0;
	}

	function insertTask(listRef, model, sortOrder) {
		const columns = modelToColumns(model);
		const time = now();
		const result = db.run(`INSERT INTO pushmore_tasks (list_ref, task_id, title_id, title_version, title_type, task_type, is_dummy,
			account_type, account_id, add_on_indices, title_tag, dummy_info, sort_order, enabled, notes, created_at, updated_at)
			VALUES (:list_ref, :task_id, :title_id, :title_version, :title_type, :task_type, :is_dummy,
			:account_type, :account_id, :add_on_indices, :title_tag, :dummy_info, :sort_order, :enabled, :notes, :time, :time)`, {
			...columns,
			list_ref: listRef,
			sort_order: sortOrder,
			time
		});

		rememberTaskId(model.task_id);

		return result.lastInsertRowid;
	}

	function assertTaskIdFree(listRef, taskId, excludeTaskRef) {
		const clash = db.get('SELECT id FROM pushmore_tasks WHERE list_ref = ? AND task_id = ? AND id != ?', [listRef, taskId, excludeTaskRef || 0]);

		if (clash) {
			throw conflict(`Task ID ${taskId} is already used in this list`);
		}
	}

	// -- Revisions -----------------------------------------------------------------------

	function applyRetention(listRef) {
		const keep = Math.floor(Number(settings.get('pushmore.revisionRetention')) || 0);

		if (keep <= 0) {
			return 0;
		}

		const list = listRow(listRef);
		const rows = db.all('SELECT id, revision FROM pushmore_revisions WHERE list_ref = ? ORDER BY revision DESC', [listRef]);
		const doomed = rows.slice(Math.max(1, keep)).filter(row => !list || row.revision !== list.current_revision);

		for (const row of doomed) {
			db.run('DELETE FROM pushmore_revisions WHERE id = ?', [row.id]);
		}

		return doomed.length;
	}

	/** Pick the revision for a publish: explicit (must be higher than the current one) or current + 1. */
	function chooseRevision(list, requested) {
		if (!isBlank(requested)) {
			const revision = parseU32(requested, 'revision');

			if (list.current_revision !== null && revision <= list.current_revision) {
				throw conflict(`Revision ${revision} is not higher than the advertised revision ${list.current_revision} of ${list.name}; revisions only increase`);
			}

			const clash = db.get('SELECT id FROM pushmore_revisions WHERE list_ref = ? AND revision = ?', [list.id, revision]);

			if (clash) {
				throw conflict(`Revision ${revision} of ${list.name} already exists`);
			}

			return revision;
		}

		if (list.current_revision === null) {
			const highest = db.get('SELECT MAX(revision) AS max FROM pushmore_revisions WHERE list_ref = ?', [list.id]);

			return highest && highest.max !== null ? highest.max + 1 : 1;
		}

		if (list.current_revision >= MAX_U32) {
			throw conflict(`${list.name} is at the highest revision (4294967295); create a new list`);
		}

		return list.current_revision + 1;
	}

	/**
	 * Store an immutable snapshot of tasks at a revision and make it the advertised one.
	 * Must run inside a transaction (publish / publishMany / runTrial).
	 */
	function storeSnapshot(list, models, revision, { note, source = 'draft' } = {}) {
		const xml = serializeList(list, models, revision);
		const taskCount = models.filter(task => task.enabled !== false).length;
		const time = now();

		db.run(`INSERT INTO pushmore_revisions (list_ref, list_id, revision, xml, sha256, task_count, source, note, published_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
			list.id, list.list_id, revision, xml, sha256(xml), taskCount,
			source, isBlank(note) ? null : String(note).slice(0, 1000), time
		]);

		// Only after the XML body is stored does the revision record advertise it (spec section 5)
		db.run('UPDATE pushmore_lists SET current_revision = ?, published_at = ?, updated_at = ? WHERE id = ?', [revision, time, time, list.id]);

		return { list_ref: list.id, list_id: list.list_id, revision, task_count: taskCount, bytes: utf8Length(xml), published_at: time };
	}

	function draftModels(list) {
		return taskRows(list.id).filter(row => row.enabled).map(rowToModel);
	}

	function revisionJson(row) {
		return {
			id: row.id,
			list_ref: row.list_ref,
			list_id: row.list_id,
			revision: row.revision,
			task_count: row.task_count,
			bytes: utf8Length(row.xml),
			sha256: row.sha256,
			source: row.source,
			note: row.note,
			published_at: row.published_at
		};
	}

	/** Compare two task model lists keyed by task ID. */
	function diffModels(before, after) {
		const fields = ['title_id', 'title_version', 'title_type', 'task_type', 'is_dummy', 'account', 'add_on_indices', 'title_tag', 'dummy_info'];
		const old = new Map(before.map(task => [String(task.task_id), task]));
		const current = new Map(after.map(task => [String(task.task_id), task]));
		const added = [];
		const removed = [];
		const modified = [];
		let unchanged = 0;

		for (const [id, task] of current) {
			const previous = old.get(id);

			if (!previous) {
				added.push({ task_id: id, title_id: task.title_id });
				continue;
			}

			const changes = fields.filter(field => JSON.stringify(previous[field] === undefined ? null : previous[field]) !== JSON.stringify(task[field] === undefined ? null : task[field]));

			if (changes.length) {
				modified.push({ task_id: id, title_id: task.title_id, fields: changes });
			} else {
				unchanged++;
			}
		}

		for (const [id, task] of old) {
			if (!current.has(id)) {
				removed.push({ task_id: id, title_id: task.title_id });
			}
		}

		const order = before.filter(task => current.has(String(task.task_id))).map(task => String(task.task_id)).join(',')
			!== after.filter(task => old.has(String(task.task_id))).map(task => String(task.task_id)).join(',');

		return { added, removed, modified, unchanged, reordered: order };
	}

	// -- Consoles and resolution ------------------------------------------------------------

	function consoleRow(id) {
		return db.get('SELECT * FROM pushmore_consoles WHERE id = ?', [id]);
	}

	function consoleByToken(token) {
		return db.get('SELECT * FROM pushmore_consoles WHERE token = ?', [token]);
	}

	function requireConsole(id) {
		const row = Number.isInteger(Number(id)) ? consoleRow(Number(id)) : null;

		if (!row) {
			throw notFound('Unknown Pushmore console');
		}

		return row;
	}

	function windowMs() {
		const seconds = Number(settings.get('pushmore.autoLinkWindowSeconds'));

		return Math.max(1, Number.isFinite(seconds) ? seconds : 120) * 1000;
	}

	/** Country from the most recent ECS request of the linked device (or, unlinked, of the console's IP). */
	function ecsCountry(consoleEntry, device) {
		let row = null;

		if (device) {
			row = db.get(`SELECT request_xml FROM soap_log WHERE service = 'ecs' AND device_id = ? AND request_xml LIKE '%Country>%'
				ORDER BY id DESC LIMIT 1`, [device.device_id]);
		} else if (consoleEntry && consoleEntry.last_ip && consoleEntry.last_seen_at) {
			row = db.get(`SELECT request_xml FROM soap_log WHERE service = 'ecs' AND ip = ? AND created_at >= ? AND request_xml LIKE '%Country>%'
				ORDER BY id DESC LIMIT 1`, [consoleEntry.last_ip, consoleEntry.last_seen_at - windowMs()]);
		}

		return row ? countryFromXml(row.request_xml) : null;
	}

	/** A list a console may be advertised: enabled with a published snapshot. */
	function usable(list) {
		if (!list) {
			return { ok: false, reason: 'list deleted' };
		}

		if (!list.enabled) {
			return { ok: false, reason: `${list.kind} list ${list.list_id} (${list.name}) is disabled` };
		}

		const snapshot = currentSnapshot(list);

		if (!snapshot) {
			return { ok: false, reason: `${list.kind} list ${list.list_id} (${list.name}) has not been published` };
		}

		return { ok: true, snapshot };
	}

	function pair(list, snapshot, source, extra = {}) {
		return {
			advertised: true,
			list_ref: list.id,
			list_id: snapshot.list_id,
			revision: snapshot.revision,
			name: list.name,
			source,
			skipped: [],
			...extra
		};
	}

	// Format inferred: a list that is not advertised is written as (0xFFFFFFFF, 0), as in the
	// spec's (1, 9999, 0xFFFFFFFF, 0) example; the worker skips the ID, the console has not
	// been tested with it (spec section 2).
	function notAdvertised(reason, skipped = [], extra = {}) {
		return { advertised: false, list_ref: null, list_id: NOT_ADVERTISED, revision: 0, name: null, source: null, reason, skipped, ...extra };
	}

	/** Effective device list: console assignment -> default device list -> not advertised. */
	function resolveDevice(entry) {
		const skipped = [];

		if (entry && entry.device_list_ref) {
			const list = listRow(entry.device_list_ref);
			const check = usable(list);

			if (check.ok) {
				return pair(list, check.snapshot, 'console');
			}

			skipped.push(`assigned: ${check.reason}`);
		}

		const defaultId = defaultListId('device');

		if (defaultId !== null) {
			const list = listByListId('device', defaultId);
			const check = list ? usable(list) : { ok: false, reason: `default device list ${defaultId} does not exist` };

			if (check.ok) {
				return pair(list, check.snapshot, 'default', { skipped });
			}

			skipped.push(`default: ${check.reason}`);
		}

		return notAdvertised(skipped.length ? 'no usable device list' : 'no device list assigned and no default', skipped);
	}

	/**
	 * Effective country list: console override -> assignment of the console's country
	 * (console override, else linked device's country, else the country of its most recent
	 * ECS request) -> default country list -> not advertised.
	 */
	function resolveCountry(entry, device) {
		const skipped = [];
		let country = null;
		let countrySource = null;

		if (entry && entry.country) {
			country = entry.country;
			countrySource = 'console';
		} else if (device && device.country && /^[A-Za-z]{2}$/.test(device.country)) {
			country = device.country.toUpperCase();
			countrySource = 'device';
		} else if (entry) {
			country = ecsCountry(entry, device);
			countrySource = country ? 'ecs' : null;
		}

		const extra = { country, country_source: countrySource };

		if (entry && entry.country_list_ref) {
			const list = listRow(entry.country_list_ref);
			const check = usable(list);

			if (check.ok) {
				return pair(list, check.snapshot, 'console', extra);
			}

			skipped.push(`console override: ${check.reason}`);
		}

		if (country) {
			const assignment = db.get('SELECT list_ref FROM pushmore_country_assignments WHERE country = ?', [country]);

			if (assignment) {
				const list = listRow(assignment.list_ref);
				const check = usable(list);

				if (check.ok) {
					return pair(list, check.snapshot, 'country', { ...extra, skipped });
				}

				skipped.push(`country ${country}: ${check.reason}`);
			}
		}

		const defaultId = defaultListId('country');

		if (defaultId !== null) {
			const list = listByListId('country', defaultId);
			const check = list ? usable(list) : { ok: false, reason: `default country list ${defaultId} does not exist` };

			if (check.ok) {
				return pair(list, check.snapshot, 'default', { ...extra, skipped });
			}

			skipped.push(`default: ${check.reason}`);
		}

		return notAdvertised(skipped.length ? 'no usable country list' : 'no country list for this console and no default', skipped, extra);
	}

	/** What a revision poll by this console row would receive (no side effects). */
	function resolveRow(entry) {
		const device = entry && entry.device_ref ? app.services.devices.findById(entry.device_ref) : null;
		let deviceList;
		let countryList;

		if (entry && !entry.enabled) {
			deviceList = notAdvertised('console disabled');
			countryList = notAdvertised('console disabled');
		} else {
			deviceList = resolveDevice(entry);
			countryList = resolveCountry(entry, device);
		}

		const record = encodeRevision(deviceList.list_id, deviceList.revision, countryList.list_id, countryList.revision);

		return {
			console: entry || null,
			device: device || null,
			deviceList,
			countryList,
			record,
			decoded: decodeRevision(record)
		};
	}

	function consoleUrls(token, resolution) {
		const domains = app.services.domains;
		const url = (kind, path) => (domains ? domains.url('wup', kind, path) : path);

		return {
			revision: url('pushmore', `/pushmore/r/${token}`),
			device: resolution.deviceList.advertised ? url('pushmo', `/pushmo/d/${token}/${resolution.deviceList.revision}`) : null,
			country: resolution.countryList.advertised ? url('pushmo', `/pushmo/c/${resolution.countryList.list_id}/${resolution.countryList.revision}`) : null
		};
	}

	/** Devices whose ECS requests came from this IP around a time. */
	function linkCandidates(ip, at, { window = windowMs() } = {}) {
		if (!ip || !at) {
			return [];
		}

		const rows = db.all(`SELECT device_id, action, created_at, request_xml FROM soap_log
			WHERE service = 'ecs' AND ip = ? AND created_at BETWEEN ? AND ? AND device_id IS NOT NULL AND device_id != ''
			ORDER BY created_at`, [ip, at - window, at + window]);
		const byDevice = new Map();

		for (const row of rows) {
			const entry = byDevice.get(row.device_id) || { device_id: row.device_id, requests: 0, system_calls: 0, closest_ms: Infinity, first_at: row.created_at };
			entry.requests++;

			if (row.action === 'GetAccountStatus' && /ServiceLevel>\s*SYSTEM\s*</i.test(row.request_xml || '')) {
				entry.system_calls++;
			}

			entry.closest_ms = Math.min(entry.closest_ms, Math.abs(row.created_at - at));
			byDevice.set(row.device_id, entry);
		}

		const devices = app.services.devices;

		return [...byDevice.values()]
			.map(entry => ({ ...entry, device: devices.findByDeviceId(entry.device_id) || null }))
			.filter(entry => entry.device && entry.device.platform === 'wup')
			.sort((a, b) => b.system_calls - a.system_calls || a.closest_ms - b.closest_ms);
	}

	/**
	 * Auto-link a console token to the device whose ECS request came from the same IP
	 * within the window around a revision poll (ECS GetAccountStatus SYSTEM follows the
	 * revision GET; spec section 1). Only for consoles in link_mode 'auto' without a device.
	 * at/ip default to the console's last poll. Returns the linked device or null.
	 */
	function tryAutoLink(consoleRef, { ip, at } = {}) {
		if (!settings.get('pushmore.autoLinkDevices')) {
			return null;
		}

		const entry = consoleRow(consoleRef);

		if (!entry || entry.device_ref || entry.link_mode !== 'auto') {
			return null;
		}

		const candidates = linkCandidates(ip || entry.last_ip, at || entry.last_seen_at);

		if (!candidates.length) {
			return null;
		}

		const system = candidates.filter(candidate => candidate.system_calls > 0);

		if (candidates.length > 1 && system.length === 1) {
			candidates.splice(0, candidates.length, system[0]);
		}

		if (candidates.length > 1) {
			const note = `ambiguous: ${candidates.length} devices sent ECS requests from ${ip || entry.last_ip} around the poll`;

			if (entry.link_note !== note) {
				db.run('UPDATE pushmore_consoles SET link_note = ? WHERE id = ?', [note, entry.id]);
			}

			return null;
		}

		const device = candidates[0].device;

		db.run(`UPDATE pushmore_consoles SET device_ref = ?, linked_at = ?, link_note = ?, updated_at = ?
			WHERE id = ? AND device_ref IS NULL AND link_mode = 'auto'`, [
			device.id, now(), `auto-linked from ECS ${candidates[0].system_calls ? 'GetAccountStatus SYSTEM' : 'request'} (${candidates[0].closest_ms} ms from the poll)`, now(), entry.id
		]);
		app.logger.info(`[PUSHMORE] Linked console token ${entry.token} to device ${device.device_id}`);

		return device;
	}

	/** Pushmore consoles that belong to a device making an ECS request now (see createAdvertisedRecords). */
	function consolesForEcs(device, ip) {
		const linked = db.all('SELECT * FROM pushmore_consoles WHERE device_ref = ? AND enabled = 1', [device.id]);

		if (linked.length || !settings.get('pushmore.autoLinkDevices')) {
			return linked;
		}

		// Not linked yet: the token that polled just before this request. From this IP if there is one, else
		// from anywhere (the revision record is plain HTTP, ECS often arrives through an HTTPS proxy with
		// another address). With several candidates nothing is guessed.
		const recent = db.all(`SELECT * FROM pushmore_consoles WHERE device_ref IS NULL AND link_mode = 'auto' AND enabled = 1
			AND last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 50`, [now() - windowMs()]);
		const sameIp = recent.filter(entry => ip && entry.last_ip === ip);
		const candidates = sameIp.length ? sameIp : recent;

		if (candidates.length !== 1) {
			if (candidates.length) {
				app.logger.warn(`[PUSHMORE] ${candidates.length} unlinked consoles polled recently; link device ${device.device_id} on the Pushmore page so its records can be created`);
			}

			return [];
		}

		return candidates;
	}

	function autoLinkPending() {
		if (!settings.get('pushmore.autoLinkDevices')) {
			return 0;
		}

		let linked = 0;

		for (const row of db.all('SELECT id FROM pushmore_consoles WHERE device_ref IS NULL AND link_mode = \'auto\' AND last_ip IS NOT NULL ORDER BY last_seen_at DESC LIMIT 200')) {
			if (tryAutoLink(row.id)) {
				linked++;
			}
		}

		return linked;
	}

	function consoleJson(entry, { withResolution = true } = {}) {
		const device = entry.device_ref ? app.services.devices.findById(entry.device_ref) : null;
		const out = {
			...entry,
			enabled: Boolean(entry.enabled),
			documented_token: isDocumentedToken(entry.token),
			device: device ? { id: device.id, device_id: device.device_id, account_id: device.account_id, status: device.status, country: device.country, region: device.region, serial_no: device.serial_no } : null
		};
		const listInfo = ref => {
			const list = ref ? listRow(ref) : null;

			return list ? { id: list.id, list_id: list.list_id, name: list.name, current_revision: list.current_revision } : null;
		};

		out.device_list = listInfo(entry.device_list_ref);
		out.country_list = listInfo(entry.country_list_ref);

		if (withResolution) {
			const resolution = resolveRow(entry);
			out.effective = {
				device: resolution.deviceList,
				country: resolution.countryList,
				record_hex: resolution.decoded.hex
			};
			out.urls = consoleUrls(entry.token, resolution);
		}

		return out;
	}

	function validateConsoleValues(values, existing) {
		const out = {};

		if (!existing || values.token !== undefined) {
			const token = typeof values.token === 'string' ? values.token.trim() : '';

			if (!isSafeToken(token)) {
				throw invalid('token must be 1-128 URL-safe characters (consoles send 32 lowercase hex digits)');
			}

			const other = consoleByToken(token);

			if (other && (!existing || other.id !== existing.id)) {
				throw conflict('A console with this token already exists');
			}

			out.token = token;
		}

		if (values.label !== undefined) {
			out.label = isBlank(values.label) ? null : String(values.label).trim().slice(0, 200);
		}

		if (values.notes !== undefined) {
			out.notes = isBlank(values.notes) ? null : String(values.notes).slice(0, 5000);
		}

		if (values.enabled !== undefined) {
			out.enabled = parseBool(values.enabled, 'enabled') ? 1 : 0;
		}

		for (const [key, kind] of [['device_list_ref', 'device'], ['country_list_ref', 'country']]) {
			if (values[key] !== undefined) {
				if (isBlank(values[key])) {
					out[key] = null;
				} else {
					const list = listRow(Number(values[key]));

					if (!list || list.kind !== kind) {
						throw invalid(`${key} must be the id of a ${kind} list`);
					}

					out[key] = list.id;
				}
			}
		}

		if (values.country !== undefined) {
			out.country = normalizeCountry(values.country);
		}

		if (values.device_ref !== undefined) {
			if (isBlank(values.device_ref)) {
				out.device_ref = null;
			} else {
				const device = app.services.devices.findById(Number(values.device_ref)) || app.services.devices.findByDeviceId(String(values.device_ref));

				if (!device) {
					throw invalid('device_ref must be a known device');
				}

				out.device_ref = device.id;
			}

			// An admin choice (including clearing the link) stops auto-linking unless link_mode says otherwise
			out.link_mode = 'manual';
			out.linked_at = out.device_ref ? now() : null;
			out.link_note = out.device_ref ? 'linked by an admin' : 'unlinked by an admin';
		}

		if (values.link_mode !== undefined) {
			if (!['auto', 'manual'].includes(values.link_mode)) {
				throw invalid('link_mode must be auto or manual');
			}

			out.link_mode = values.link_mode;

			if (values.link_mode === 'auto' && values.device_ref === undefined) {
				out.link_note = null;
			}
		}

		return out;
	}

	function updateColumns(table, id, values) {
		const entries = Object.entries(values).filter(([, value]) => value !== undefined);

		if (!entries.length) {
			return;
		}

		entries.push(['updated_at', now()]);
		// Column names come from the validators above, never from request text
		db.run(`UPDATE ${table} SET ${entries.map(([key]) => `${key} = :${key}`).join(', ')} WHERE id = :__id`, {
			...Object.fromEntries(entries),
			__id: id
		});
	}

	// -- Log --------------------------------------------------------------------------------

	function writeLog(entry) {
		const retention = Number(settings.get('pushmore.logRetention')) || 0;

		if (retention <= 0) {
			return;
		}

		try {
			db.run(`INSERT INTO pushmore_log (created_at, route, method, path, token, list_id, revision, http_status, bytes, ip,
				user_agent, host, console_ref, list_ref, note)
				VALUES (:created_at, :route, :method, :path, :token, :list_id, :revision, :http_status, :bytes, :ip,
				:user_agent, :host, :console_ref, :list_ref, :note)`, {
				created_at: entry.created_at || now(),
				route: entry.route,
				method: entry.method || 'GET',
				path: entry.path ? String(entry.path).slice(0, 512) : null,
				token: entry.token ? String(entry.token).slice(0, 256) : null,
				list_id: entry.list_id === undefined ? null : entry.list_id,
				revision: entry.revision === undefined ? null : entry.revision,
				http_status: entry.http_status,
				bytes: entry.bytes || 0,
				ip: entry.ip || null,
				user_agent: entry.user_agent ? String(entry.user_agent).slice(0, 512) : null,
				host: entry.host ? String(entry.host).slice(0, 256) : null,
				console_ref: entry.console_ref || null,
				list_ref: entry.list_ref || null,
				note: entry.note ? String(entry.note).slice(0, 1000) : null
			});

			logInsertsSincePrune++;

			if (logInsertsSincePrune >= 100) {
				logInsertsSincePrune = 0;
				db.run('DELETE FROM pushmore_log WHERE id <= (SELECT id FROM pushmore_log ORDER BY id DESC LIMIT 1 OFFSET ?)', [retention]);
			}
		} catch (error) {
			app.logger.error(`[PUSHMORE] Failed to write the request log: ${error.message}`);
		}
	}

	// -- Public API ------------------------------------------------------------------------

	const service = {
		PushmoreError,
		NOT_ADVERTISED,
		MAX_TASKS,
		MAX_ADD_ONS,
		ACCOUNT_TYPES,
		DUMMY_DEFAULTS,
		TRIALS,
		CONSOLE_FILES,
		SPEC_DEVICE_TASKS,
		SPEC_COUNTRY_TASKS,
		serializeList,
		encodeRevision,
		decodeRevision,
		parse,
		validateTask,
		validateDummyInfo,
		titleIdToDecimal,
		decimalToTitleId,
		isSafeToken,
		isDocumentedToken,
		pathU32,
		parseU32,
		parseU64,
		parseS32,
		parseS64,
		parseU8,
		parseU16,

		isEnabled() {
			return Boolean(settings.get('pushmore.enabled'));
		},

		/** Console-facing URL templates (from the Domains page hostnames). */
		urlTemplates() {
			const domains = app.services.domains;

			return {
				revision: domains.url('wup', 'pushmore', '/pushmore/r/{token}'),
				device: domains.url('wup', 'pushmo', '/pushmo/d/{token}/{deviceRevision}'),
				country: domains.url('wup', 'pushmo', '/pushmo/c/{countryListId}/{countryRevision}')
			};
		},

		overview() {
			const count = sql => db.get(sql).count;
			const lists = db.all('SELECT kind, COUNT(*) AS count, SUM(CASE WHEN current_revision IS NOT NULL THEN 1 ELSE 0 END) AS published FROM pushmore_lists GROUP BY kind');
			const byKind = kind => lists.find(row => row.kind === kind) || { count: 0, published: 0 };

			return {
				enabled: service.isEnabled(),
				urls: service.urlTemplates(),
				counts: {
					deviceLists: byKind('device').count,
					deviceListsPublished: byKind('device').published || 0,
					countryLists: byKind('country').count,
					countryListsPublished: byKind('country').published || 0,
					consoles: count('SELECT COUNT(*) AS count FROM pushmore_consoles'),
					linkedConsoles: count('SELECT COUNT(*) AS count FROM pushmore_consoles WHERE device_ref IS NOT NULL'),
					countryAssignments: count('SELECT COUNT(*) AS count FROM pushmore_country_assignments'),
					requests: count('SELECT COUNT(*) AS count FROM pushmore_log'),
					failedRequests: count('SELECT COUNT(*) AS count FROM pushmore_log WHERE http_status >= 400')
				},
				defaults: service.getDefaults(),
				lastRequest: db.get('SELECT * FROM pushmore_log ORDER BY id DESC LIMIT 1') || null
			};
		},

		// ---- Lists ----

		nextListId,

		listLists({ kind } = {}) {
			if (kind !== undefined && kind !== null && kind !== '' && !LIST_KINDS.includes(kind)) {
				throw invalid('kind must be device or country');
			}

			const rows = kind
				? db.all('SELECT * FROM pushmore_lists WHERE kind = ? ORDER BY list_id', [kind])
				: db.all('SELECT * FROM pushmore_lists ORDER BY kind, list_id');

			return rows.map(row => listJson(row));
		},

		getList(id) {
			return listJson(requireList(id));
		},

		/** List with its draft tasks, diff against the advertised snapshot and revisions. */
		getListDetail(id) {
			const list = requireList(id);
			const rows = taskRows(list.id);
			const names = titleNames(rows.map(row => row.title_id));

			return {
				list: listJson(list),
				tasks: rows.map(row => taskJson(row, names)),
				diff: service.diff(list.id),
				revisions: db.all('SELECT * FROM pushmore_revisions WHERE list_ref = ? ORDER BY revision DESC', [list.id]).map(revisionJson),
				consoles: db.all('SELECT id, token, label FROM pushmore_consoles WHERE device_list_ref = :id OR country_list_ref = :id ORDER BY id', { id: list.id }),
				urls: service.urlTemplates()
			};
		},

		createList(values = {}) {
			const clean = validateListValues(values, null);
			const time = now();
			const result = db.run(`INSERT INTO pushmore_lists (kind, list_id, name, notes, enabled, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`, [clean.kind, clean.list_id, clean.name, clean.notes || null, clean.enabled === undefined ? 1 : clean.enabled, time, time]);

			return listJson(listRow(result.lastInsertRowid));
		},

		updateList(id, values = {}) {
			const list = requireList(id);
			const clean = validateListValues(values, list);

			db.transaction(() => {
				updateColumns('pushmore_lists', list.id, clean);

				// Keep a default pointing at this list when its ID changes
				if (clean.list_id !== undefined && clean.list_id !== list.list_id && defaultListId(list.kind) === list.list_id) {
					settings.set(list.kind === 'device' ? 'pushmore.defaultDeviceList' : 'pushmore.defaultCountryList', clean.list_id);
				}
			});

			return listJson(listRow(list.id));
		},

		deleteList(id) {
			const list = requireList(id);

			db.transaction(() => {
				if (defaultListId(list.kind) === list.list_id) {
					settings.set(list.kind === 'device' ? 'pushmore.defaultDeviceList' : 'pushmore.defaultCountryList', -1);
				}

				db.run('DELETE FROM pushmore_lists WHERE id = ?', [list.id]);
			});

			return { deleted: true };
		},

		// ---- Tasks ----

		listTasks(listRef) {
			const list = requireList(listRef);
			const rows = taskRows(list.id);
			const names = titleNames(rows.map(row => row.title_id));

			return rows.map(row => taskJson(row, names));
		},

		getTask(listRef, taskRef) {
			const row = db.get('SELECT * FROM pushmore_tasks WHERE id = ? AND list_ref = ?', [Number(taskRef), Number(listRef)]);

			if (!row) {
				throw notFound('Unknown task');
			}

			return row;
		},

		/** Add one task (task_id assigned automatically when missing). Returns { task, warnings }. */
		createTask(listRef, input = {}) {
			const list = requireList(listRef);
			const model = validateTask(input);

			return db.transaction(() => {
				if (model.task_id === null) {
					model.task_id = allocateTaskId();
				}

				assertTaskIdFree(list.id, model.task_id);

				const sortOrder = isBlank(input.sort_order) ? nextSortOrder(list.id) : Number(input.sort_order) || 0;
				const id = insertTask(list.id, model, sortOrder);
				const row = db.get('SELECT * FROM pushmore_tasks WHERE id = ?', [id]);
				const warnings = [...taskWarnings(model), ...duplicateTaskIdWarnings(list.id, model.task_id, id)];
				const count = db.get('SELECT COUNT(*) AS count FROM pushmore_tasks WHERE list_ref = ? AND enabled = 1', [list.id]).count;

				if (count > MAX_TASKS) {
					warnings.push(`The list has ${count} enabled tasks; at most ${MAX_TASKS} can be published.`);
				}

				return { task: taskJson(row, titleNames([row.title_id])), warnings };
			});
		},

		updateTask(listRef, taskRef, input = {}) {
			const list = requireList(listRef);
			const row = service.getTask(list.id, taskRef);
			const model = validateTask(input, rowToModel(row));

			if (model.task_id === null) {
				model.task_id = row.task_id;
			}

			assertTaskIdFree(list.id, model.task_id, row.id);

			const columns = modelToColumns(model);

			if (input.sort_order !== undefined && !isBlank(input.sort_order)) {
				columns.sort_order = Number(input.sort_order) || 0;
			}

			updateColumns('pushmore_tasks', row.id, columns);
			rememberTaskId(model.task_id);

			const updated = db.get('SELECT * FROM pushmore_tasks WHERE id = ?', [row.id]);

			return {
				task: taskJson(updated, titleNames([updated.title_id])),
				warnings: [...taskWarnings(model), ...duplicateTaskIdWarnings(list.id, model.task_id, row.id)]
			};
		},

		deleteTask(listRef, taskRef) {
			const row = service.getTask(Number(listRef), taskRef);
			db.run('DELETE FROM pushmore_tasks WHERE id = ?', [row.id]);

			return { deleted: true };
		},

		/** Set the task order: ids = every task row id of the list in the new order. */
		reorderTasks(listRef, ids) {
			const list = requireList(listRef);

			if (!Array.isArray(ids)) {
				throw invalid('order must be a list of task ids');
			}

			const rows = taskRows(list.id);
			const known = new Set(rows.map(row => row.id));
			const order = ids.map(Number);

			if (order.length !== rows.length || new Set(order).size !== order.length || !order.every(id => known.has(id))) {
				throw invalid('order must list every task of the list exactly once');
			}

			db.transaction(() => {
				order.forEach((id, index) => db.run('UPDATE pushmore_tasks SET sort_order = ?, updated_at = ? WHERE id = ?', [index, now(), id]));
			});

			return service.listTasks(list.id);
		},

		/** Move one task up (-1) or down (+1). */
		moveTask(listRef, taskRef, delta) {
			const list = requireList(listRef);
			const rows = taskRows(list.id);
			const index = rows.findIndex(row => row.id === Number(taskRef));

			if (index < 0) {
				throw notFound('Unknown task');
			}

			const target = Math.max(0, Math.min(rows.length - 1, index + (Number(delta) < 0 ? -1 : 1)));
			const [moved] = rows.splice(index, 1);
			rows.splice(target, 0, moved);

			return service.reorderTasks(list.id, rows.map(row => row.id));
		},

		/**
		 * Add tasks for several titles at once (title picker). Task IDs are assigned
		 * automatically. options: { titles: [{ title_id, title_version? } | "hex"],
		 *   version_mode: 'zero' | 'catalog', title_type, task_type, title_type_mode: 'fixed' | 'category',
		 *   skip_existing (default true) }
		 */
		bulkAddTitles(listRef, options = {}) {
			const list = requireList(listRef);
			const titles = Array.isArray(options.titles) ? options.titles : [];

			if (!titles.length) {
				throw invalid('Choose at least one title');
			}

			if (titles.length > 500) {
				throw invalid('Add at most 500 titles at once');
			}

			const versionMode = options.version_mode === 'catalog' ? 'catalog' : 'zero';
			const titleTypeMode = options.title_type_mode === 'category' ? 'category' : 'fixed';
			const titleType = parseU8(isBlank(options.title_type) ? 0 : options.title_type, 'title_type');
			const taskType = parseU8(isBlank(options.task_type) ? 0 : options.task_type, 'task_type');
			const skipExisting = options.skip_existing !== false;
			const entries = titles.map(entry => (typeof entry === 'string' ? { title_id: entry } : entry || {}));
			const hexes = entries.map(entry => parseTitleIdHex(entry.title_id));
			const names = titleNames(hexes);
			const existing = new Set(taskRows(list.id).map(row => row.title_id));
			const added = [];
			const skipped = [];
			const warnings = [];

			db.transaction(() => {
				let order = nextSortOrder(list.id);

				entries.forEach((entry, index) => {
					const hex = hexes[index];

					if (skipExisting && existing.has(hex)) {
						skipped.push({ title_id: hex, reason: 'already in the list' });
						return;
					}

					const catalog = names.get(hex);
					let version = 0;

					if (!isBlank(entry.title_version)) {
						version = entry.title_version;
					} else if (versionMode === 'catalog' && catalog && catalog.version !== null && catalog.version !== undefined) {
						version = catalog.version;
					}

					// By category: update 1, add-on content 2, anything else 0 (see lib/pushmore-types.js)
					let type = titleType;

					if (titleTypeMode === 'category') {
						type = titleTypeForCategory(categoryForTitleId('wup', hex));
					}

					const model = validateTask({ title_id: hex, title_version: version, title_type: type, task_type: taskType, is_dummy: false });
					model.task_id = allocateTaskId();
					const id = insertTask(list.id, model, order++);
					existing.add(hex);
					warnings.push(...taskWarnings(model));
					added.push(taskJson(db.get('SELECT * FROM pushmore_tasks WHERE id = ?', [id]), names));
				});
			});

			const count = db.get('SELECT COUNT(*) AS count FROM pushmore_tasks WHERE list_ref = ? AND enabled = 1', [list.id]).count;

			if (count > MAX_TASKS) {
				warnings.push(`The list has ${count} enabled tasks; at most ${MAX_TASKS} can be published.`);
			}

			return { added, skipped, warnings };
		},

		/** Title picker: Wii U titles from the title database. */
		searchTitles({ q, limit = 50, offset = 0, category } = {}) {
			const size = Math.max(1, Math.min(Number(limit) || 50, 200));
			const start = Math.max(0, Number(offset) || 0);
			const search = typeof q === 'string' ? q.trim().slice(0, 100) : '';
			const titleDb = app.services.titleDb;
			let result = null;
			let source = 'titles';

			if (titleDb && typeof titleDb.list === 'function') {
				try {
					const listed = titleDb.list({ platform: 'wup', q: search || undefined, category: category || undefined, limit: size, offset: start, sort: 'name' });

					if (listed && Array.isArray(listed.items)) {
						result = { items: listed.items, total: Number(listed.total) || listed.items.length };
						source = 'titleDb';
					}
				} catch (error) {
					app.logger.warn(`[PUSHMORE] titleDb.list failed, using the titles table: ${error.message}`);
				}
			}

			if (!result) {
				const where = ['platform = \'wup\''];
				const params = { limit: size, offset: start };

				if (search) {
					where.push('(title_id LIKE :q ESCAPE \'\\\' OR name LIKE :q ESCAPE \'\\\' OR publisher LIKE :q ESCAPE \'\\\' OR product_code LIKE :q ESCAPE \'\\\')');
					params.q = likePattern(search.replace(/^0x/i, ''));
				}

				if (category) {
					where.push('category = :category');
					params.category = String(category);
				}

				const clause = where.join(' AND ');
				const { limit: pageSize, offset: pageStart, ...filters } = params;
				result = {
					items: db.all(`SELECT * FROM titles WHERE ${clause} ORDER BY name IS NULL, name COLLATE NOCASE, title_id LIMIT :pageSize OFFSET :pageStart`, { ...filters, pageSize, pageStart }),
					total: db.get(`SELECT COUNT(*) AS count FROM titles WHERE ${clause}`, filters).count
				};
			}

			return {
				source,
				total: result.total,
				items: result.items.map(row => ({
					title_id: row.title_id,
					title_id_dec: titleIdToDecimal(row.title_id),
					name: row.name || null,
					publisher: row.publisher || null,
					category: row.category || categoryForTitleId('wup', row.title_id),
					region: row.region || null,
					version: row.version === undefined ? null : row.version,
					enabled: row.enabled === undefined ? true : Boolean(row.enabled)
				}))
			};
		},

		// ---- Publishing ----

		/** Draft vs the advertised snapshot. */
		diff(listRef) {
			const list = requireList(listRef);
			const snapshot = currentSnapshot(list);
			const draft = draftModels(list);
			const state = draftState(list, taskRows(list.id), snapshot);
			let published = [];

			if (snapshot) {
				try {
					const parsed = parse(snapshot.xml);
					published = parsed.lists.length ? parsed.lists[0].tasks : [];
				} catch {
					published = [];
				}
			}

			return {
				base_revision: snapshot ? snapshot.revision : null,
				base_list_id: snapshot ? snapshot.list_id : null,
				list_id_changed: Boolean(snapshot && snapshot.list_id !== list.list_id),
				changed: state.changed,
				state: state.state,
				error: state.error || null,
				draft_tasks: draft.length,
				published_tasks: published.length,
				...diffModels(published, draft)
			};
		},

		/** Draft serialized at the next revision (what Publish would store). */
		preview(listRef, revision) {
			const list = requireList(listRef);
			const rev = isBlank(revision) ? chooseRevision(list, null) : parseU32(revision, 'revision');

			return { revision: rev, list_id: list.list_id, xml: serializeList(list, draftModels(list), rev) };
		},

		/**
		 * Publish the draft as a new immutable revision and advertise it.
		 * options: { revision (explicit, > current), note }
		 */
		publish(listRef, { revision, note } = {}) {
			return service.publishMany([listRef], { revision, note })[0];
		},

		/**
		 * Publish several lists in one transaction (e.g. a device + country pair), so the
		 * revision record never advertises one list's new revision before the other's XML
		 * is stored. With an explicit revision every list gets that revision.
		 */
		publishMany(listRefs, { revision, note } = {}) {
			if (!Array.isArray(listRefs) || !listRefs.length) {
				throw invalid('Choose at least one list to publish');
			}

			const lists = [...new Set(listRefs.map(Number))].map(id => requireList(id));

			return db.transaction(() => {
				const results = lists.map(list => {
					const models = draftModels(list);

					if (models.length > MAX_TASKS) {
						throw invalid(`${list.name} has ${models.length} enabled tasks; at most ${MAX_TASKS} can be published`);
					}

					const rev = chooseRevision(list, revision);
					const stored = storeSnapshot(list, models, rev, { note, source: 'draft' });
					app.logger.info(`[PUSHMORE] Published ${list.kind} list ${list.list_id} (${list.name}) revision ${rev} with ${models.length} task(s)`);

					return { ...stored, name: list.name, kind: list.kind };
				});

				for (const list of lists) {
					applyRetention(list.id);
				}

				return results;
			});
		},

		listRevisions(listRef) {
			const list = requireList(listRef);

			return db.all('SELECT * FROM pushmore_revisions WHERE list_ref = ? ORDER BY revision DESC', [list.id]).map(revisionJson);
		},

		/** A stored snapshot (with its XML). */
		getRevision(listRef, revision) {
			const list = requireList(listRef);
			const row = db.get('SELECT * FROM pushmore_revisions WHERE list_ref = ? AND revision = ?', [list.id, parseU32(revision, 'revision')]);

			if (!row) {
				throw notFound('Unknown revision');
			}

			return { ...revisionJson(row), xml: row.xml, current: row.revision === list.current_revision };
		},

		deleteRevision(listRef, revision) {
			const list = requireList(listRef);
			const rev = parseU32(revision, 'revision');

			if (list.current_revision === rev) {
				throw conflict('The advertised revision cannot be deleted; publish a newer one first');
			}

			const result = db.run('DELETE FROM pushmore_revisions WHERE list_ref = ? AND revision = ?', [list.id, rev]);

			if (!result.changes) {
				throw notFound('Unknown revision');
			}

			return { deleted: true };
		},

		applyRetention,

		// ---- Import / export ----

		exportList(listRef) {
			const list = requireList(listRef);

			return {
				format: 'pushmore-list',
				version: 1,
				exported_at: now(),
				kind: list.kind,
				list_id: list.list_id,
				name: list.name,
				notes: list.notes || null,
				current_revision: list.current_revision,
				tasks: taskRows(list.id).map(row => {
					const model = rowToModel(row);

					return { ...model, title_id_dec: titleIdToDecimal(model.title_id) };
				})
			};
		},

		/**
		 * Import a list draft from a JSON export or an autoTitleDelivery XML document.
		 * options: { list_ref (replace that list's draft), kind, list_id, name (new list) }
		 * Imported task IDs are kept (stable across revisions).
		 */
		importList(data, options = {}) {
			let tasks;
			let meta = {};
			const warnings = [];

			if (typeof data === 'string' || Buffer.isBuffer(data)) {
				const text = Buffer.isBuffer(data) ? data.toString('utf8') : data;

				if (text.trim().startsWith('<')) {
					const parsed = parse(text);

					if (!parsed.lists.length) {
						throw invalid('The XML document has no taskList');
					}

					if (parsed.lists.length > 1) {
						warnings.push('The document has several taskLists; only the first one was imported.');
					}

					warnings.push(...parsed.warnings);

					if (parsed.lists[0].tasks.some(task => task.status)) {
						warnings.push('status elements were ignored (the server never writes them).');
					}

					tasks = parsed.lists[0].tasks.map(task => {
						const copy = { ...task };
						delete copy.status;

						return copy;
					});
					meta = { list_id: parsed.lists[0].list_id };
				} else {
					try {
						data = JSON.parse(text);
					} catch {
						throw invalid('Import data must be a JSON export or an autoTitleDelivery XML document');
					}
				}
			}

			if (!tasks) {
				if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) {
					throw invalid('A JSON import needs a "tasks" array');
				}

				tasks = data.tasks;
				meta = { kind: data.kind, list_id: data.list_id, name: data.name, notes: data.notes };
			}

			if (tasks.length > 500) {
				throw invalid('Too many tasks');
			}

			const models = tasks.map((task, index) => {
				try {
					return validateTask(task);
				} catch (error) {
					throw invalid(`Task ${index + 1}: ${error.message}`);
				}
			});
			const ids = models.filter(model => model.task_id !== null).map(model => model.task_id);

			if (new Set(ids).size !== ids.length) {
				throw invalid('The import contains the same task ID twice');
			}

			return db.transaction(() => {
				let list;

				if (!isBlank(options.list_ref)) {
					list = requireList(options.list_ref);
					db.run('DELETE FROM pushmore_tasks WHERE list_ref = ?', [list.id]);
				} else {
					const kind = options.kind || meta.kind;
					let listId = isBlank(options.list_id) ? meta.list_id : options.list_id;

					if (!isBlank(listId) && listByListId(kind, parseListId(listId))) {
						warnings.push(`A ${kind} list with ID ${listId} already exists; the import got the next free ID.`);
						listId = null;
					}

					list = listRow(service.createList({
						kind,
						list_id: isBlank(listId) ? undefined : listId,
						name: isBlank(options.name) ? meta.name : options.name,
						notes: meta.notes
					}).id);
				}

				models.forEach((model, index) => {
					if (model.task_id === null) {
						model.task_id = allocateTaskId();
					}

					insertTask(list.id, model, index);
					warnings.push(...taskWarnings(model), ...duplicateTaskIdWarnings(list.id, model.task_id));
				});

				return { list: listJson(listRow(list.id)), imported: models.length, warnings: [...new Set(warnings)] };
			});
		},

		// ---- Consoles ----

		listConsoles({ q, limit = 100, offset = 0 } = {}) {
			autoLinkPending();

			const where = [];
			const params = { limit: Math.max(1, Math.min(Number(limit) || 100, 500)), offset: Math.max(0, Number(offset) || 0) };

			if (typeof q === 'string' && q.trim()) {
				where.push('(c.token LIKE :q ESCAPE \'\\\' OR c.label LIKE :q ESCAPE \'\\\' OR c.last_ip LIKE :q ESCAPE \'\\\' OR d.device_id LIKE :q ESCAPE \'\\\')');
				params.q = likePattern(q.trim());
			}

			const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
			const { limit: size, offset: start, ...filters } = params;
			const rows = db.all(`SELECT c.* FROM pushmore_consoles c LEFT JOIN devices d ON d.id = c.device_ref ${clause}
				ORDER BY c.last_seen_at IS NULL, c.last_seen_at DESC, c.id DESC LIMIT :size OFFSET :start`, { ...filters, size, start });
			const total = db.get(`SELECT COUNT(*) AS count FROM pushmore_consoles c LEFT JOIN devices d ON d.id = c.device_ref ${clause}`, filters).count;

			return { items: rows.map(row => consoleJson(row)), total };
		},

		getConsole(id) {
			const entry = requireConsole(id);
			tryAutoLink(entry.id);

			return consoleJson(consoleRow(entry.id));
		},

		createConsole(values = {}) {
			const clean = validateConsoleValues(values, null);
			const time = now();
			const result = db.run('INSERT INTO pushmore_consoles (token, created_by, created_at, updated_at) VALUES (?, \'admin\', ?, ?)', [clean.token, time, time]);
			delete clean.token;
			updateColumns('pushmore_consoles', result.lastInsertRowid, clean);

			return consoleJson(consoleRow(result.lastInsertRowid));
		},

		updateConsole(id, values = {}) {
			const entry = requireConsole(id);
			const clean = validateConsoleValues(values, entry);
			updateColumns('pushmore_consoles', entry.id, clean);

			if (clean.link_mode === 'auto') {
				tryAutoLink(entry.id);
			}

			return consoleJson(consoleRow(entry.id));
		},

		deleteConsole(id) {
			const entry = requireConsole(id);
			db.run('DELETE FROM pushmore_consoles WHERE id = ?', [entry.id]);

			return { deleted: true };
		},

		/** Devices that sent ECS requests from the console's IP around its recent polls. */
		consoleLinkCandidates(id) {
			const entry = requireConsole(id);
			const polls = db.all('SELECT created_at, ip FROM pushmore_log WHERE token = ? AND route = \'revision\' ORDER BY id DESC LIMIT 10', [entry.token]);
			const seen = new Map();

			for (const poll of polls.length ? polls : [{ created_at: entry.last_seen_at, ip: entry.last_ip }]) {
				for (const candidate of linkCandidates(poll.ip, poll.created_at)) {
					const previous = seen.get(candidate.device_id);

					if (!previous || candidate.closest_ms < previous.closest_ms) {
						seen.set(candidate.device_id, candidate);
					}
				}
			}

			return [...seen.values()].map(candidate => ({
				device_ref: candidate.device.id,
				device_id: candidate.device_id,
				account_id: candidate.device.account_id,
				country: candidate.device.country,
				requests: candidate.requests,
				system_calls: candidate.system_calls,
				closest_ms: candidate.closest_ms
			}));
		},

		tryAutoLink,
		autoLinkPending,

		/**
		 * Give a Wii U a purchase record for each title in the lists its last revision poll advertised.
		 * NIM polls the revision record, syncs its tickets with ECS and only then downloads the lists
		 * and checks the rights, so this runs before ECS answers with the ticket list.
		 * Returns { created: [title IDs], missing: [title IDs that could not be ticketed] }.
		 */
		createAdvertisedRecords(device, { ip } = {}) {
			const result = { created: [], missing: [] };

			if (!device || device.platform !== 'wup' || !service.isEnabled() || !settings.get('pushmore.autoCreateRecords')) {
				return result;
			}

			const { purchases, tickets } = app.services;
			const titles = new Map();
			const dlc = app.services.dlc;

			for (const entry of consolesForEcs(device, ip)) {
				for (const kind of ['device', 'country']) {
					const list = entry[`last_${kind}_list_ref`] ? listRow(entry[`last_${kind}_list_ref`]) : null;
					const revision = entry[`last_${kind}_revision`];
					const snapshot = list && list.enabled
						? db.get('SELECT xml FROM pushmore_revisions WHERE list_ref = ? AND revision = ?', [list.id, revision])
						: null;

					for (const task of snapshot ? parse(snapshot.xml).lists.flatMap(item => item.tasks) : []) {
						if (!task.is_dummy) {
							let advertised = titles.get(task.title_id);

							if (!advertised) {
								advertised = {
									notes: `Pushmore ${kind} list ${list.list_id}, revision ${revision}`,
									addOnIndices: new Set()
								};
								titles.set(task.title_id, advertised);
							}

							for (const index of task.add_on_indices || []) {
								advertised.addOnIndices.add(index);
							}
						}
					}
				}
			}

			db.transaction(() => {
				for (const [titleId, advertised] of titles) {
					if (db.get('SELECT 1 AS found FROM purchases WHERE device_ref = ? AND platform = \'wup\' AND title_id = ?', [device.id, titleId])) {
						continue;
					}

					const isPack = dlc.isPackTitle('wup', titleId);
					const packIndexes = [...advertised.addOnIndices].sort((a, b) => a - b);
					let ticket;

					if (isPack) {
						const soldIndexes = dlc.soldIndexes('wup', titleId);
						const validPackIndexes = packIndexes.length && packIndexes.every(index => soldIndexes.includes(index));

						if (validPackIndexes) {
							ticket = db.all(`SELECT * FROM tickets WHERE platform = 'wup' AND title_id = ? AND kind = 'common'
								ORDER BY COALESCE(title_version, 0) DESC, id DESC`, [titleId])
								.find(candidate => dlc.ticketMatches(candidate, packIndexes, soldIndexes));

							if (!ticket && settings.get('ecs.autoGenerateTicket') !== false) {
								ticket = tickets.makeTicket('wup', titleId, 0, packIndexes, 'common');
							}
						}
					} else {
						ticket = tickets.findCommon('wup', titleId);

						if (!ticket && settings.get('ecs.autoGenerateTicket') !== false) {
							ticket = tickets.makeTicket('wup', titleId, 0, [], 'common');
						}
					}

					if (!ticket) {
						result.missing.push(titleId);
						continue;
					}

					const { purchase } = purchases.createFromTicket(ticket, {
						device_ref: device.id,
						source: 'pushmore',
						notes: advertised.notes
					});

					if (isPack) {
						dlc.assign(purchase, ticket, packIndexes);
					}

					result.created.push(titleId);
				}
			});

			if (result.created.length) {
				app.logger.info(`[PUSHMORE] Created purchase record(s) for device ${device.device_id}: ${result.created.join(', ')}`);
			}

			if (result.missing.length) {
				app.logger.warn(`[PUSHMORE] Device ${device.device_id} was advertised title(s) without a common ticket in the ticket library, or DLC tasks without matching pack rights (set add-on indices): ${result.missing.join(', ')}`);
			}

			return result;
		},

		/**
		 * What GET /pushmore/r/<token> answers for a token (no side effects): the
		 * effective device and country lists, the 24-byte record and its decoding.
		 */
		resolveConsole(token, ip) {
			const entry = consoleByToken(token) || null;
			const resolution = resolveRow(entry);

			return { ...resolution, token, ip: ip || null, urls: consoleUrls(token, resolution) };
		},

		/** Revision record for a console row (admin view: hex + decoded words). */
		consoleRevisionRecord(id) {
			const entry = requireConsole(id);
			const resolution = resolveRow(entry);

			return {
				token: entry.token,
				hex: resolution.decoded.hex,
				bytes: [...resolution.record].map(byte => byte.toString(16).toUpperCase().padStart(2, '0')).join(' '),
				base64: resolution.record.toString('base64'),
				words: resolution.decoded.words,
				device: resolution.deviceList,
				country: resolution.countryList,
				urls: consoleUrls(entry.token, resolution)
			};
		},

		/**
		 * Handle a revision poll: record/update the console, resolve its lists and
		 * remember what was advertised. Returns { record, resolution, consoleRef, previous, recorded }.
		 */
		recordRevisionPoll(token, { ip, userAgent } = {}) {
			const time = now();
			let entry = consoleByToken(token) || null;
			const previous = entry ? { ip: entry.last_ip, at: entry.last_seen_at } : null;
			let recorded = false;

			if (!entry && settings.get('pushmore.recordUnknownConsoles')) {
				db.run('INSERT INTO pushmore_consoles (token, created_by, first_seen_at, created_at, updated_at) VALUES (?, \'console\', ?, ?, ?)', [token, time, time, time]);
				entry = consoleByToken(token);
				recorded = true;
				app.logger.info(`[PUSHMORE] New console token ${token}`);
			}

			const resolution = resolveRow(entry);

			if (entry) {
				db.run(`UPDATE pushmore_consoles SET first_seen_at = COALESCE(first_seen_at, :time), last_seen_at = :time, last_ip = :ip,
					last_user_agent = :ua, poll_count = poll_count + 1,
					last_device_list_ref = :dref, last_device_list_id = :did, last_device_revision = :drev,
					last_country_list_ref = :cref, last_country_list_id = :cid, last_country_revision = :crev
					WHERE id = :id`, {
					time,
					ip: ip || null,
					ua: userAgent ? String(userAgent).slice(0, 512) : null,
					dref: resolution.deviceList.list_ref,
					did: resolution.deviceList.list_id,
					drev: resolution.deviceList.revision,
					cref: resolution.countryList.list_ref,
					cid: resolution.countryList.list_id,
					crev: resolution.countryList.revision,
					id: entry.id
				});
			}

			return { record: resolution.record, resolution, consoleRef: entry ? entry.id : null, previous, recorded };
		},

		/**
		 * Snapshot for GET /pushmo/d/<token>/<revision>: the effective device list of the
		 * token at that revision, else the list the last revision poll advertised.
		 * Returns { snapshot, list, consoleRef } or { error }.
		 */
		findDeviceSnapshot(token, revision) {
			const entry = consoleByToken(token) || null;

			if (entry && !entry.enabled) {
				return { error: 'console disabled', consoleRef: entry.id };
			}

			const candidates = [];
			const effective = resolveDevice(entry);

			if (effective.list_ref) {
				candidates.push(effective.list_ref);
			}

			if (entry && entry.device_list_ref && !candidates.includes(entry.device_list_ref)) {
				candidates.push(entry.device_list_ref);
			}

			if (entry && entry.last_device_list_ref && !candidates.includes(entry.last_device_list_ref)) {
				candidates.push(entry.last_device_list_ref);
			}

			if (!candidates.length) {
				return { error: entry ? 'no device list assigned to this token' : 'unknown token and no default device list', consoleRef: entry ? entry.id : null };
			}

			for (const ref of candidates) {
				const list = listRow(ref);

				if (!list || !list.enabled) {
					continue;
				}

				const snapshot = db.get('SELECT * FROM pushmore_revisions WHERE list_ref = ? AND revision = ?', [ref, revision]);

				if (snapshot) {
					return { snapshot, list, consoleRef: entry ? entry.id : null };
				}
			}

			return { error: `no published device list revision ${revision} for this token`, consoleRef: entry ? entry.id : null };
		},

		/** Note the device list GET on the console row. */
		recordDeviceGet(consoleRef, revision, status) {
			if (consoleRef) {
				db.run('UPDATE pushmore_consoles SET last_device_get_at = ?, last_device_get_revision = ?, last_device_get_status = ? WHERE id = ?', [now(), revision, status, consoleRef]);
			}
		},

		/** Snapshot for GET /pushmo/c/<listId>/<revision>. Returns { snapshot, list } or { error }. */
		findCountrySnapshot(listId, revision) {
			const snapshot = db.get(`SELECT r.* FROM pushmore_revisions r JOIN pushmore_lists l ON l.id = r.list_ref
				WHERE l.kind = 'country' AND r.list_id = ? AND r.revision = ?
				ORDER BY (l.list_id = r.list_id) DESC, r.published_at DESC LIMIT 1`, [listId, revision]);

			if (!snapshot) {
				const list = listByListId('country', listId);

				return { error: list ? `country list ${listId} has no published revision ${revision}` : `no country list ${listId}` };
			}

			const list = listRow(snapshot.list_ref);

			if (!list.enabled) {
				return { error: `country list ${listId} is disabled`, list };
			}

			return { snapshot, list };
		},

		// ---- Countries ----

		getDefaults() {
			const describe = kind => {
				const listId = defaultListId(kind);
				const list = listId === null ? null : listByListId(kind, listId);

				return { list_id: listId, list_ref: list ? list.id : null, name: list ? list.name : null, current_revision: list ? list.current_revision : null, missing: listId !== null && !list };
			};

			return { device: describe('device'), country: describe('country') };
		},

		/** Set the default lists: { device_list_ref, country_list_ref } (null = none). */
		setDefaults(values = {}) {
			for (const [key, kind, setting] of [['device_list_ref', 'device', 'pushmore.defaultDeviceList'], ['country_list_ref', 'country', 'pushmore.defaultCountryList']]) {
				if (values[key] === undefined) {
					continue;
				}

				if (isBlank(values[key])) {
					settings.set(setting, -1);
					continue;
				}

				const list = listRow(Number(values[key]));

				if (!list || list.kind !== kind) {
					throw invalid(`${key} must be the id of a ${kind} list`);
				}

				settings.set(setting, list.list_id);
			}

			return service.getDefaults();
		},

		/** Every known country (plus assigned unknown codes) with its country list. */
		listCountries() {
			const countries = app.services.countries;
			const known = countries ? countries.list() : [];
			const assignments = new Map(db.all(`SELECT a.country, a.list_ref, l.list_id, l.name, l.current_revision, l.enabled
				FROM pushmore_country_assignments a JOIN pushmore_lists l ON l.id = a.list_ref`).map(row => [row.country, row]));
			const consoleCounts = new Map(db.all(`SELECT UPPER(COALESCE(c.country, d.country)) AS country, COUNT(*) AS count
				FROM pushmore_consoles c LEFT JOIN devices d ON d.id = c.device_ref
				WHERE COALESCE(c.country, d.country) IS NOT NULL GROUP BY 1`).map(row => [row.country, row.count]));
			const items = known.map(country => ({ code: country.code, name: country.name, region: country.region, known: true }));

			for (const code of assignments.keys()) {
				if (!items.some(item => item.code === code)) {
					items.push({ code, name: code, region: null, known: false });
				}
			}

			return {
				regions: countries ? countries.REGIONS : [],
				defaults: service.getDefaults(),
				items: items.map(item => {
					const assignment = assignments.get(item.code);

					return {
						...item,
						list_ref: assignment ? assignment.list_ref : null,
						list_id: assignment ? assignment.list_id : null,
						list_name: assignment ? assignment.name : null,
						current_revision: assignment ? assignment.current_revision : null,
						list_enabled: assignment ? Boolean(assignment.enabled) : null,
						consoles: consoleCounts.get(item.code) || 0
					};
				}),
				total: items.length
			};
		},

		/**
		 * Assign one country list to many countries (or clear them with list_ref null).
		 * values: { countries: ['US', ...] } and/or { region: 'USA' }, list_ref
		 */
		assignCountries(values = {}) {
			const codes = new Set();

			for (const code of Array.isArray(values.countries) ? values.countries : []) {
				codes.add(normalizeCountry(code, 'countries'));
			}

			if (!isBlank(values.region)) {
				const region = String(values.region).trim().toUpperCase();
				const members = (app.services.countries ? app.services.countries.list() : []).filter(country => country.region === region);

				if (!members.length) {
					throw invalid(`Unknown region ${region}`);
				}

				for (const country of members) {
					codes.add(country.code);
				}
			}

			if (!codes.size) {
				throw invalid('Choose at least one country or a region');
			}

			let listRef = null;

			if (!isBlank(values.list_ref)) {
				const list = listRow(Number(values.list_ref));

				if (!list || list.kind !== 'country') {
					throw invalid('list_ref must be the id of a country list');
				}

				listRef = list.id;
			}

			db.transaction(() => {
				for (const code of codes) {
					if (listRef === null) {
						db.run('DELETE FROM pushmore_country_assignments WHERE country = ?', [code]);
					} else {
						db.run(`INSERT INTO pushmore_country_assignments (country, list_ref, created_at, updated_at) VALUES (?, ?, ?, ?)
							ON CONFLICT(country) DO UPDATE SET list_ref = excluded.list_ref, updated_at = excluded.updated_at`, [code, listRef, now(), now()]);
					}
				}
			});

			return { updated: codes.size, countries: [...codes].sort() };
		},

		// ---- Log and trace ----

		log: writeLog,

		listLog({ route, token, ip, status, limit = 100, offset = 0 } = {}) {
			const where = [];
			const params = { limit: Math.max(1, Math.min(Number(limit) || 100, 500)), offset: Math.max(0, Number(offset) || 0) };

			if (route) {
				if (!['revision', 'device', 'country', 'other'].includes(route)) {
					throw invalid('route must be revision, device, country or other');
				}

				where.push('route = :route');
				params.route = route;
			}

			if (token) {
				where.push('token = :token');
				params.token = String(token);
			}

			if (ip) {
				where.push('ip = :ip');
				params.ip = String(ip);
			}

			if (status === 'error') {
				where.push('http_status >= 400');
			} else if (status === 'ok') {
				where.push('http_status < 400');
			}

			const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
			const { limit: size, offset: start, ...filters } = params;

			return {
				items: db.all(`SELECT * FROM pushmore_log ${clause} ORDER BY id DESC LIMIT :size OFFSET :start`, { ...filters, size, start }),
				total: db.get(`SELECT COUNT(*) AS count FROM pushmore_log ${clause}`, filters).count
			};
		},

		clearLog() {
			return { deleted: db.run('DELETE FROM pushmore_log').changes };
		},

		/**
		 * Ordered server trace for a console (spec section 6): its Pushmore requests, the
		 * country GETs from its IPs and the ECS requests of its device / IPs, oldest first,
		 * with a diagnosis of the last poll.
		 */
		trace(id, { limit = 200 } = {}) {
			const entry = requireConsole(id);
			tryAutoLink(entry.id);

			const fresh = consoleRow(entry.id);
			const device = fresh.device_ref ? app.services.devices.findById(fresh.device_ref) : null;
			const size = Math.max(1, Math.min(Number(limit) || 200, 1000));
			const ips = [...new Set([fresh.last_ip, ...db.all('SELECT DISTINCT ip FROM pushmore_log WHERE token = ? AND ip IS NOT NULL ORDER BY id DESC LIMIT 20', [fresh.token]).map(row => row.ip)].filter(Boolean))];
			const ipList = ips.length ? ips.map((_, index) => `:ip${index}`).join(', ') : 'NULL';
			const ipParams = Object.fromEntries(ips.map((ip, index) => [`ip${index}`, ip]));

			const pushmore = db.all(`SELECT * FROM pushmore_log WHERE token = :token OR (route = 'country' AND ip IN (${ipList}))
				ORDER BY id DESC LIMIT :limit`, { token: fresh.token, limit: size, ...ipParams });
			const ecs = db.all(`SELECT id, created_at, trace_sequence, action, device_id, account_id, error_code, error_message, http_status, ip, request_xml
				FROM soap_log WHERE service = 'ecs' AND (device_id = :device OR ip IN (${ipList}))
				ORDER BY id DESC LIMIT :limit`, { device: device ? device.device_id : null, limit: size, ...ipParams });

			// Before shared sequence numbers existed, only the order within each log was recorded.
			// For tied historical timestamps, keep Pushmore first and use each log's own row IDs.
			const rows = [...pushmore, ...ecs].sort((a, b) => a.created_at - b.created_at
				|| (a.trace_sequence || 0) - (b.trace_sequence || 0)
				|| Number(!!b.route) - Number(!!a.route)
				|| a.id - b.id).slice(-size);
			const events = rows.map(row => {
				if (row.route) {
					return {
						at: row.created_at,
						source: 'pushmore',
						kind: row.route,
						status: row.http_status,
						ok: row.http_status < 400,
						list_id: row.list_id,
						revision: row.revision,
						bytes: row.bytes,
						ip: row.ip,
						note: row.note,
						path: row.path
					};
				}

				const level = /ServiceLevel>\s*([A-Za-z]+)\s*</.exec(row.request_xml || '');

				return {
					at: row.created_at,
					source: 'ecs',
					kind: row.action || 'unknown',
					service_level: level ? level[1].toUpperCase() : null,
					status: row.http_status,
					error_code: row.error_code,
					ok: row.http_status < 400 && !row.error_code,
					ip: row.ip,
					device_id: row.device_id,
					note: row.error_message
				};
			});

			return { console: consoleJson(fresh), ips, events, diagnosis: service.diagnose(events) };
		},

		/** Spec section 6 failure diagnosis for the last poll in a trace. */
		diagnose(events) {
			let start = -1;

			for (let i = events.length - 1; i >= 0; i--) {
				if (events[i].source === 'pushmore' && events[i].kind === 'revision') {
					start = i;
					break;
				}
			}

			if (start < 0) {
				return { stage: 'no-poll', summary: 'No revision poll from this console is in the log yet.', hints: ['The console polls at boot (including standby) and when returning to the Wii U Menu. Check that pushmore.wup.shop.* resolves to this server.'] };
			}

			const run = events.slice(start);
			const revision = run[0];
			const ecs = run.filter(event => event.source === 'ecs');
			const device = run.filter(event => event.source === 'pushmore' && event.kind === 'device');
			const country = run.filter(event => event.source === 'pushmore' && event.kind === 'country');
			const failedLists = [...device, ...country].filter(event => !event.ok);
			const hints = [];
			let stage;
			let summary;

			if (!revision.ok) {
				stage = 'revision-failed';
				summary = `The revision GET was answered with HTTP ${revision.status}${revision.note ? ` (${revision.note})` : ''}.`;
			} else if (!ecs.length && !device.length && !country.length) {
				stage = 'revision-last';
				summary = 'The revision GET is the last request of this poll.';
				hints.push('Check the advertised pairs against the console\'s stored state: NIM only continues when a list ID changed or a revision rose.');
				hints.push('An existing empty or unreadable status file may also stop the stored-state read.');
			} else if (!device.length && !country.length) {
				stage = 'ecs-last';
				const last = ecs[ecs.length - 1];
				summary = `ECS ${last.kind}${last.service_level ? ` (${last.service_level})` : ''} is the last request${last.error_code ? `; it returned ErrorCode ${last.error_code}` : ''}.`;
				hints.push('Compare this ECS response with the earlier successful SYSTEM account check.');
			} else if (failedLists.length) {
				stage = 'list-failed';
				summary = `A list GET failed: ${failedLists.map(event => `${event.kind} revision ${event.revision === null ? '?' : event.revision} -> HTTP ${event.status}${event.note ? ` (${event.note})` : ''}`).join('; ')}.`;
				hints.push('NIM\'s recovery from a missing server version has not been established. Keep advertised revisions published until the console has fetched them.');
			} else {
				stage = device.length && country.length ? 'lists-fetched' : 'one-list-fetched';
				summary = `${device.length ? 'Device' : ''}${device.length && country.length ? ' and country' : (country.length ? 'Country' : '')} list GET${device.length && country.length ? 's' : ''} completed.`;
				hints.push('Compare the saved device_download_task_list.xml / country_download_task_list.xml with the served bytes.');
				hints.push('Inspect task_register_status_list.tmp.xml and task_register_status_list.xml; distinguish an empty file from a parsed zero-task document.');
				hints.push('A committed task followed by no transfer points to downstream account, version, entitlement, installed-state or scheduler checks.');
			}

			if (!ecs.length && (device.length || country.length)) {
				hints.push('No ECS request was seen between the revision GET and the list GETs from this console\'s IP (the observed flow calls GetAccountStatus SYSTEM first).');
			}

			return {
				stage,
				summary,
				hints,
				poll_at: revision.at,
				steps: run.map(event => ({ at: event.at, source: event.source, kind: event.kind, ok: event.ok, status: event.status }))
			};
		},

		// ---- Trials (spec section 6) ----

		trials() {
			return TRIALS.map(trial => ({
				id: trial.id,
				name: trial.name,
				revision: trial.revision,
				summary: trial.summary,
				evidence: trial.evidence,
				device_tasks: trial.deviceTasks.map(task => ({ ...task, title_id_dec: titleIdToDecimal(task.title_id) })),
				country_tasks: trial.countryTasks.map(task => ({ ...task, title_id_dec: titleIdToDecimal(task.title_id) })),
				record_args: [1, trial.revision, 1, trial.revision]
			}));
		},

		/** Revision a trial would use for a pair of lists: the trial's own, or higher than both current ones. */
		trialRevision(trialId, deviceList, countryList) {
			const trial = TRIALS.find(entry => entry.id === Number(trialId));
			const highest = Math.max(deviceList.current_revision === null ? -1 : deviceList.current_revision, countryList.current_revision === null ? -1 : countryList.current_revision);

			return Math.max(trial ? trial.revision : 1, highest + 1);
		},

		/**
		 * Publish a trial pair: the trial's tasks (not the drafts, which stay unchanged) to the
		 * chosen device and country lists at one revision, in one transaction. Optionally
		 * assigns both lists to a console (device list + country list override).
		 * options: { device_list_ref, country_list_ref, console_ref, revision, note }
		 */
		runTrial(trialId, options = {}) {
			const trial = TRIALS.find(entry => entry.id === Number(trialId));

			if (!trial) {
				throw notFound('Unknown trial');
			}

			const deviceList = requireList(options.device_list_ref);
			const countryList = requireList(options.country_list_ref);

			if (deviceList.kind !== 'device' || countryList.kind !== 'country') {
				throw invalid('Choose a device list and a country list');
			}

			const revision = isBlank(options.revision) ? service.trialRevision(trial.id, deviceList, countryList) : parseU32(options.revision, 'revision');
			const consoleEntry = isBlank(options.console_ref) ? null : requireConsole(options.console_ref);
			const toModel = task => validateTask({ task_id: task.task_id, title_id: task.title_id, title_version: 0, title_type: 0, task_type: 0, is_dummy: false });
			const note = isBlank(options.note) ? `Trial ${trial.id}: ${trial.name}` : String(options.note);

			const result = db.transaction(() => {
				const device = storeSnapshot(deviceList, trial.deviceTasks.map(toModel), chooseRevision(deviceList, revision), { note, source: 'trial' });
				const country = storeSnapshot(countryList, trial.countryTasks.map(toModel), chooseRevision(countryList, revision), { note, source: 'trial' });

				if (consoleEntry) {
					updateColumns('pushmore_consoles', consoleEntry.id, { device_list_ref: deviceList.id, country_list_ref: countryList.id, enabled: 1 });
				}

				applyRetention(deviceList.id);
				applyRetention(countryList.id);

				return { device, country };
			});

			app.logger.info(`[PUSHMORE] Published trial ${trial.id} (${trial.name}) at revision ${revision}`);

			const record = encodeRevision(deviceList.list_id, revision, countryList.list_id, revision);

			return {
				trial: trial.id,
				revision,
				device: { ...result.device, name: deviceList.name },
				country: { ...result.country, name: countryList.name },
				expected_record: decodeRevision(record),
				console: consoleEntry ? consoleJson(consoleRow(consoleEntry.id)) : null,
				evidence: trial.evidence
			};
		}
	};

	return service;
}

module.exports = {
	create,
	PushmoreError,
	NOT_ADVERTISED,
	MAX_TASKS,
	DUMMY_DEFAULTS,
	TRIALS,
	SPEC_DEVICE_TASKS,
	SPEC_COUNTRY_TASKS,
	serializeList,
	encodeRevision,
	decodeRevision,
	parse,
	validateTask,
	validateDummyInfo,
	titleIdToDecimal,
	decimalToTitleId,
	isSafeToken,
	isDocumentedToken,
	pathU32,
	parseU32,
	parseU64,
	parseS32,
	parseS64,
	parseU8,
	parseU16,
	parseListId
};
