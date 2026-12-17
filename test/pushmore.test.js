// Pushmore automatic title delivery (Wii U): the 24-byte revision record, the
// delivery-task list XML (spec sections 2-4), publishing/revisions, console
// resolution and auto-linking, the three console routes and the admin API.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, DEVICE_IDS } = require('./helpers');
const pushmore = require('../src/services/pushmore');

const TOKEN = '0123456789abcdef0123456789abcdef';
const TOKEN_2 = 'fedcba9876543210fedcba9876543210';

// ---- Spec fixtures (Wii U Pushmore spec, sections 2, 3, 4 and 6) ------------------------

const SPEC_RECORD_HEX = '00000001 00000000 00000001 0000270F 00000001 0000270F';

// Section 3, device response (GET /pushmo/d/{token}/9999), exactly as printed
const SPEC_DEVICE_XML = [
	'<?xml version="1.0" encoding="UTF-8"?>',
	'<autoTitleDelivery formatVersion="1" type="dtl">',
	'  <taskList listId="1" revision="9999">',
	'    <task taskId="1001" titleId="1407383743151361" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>',
	'    <task taskId="1002" titleId="1407375153272064" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>',
	'  </taskList>',
	'</autoTitleDelivery>'
].join('\n');

// Section 3, country response (GET /pushmo/c/1/9999)
const SPEC_COUNTRY_XML = [
	'<?xml version="1.0" encoding="UTF-8"?>',
	'<autoTitleDelivery formatVersion="1" type="dtl">',
	'  <taskList listId="1" revision="9999">',
	'    <task taskId="1003" titleId="1407375153224704" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>',
	'    <task taskId="1004" titleId="1407375153223680" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>',
	'  </taskList>',
	'</autoTitleDelivery>'
].join('\n');

// Section 6, trial 1 (zero tasks)
const SPEC_EMPTY_XML = [
	'<?xml version="1.0" encoding="UTF-8"?>',
	'<autoTitleDelivery formatVersion="1" type="dtl">',
	'  <taskList listId="1" revision="10000"></taskList>',
	'</autoTitleDelivery>'
].join('\n');

// Section 4 fragment with all optional children (status removed: the server never writes it)
const SPEC_FRAGMENT = [
	'<task taskId="2001" titleId="1407383743151361" titleVersion="0" titleType="0" taskType="0" isDummy="true">',
	'  <account type="none" id="0"/>',
	'  <addOnContents>',
	'    <index value="0"/>',
	'    <index value="1"/>',
	'  </addOnContents>',
	'  <titleTag><![CDATA[example-tag]]></titleTag>',
	'  <dummyInfo>',
	'    <execMode>0</execMode>',
	'    <initialState>0</initialState>',
	'    <idbePath/>',
	'    <totalDownloadSize>0</totalDownloadSize>',
	'    <totalInstallSize>0</totalInstallSize>',
	'    <downloadDuration>0</downloadDuration>',
	'    <installDuration>0</installDuration>',
	'    <intentionalErrorDuration>0</intentionalErrorDuration>',
	'    <intentionalResultError>',
	'      <Result>0</Result>',
	'      <ErrorCode>0</ErrorCode>',
	'    </intentionalResultError>',
	'    <installTitlePath/>',
	'  </dummyInfo>',
	'</task>'
];

const DEVICE_TASKS = [
	{ task_id: '1001', title_id: '000500021012BD01' },
	{ task_id: '1002', title_id: '0005000010139500' }
];
const COUNTRY_TASKS = [
	{ task_id: '1003', title_id: '000500001012DC00' },
	{ task_id: '1004', title_id: '000500001012D800' }
];

// ---- Local helpers ---------------------------------------------------------------------------

async function startApp(t, options = {}) {
	const app = await startTestApp(options);
	t.after(() => app.close());

	return app;
}

/** GET a console route; returns { status, headers, body (Buffer) }. */
async function get(app, path, headers = {}) {
	const response = await app.fetch(path, { headers: { Host: 'pushmore.wup.shop.nintendo.net', 'User-Agent': 'NIM test', ...headers } });

	return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}

function hexWords(buffer) {
	return buffer.toString('hex').toUpperCase().match(/.{8}/g).join(' ');
}

/** Let the routes' post-response work (lazy auto-linking) run. */
function settle() {
	return new Promise(resolve => setTimeout(resolve, 30));
}

function lastLog(app) {
	return app.app.db.get('SELECT * FROM pushmore_log ORDER BY id DESC LIMIT 1');
}

function consoleRow(app, token) {
	return app.app.db.get('SELECT * FROM pushmore_consoles WHERE token = ?', [token]);
}

/** Register a Wii U device through the services (as IAS would). */
function registerDevice(app, { deviceId = DEVICE_IDS.wup, country = 'US', region = 'USA' } = {}) {
	const { services } = app.app;
	const ctx = { deviceId, platform: 'wup', get: () => undefined, memo: (key, fn) => fn() };

	return services.devices.register(services.devices.fromRequest(ctx), { country, region });
}

/** ECS GetAccountStatus with ServiceLevel SYSTEM (the call NIM makes after the revision GET). */
function ecsSystemCall(app, { ip, deviceId = DEVICE_IDS.wup, country = 'US' } = {}) {
	return app.soap('ecs', 'GetAccountStatus', { DeviceId: deviceId, Region: 'USA', Country: country, Language: 'en', ServiceLevel: 'SYSTEM' }, {
		headers: ip ? { 'X-Forwarded-For': ip } : {}
	});
}

/** Device list 1 + country list 1 with the section 3 tasks, published at 9999. */
function setupSpecLists(app) {
	const service = app.app.services.pushmore;
	const device = service.createList({ kind: 'device', list_id: 1, name: 'Spec device list' });
	const country = service.createList({ kind: 'country', list_id: 1, name: 'Spec country list' });

	for (const task of DEVICE_TASKS) {
		service.createTask(device.id, task);
	}

	for (const task of COUNTRY_TASKS) {
		service.createTask(country.id, task);
	}

	service.publishMany([device.id, country.id], { revision: 9999 });

	return { device, country };
}

// ---- Revision record (spec section 2) ------------------------------------------------------------

test('revision record: the spec example is 24 big-endian bytes', () => {
	const record = pushmore.encodeRevision(1, 9999, 1, 9999);

	assert.equal(record.length, 24);
	assert.equal(hexWords(record), SPEC_RECORD_HEX);
	assert.deepEqual(record, Buffer.from('0000000100000000000000010000270F000000010000270F', 'hex'));

	const decoded = pushmore.decodeRevision(record);
	assert.equal(decoded.marker, 1);
	assert.equal(decoded.reserved, 0);
	assert.equal(decoded.deviceListId, 1);
	assert.equal(decoded.deviceRevision, 9999);
	assert.equal(decoded.countryListId, 1);
	assert.equal(decoded.countryRevision, 9999);
	assert.deepEqual(decoded.words.map(word => word.offset), ['0x00', '0x04', '0x08', '0x0C', '0x10', '0x14']);
});

test('revision record: 0xFFFFFFFF sentinel for a list that is not advertised', () => {
	const record = pushmore.encodeRevision(1, 9999, pushmore.NOT_ADVERTISED, 0);

	assert.equal(hexWords(record), '00000001 00000000 00000001 0000270F FFFFFFFF 00000000');
	assert.equal(pushmore.decodeRevision(record).words[4].notAdvertised, true);
	assert.equal(hexWords(pushmore.encodeRevision({ deviceListId: 0xFFFFFFFF, deviceRevision: 0, countryListId: 7, countryRevision: 4294967295 })), '00000001 00000000 FFFFFFFF 00000000 00000007 FFFFFFFF');

	for (const bad of [-1, 4294967296, 1.5, 'abc', null]) {
		assert.throws(() => pushmore.encodeRevision(bad, 1, 1, 1), /deviceListId/);
		assert.throws(() => pushmore.encodeRevision(1, 1, 1, bad), /countryRevision/);
	}
});

// ---- XML (spec sections 3 and 4) ----------------------------------------------------------------

test('XML: device and country lists match the spec section 3 examples byte for byte', () => {
	assert.equal(pushmore.serializeList({ list_id: 1 }, DEVICE_TASKS, 9999), SPEC_DEVICE_XML);
	assert.equal(pushmore.serializeList({ list_id: 1 }, COUNTRY_TASKS, 9999), SPEC_COUNTRY_XML);

	// Whitespace choice: LF line endings, two-space indentation, no trailing newline, no BOM
	const xml = pushmore.serializeList(1, DEVICE_TASKS, 9999);
	assert.ok(!xml.includes('\r'));
	assert.ok(!xml.endsWith('\n'));
	assert.equal(Buffer.from(xml, 'utf8')[0], 0x3C);
	assert.ok(!xml.includes('<status'));
});

test('XML: an empty list is a complete root with an empty taskList (spec section 6 trial 1)', () => {
	assert.equal(pushmore.serializeList({ list_id: 1 }, [], 10000), SPEC_EMPTY_XML);
	// Disabled tasks are left out; a list with only disabled tasks is empty
	assert.equal(pushmore.serializeList({ list_id: 1 }, [{ ...DEVICE_TASKS[0], enabled: false }], 10000), SPEC_EMPTY_XML);

	const parsed = pushmore.parse(SPEC_EMPTY_XML);
	assert.deepEqual(parsed.lists, [{ list_id: 1, revision: 10000, tasks: [] }]);
	assert.throws(() => pushmore.parse(''), /zero-byte/);
});

test('XML: every optional child (account, addOnContents, CDATA titleTag, dummyInfo) in spec order', () => {
	const task = {
		task_id: '2001',
		title_id: '000500021012BD01',
		is_dummy: true,
		account: { type: 'none', id: '0' },
		add_on_indices: [0, 1],
		title_tag: 'example-tag',
		dummy_info: {}
	};
	const expected = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<autoTitleDelivery formatVersion="1" type="dtl">',
		'  <taskList listId="1" revision="9999">',
		...SPEC_FRAGMENT.map(line => `    ${line}`),
		'  </taskList>',
		'</autoTitleDelivery>'
	].join('\n');

	assert.equal(pushmore.serializeList({ list_id: 1 }, [task], 9999), expected);

	// Non-default values, escaping, CDATA kept verbatim (markup characters need no escaping there)
	const xml = pushmore.serializeList({ list_id: 5 }, [{
		task_id: '18446744073709551615',
		title_id: '0005000E10101A00',
		title_version: -2147483648,
		title_type: 255,
		task_type: 3,
		account: { type: 'device', id: '18446744073709551615' },
		add_on_indices: [65535],
		title_tag: 'tag <b>&"\' ünïcödé',
		dummy_info: {
			execMode: 255,
			initialState: 7,
			idbePath: '/vol/a&b<c>',
			installTitlePath: '/vol/x',
			totalDownloadSize: '9223372036854775807',
			totalInstallSize: '-9223372036854775808',
			downloadDuration: 5,
			installDuration: '6',
			intentionalErrorDuration: -1,
			intentionalResultError: { Result: 4294967295, ErrorCode: -2147483648 }
		}
	}], 4294967295);

	assert.match(xml, /<taskList listId="5" revision="4294967295">/);
	assert.match(xml, /<task taskId="18446744073709551615" titleId="1407435282586112" titleVersion="-2147483648" titleType="255" taskType="3" isDummy="false">/);
	assert.match(xml, /<account type="device" id="18446744073709551615"\/>/);
	assert.match(xml, /<index value="65535"\/>/);
	assert.ok(xml.includes('<titleTag><![CDATA[tag <b>&"\' ünïcödé]]></titleTag>'));
	assert.ok(xml.includes('<idbePath>/vol/a&amp;b&lt;c&gt;</idbePath>'));
	assert.ok(xml.includes('<totalInstallSize>-9223372036854775808</totalInstallSize>'));
	assert.ok(xml.includes('<Result>4294967295</Result>'));
	assert.ok(xml.includes('<ErrorCode>-2147483648</ErrorCode>'));

	// Round trip: parse(serialize(x)) serializes to the same bytes
	const parsed = pushmore.parse(xml);
	assert.equal(parsed.lists[0].tasks[0].title_tag, 'tag <b>&"\' ünïcödé');
	assert.equal(parsed.lists[0].tasks[0].dummy_info.idbePath, '/vol/a&b<c>');
	assert.equal(pushmore.serializeList({ list_id: parsed.lists[0].list_id }, parsed.lists[0].tasks, parsed.lists[0].revision), xml);

	for (const fixture of [SPEC_DEVICE_XML, SPEC_COUNTRY_XML, SPEC_EMPTY_XML, expected]) {
		const document = pushmore.parse(fixture);
		assert.equal(document.formatVersion, '1');
		assert.equal(document.type, 'dtl');
		assert.equal(pushmore.serializeList({ list_id: document.lists[0].list_id }, document.lists[0].tasks, document.lists[0].revision), fixture);
	}
});

test('XML: parse reads status elements (tsl status documents) and rejects unsafe or malformed input', () => {
	const tsl = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<autoTitleDelivery formatVersion="1" type="tsl">',
		'  <taskList listId="1" revision="10001">',
		'    <task taskId="1001" titleId="1407383743151361" titleVersion="0" titleType="0" taskType="0">',
		'      <status condition="failed" result="123" errorCode="-5"/>',
		'    </task>',
		'  </taskList>',
		'  <taskList listId="1" revision="10001"></taskList>',
		'</autoTitleDelivery>'
	].join('\n');
	const parsed = pushmore.parse(tsl);

	assert.equal(parsed.type, 'tsl');
	assert.equal(parsed.lists.length, 2);
	assert.equal(parsed.lists[0].tasks[0].is_dummy, false);
	assert.deepEqual(parsed.lists[0].tasks[0].status, { condition: 'failed', result: '123', errorCode: '-5' });

	assert.throws(() => pushmore.parse('<!DOCTYPE x [<!ENTITY a "b">]><autoTitleDelivery formatVersion="1" type="dtl"/>'), /DOCTYPE/);
	assert.throws(() => pushmore.parse('<autoTitleDelivery formatVersion="1" type="dtl"><taskList></autoTitleDelivery>'), /well-formed/);
	assert.throws(() => pushmore.parse('<other/>'), /autoTitleDelivery/);
	assert.throws(() => pushmore.parse('<autoTitleDelivery formatVersion="1" type="dtl"><taskList listId="1"/></autoTitleDelivery>'), /revision/);
	assert.throws(() => pushmore.parse('<autoTitleDelivery formatVersion="1" type="dtl"><taskList listId="1" revision="1"><task taskId="1" titleId="1" titleVersion="0" titleType="300" taskType="0"/></taskList></autoTitleDelivery>'), /titleType|title_type/);
});

test('title IDs: hex <-> unsigned 64-bit decimal with full precision (above 2^53)', () => {
	const cases = [
		['000500021012BD01', '1407383743151361'],
		['0005000010139500', '1407375153272064'],
		['000500001012DC00', '1407375153224704'],
		['000500001012D800', '1407375153223680'],
		['0020000000000001', '9007199254740993'], // 2^53 + 1: not representable as a double
		['7FFFFFFFFFFFFFFF', '9223372036854775807'],
		['8000000000000000', '9223372036854775808'],
		['FFFFFFFFFFFFFFFF', '18446744073709551615'],
		['0000000000000000', '0']
	];

	for (const [hex, decimal] of cases) {
		assert.equal(pushmore.titleIdToDecimal(hex), decimal);
		assert.equal(pushmore.titleIdToDecimal(hex.toLowerCase()), decimal);
		assert.equal(pushmore.decimalToTitleId(decimal), hex);
		assert.match(pushmore.serializeList(1, [{ task_id: '1', title_id: hex }], 1), new RegExp(`titleId="${decimal}"`));
	}

	assert.throws(() => pushmore.titleIdToDecimal('12345'), /16 hexadecimal/);
	assert.throws(() => pushmore.decimalToTitleId('18446744073709551616'), /between/);
});

test('validation: every numeric domain of spec section 4 is enforced', () => {
	const base = { task_id: '1', title_id: '0005000010101A00' };
	const bad = (changes, pattern) => assert.throws(() => pushmore.validateTask({ ...base, ...changes }), error => {
		assert.equal(error.status, 400);
		assert.match(error.message, pattern);
		return true;
	});
	const good = changes => pushmore.validateTask({ ...base, ...changes });

	// taskId / account id: unsigned 64-bit
	bad({ task_id: '-1' }, /task_id/);
	bad({ task_id: '18446744073709551616' }, /task_id/);
	bad({ task_id: '1.5' }, /task_id/);
	bad({ task_id: 2 ** 60 }, /decimal string/);
	assert.equal(good({ task_id: '18446744073709551615' }).task_id, '18446744073709551615');
	assert.equal(good({ task_id: '007' }).task_id, '7');
	bad({ account: { type: 'none', id: '18446744073709551616' } }, /account id/);
	bad({ account: { type: 'none', id: '-1' } }, /account id/);
	bad({ account: { type: 'console', id: '0' } }, /account type/);
	assert.deepEqual(good({ account: { type: 'network' } }).account, { type: 'network', id: '0' });
	assert.deepEqual(good({ account_type: 'device', account_id: '42' }).account, { type: 'device', id: '42' });

	// titleId: 16 hex digits
	bad({ title_id: '0005000010101A0' }, /title_id/);
	bad({ title_id: 'XYZ5000010101A00' }, /title_id/);
	bad({ title_id: '' }, /title_id/);
	assert.equal(good({ title_id: '0x0005000010101a00' }).title_id, '0005000010101A00');
	assert.equal(good({ title_id: undefined, title_id_dec: '1407375153224704' }).title_id, '000500001012DC00');

	// titleVersion: signed 32-bit
	bad({ title_version: 2147483648 }, /title_version/);
	bad({ title_version: -2147483649 }, /title_version/);
	bad({ title_version: 'v1' }, /title_version/);
	assert.equal(good({ title_version: -2147483648 }).title_version, -2147483648);
	assert.equal(good({ title_version: '2147483647' }).title_version, 2147483647);

	// titleType / taskType: one byte
	for (const key of ['title_type', 'task_type']) {
		bad({ [key]: 256 }, new RegExp(key));
		bad({ [key]: -1 }, new RegExp(key));
		assert.equal(good({ [key]: 255 })[key], 255);
	}

	bad({ is_dummy: 'maybe' }, /is_dummy/);

	// addOnContents: up to 64 unsigned 16-bit values
	bad({ add_on_indices: [65536] }, /add_on_indices\[0\]/);
	bad({ add_on_indices: [0, -1] }, /add_on_indices\[1\]/);
	bad({ add_on_indices: Array.from({ length: 65 }, (_, i) => i) }, /at most 64/);
	bad({ add_on_indices: 'a, b' }, /add_on_indices/);
	assert.deepEqual(good({ add_on_indices: Array.from({ length: 64 }, (_, i) => i * 1000) }).add_on_indices.length, 64);
	assert.deepEqual(good({ add_on_indices: '0, 1 65535' }).add_on_indices, [0, 1, 65535]);
	assert.equal(good({ add_on_indices: [] }).add_on_indices, null);

	// titleTag: CDATA, below 1024 bytes UTF-8, no "]]>"
	bad({ title_tag: 'a]]>b' }, /\]\]>/);
	bad({ title_tag: 'x'.repeat(1024) }, /1024/);
	bad({ title_tag: 'é'.repeat(512) }, /1024/); // 1024 bytes in UTF-8
	bad({ title_tag: 'bad\u0001char' }, /character/);
	assert.equal(good({ title_tag: 'x'.repeat(1023) }).title_tag.length, 1023);

	// dummyInfo children
	const dummy = (changes, pattern) => bad({ dummy_info: { ...changes } }, pattern);
	dummy({ execMode: 256 }, /execMode/);
	dummy({ initialState: -1 }, /initialState/);
	dummy({ idbePath: 'p'.repeat(256) }, /idbePath.*256/);
	dummy({ installTitlePath: 'p'.repeat(256) }, /installTitlePath.*256/);
	dummy({ totalDownloadSize: '9223372036854775808' }, /totalDownloadSize/);
	dummy({ totalInstallSize: '-9223372036854775809' }, /totalInstallSize/);
	dummy({ downloadDuration: 'soon' }, /downloadDuration/);
	dummy({ installDuration: 1.25 }, /installDuration/);
	dummy({ intentionalErrorDuration: '9223372036854775808' }, /intentionalErrorDuration/);
	dummy({ intentionalResultError: { Result: 4294967296 } }, /Result/);
	dummy({ intentionalResultError: { Result: -1 } }, /Result/);
	dummy({ intentionalResultError: { ErrorCode: 2147483648 } }, /ErrorCode/);
	assert.deepEqual(good({ dummy_info: {} }).dummy_info, pushmore.DUMMY_DEFAULTS);
	assert.equal(good({ dummy_info: { idbePath: 'p'.repeat(255) } }).dummy_info.idbePath.length, 255);

	// List ID / revision: unsigned 32-bit (and 0xFFFFFFFF is reserved for list IDs)
	assert.throws(() => pushmore.serializeList({ list_id: 4294967296 }, [], 1), /listId/);
	assert.throws(() => pushmore.serializeList({ list_id: 1 }, [], -1), /revision/);
	assert.throws(() => pushmore.serializeList({ list_id: 1 }, [], '1e3'), /revision/);
	assert.throws(() => pushmore.parseListId(4294967295), /reserved/);
	assert.equal(pushmore.parseListId('4294967294'), 4294967294);

	// At most 64 tasks per list, unique task IDs
	const many = Array.from({ length: 65 }, (_, i) => ({ task_id: String(i + 1), title_id: '0005000010101A00' }));
	assert.throws(() => pushmore.serializeList(1, many, 1), /at most 64/);
	assert.ok(pushmore.serializeList(1, many.slice(0, 64), 1).includes('taskId="64"'));
	assert.throws(() => pushmore.serializeList(1, [base, base], 1), /twice/);
});

// ---- Console routes ------------------------------------------------------------------------------

test('routes: the spec flow serves the exact revision record and both XML bodies', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const { device, country } = setupSpecLists(app);

	service.createConsole({ token: TOKEN, label: 'Test Wii U', device_list_ref: device.id, country: 'US' });
	service.assignCountries({ countries: ['US'], list_ref: country.id });

	const record = await get(app, `/pushmore/r/${TOKEN}`);
	assert.equal(record.status, 200);
	assert.equal(record.headers.get('content-type'), 'application/octet-stream');
	assert.equal(record.headers.get('content-length'), '24');
	assert.equal(hexWords(record.body), SPEC_RECORD_HEX);

	const deviceXml = await get(app, `/pushmo/d/${TOKEN}/9999`, { Host: 'pushmo.wup.shop.nintendo.net' });
	assert.equal(deviceXml.status, 200);
	assert.equal(deviceXml.headers.get('content-type'), 'application/xml; charset=utf-8');
	assert.equal(deviceXml.headers.get('content-length'), String(Buffer.byteLength(SPEC_DEVICE_XML)));
	assert.equal(deviceXml.body.toString('utf8'), SPEC_DEVICE_XML);

	const countryXml = await get(app, '/pushmo/c/1/9999', { Host: 'pushmo.wup.shop.nintendo.net' });
	assert.equal(countryXml.status, 200);
	assert.equal(countryXml.headers.get('content-type'), 'application/xml; charset=utf-8');
	assert.equal(countryXml.body.toString('utf8'), SPEC_COUNTRY_XML);

	// Any hostname works; identical polls get identical bytes
	const again = await get(app, `/pushmore/r/${TOKEN}`, { Host: 'example.test' });
	assert.deepEqual(again.body, record.body);

	const entry = consoleRow(app, TOKEN);
	assert.equal(entry.poll_count, 2);
	assert.equal(entry.last_device_list_id, 1);
	assert.equal(entry.last_device_revision, 9999);
	assert.equal(entry.last_country_revision, 9999);
	assert.equal(entry.last_device_get_status, 200);

	// Every request is logged
	const log = app.app.db.all('SELECT route, token, list_id, revision, http_status, bytes FROM pushmore_log ORDER BY id');
	assert.deepEqual(log.map(row => [row.route, row.http_status, row.bytes]), [
		['revision', 200, 24],
		['device', 200, Buffer.byteLength(SPEC_DEVICE_XML)],
		['country', 200, Buffer.byteLength(SPEC_COUNTRY_XML)],
		['revision', 200, 24]
	]);
	assert.equal(log[0].token, TOKEN);
	assert.equal(log[1].revision, 9999);
	assert.equal(log[2].list_id, 1);
});

test('routes: unknown tokens are recorded and get the 0xFFFFFFFF sentinel for both lists', async t => {
	const app = await startApp(t);

	const record = await get(app, `/pushmore/r/${TOKEN}`);
	assert.equal(record.status, 200);
	assert.equal(hexWords(record.body), '00000001 00000000 FFFFFFFF 00000000 FFFFFFFF 00000000');

	const entry = consoleRow(app, TOKEN);
	assert.ok(entry);
	assert.equal(entry.created_by, 'console');
	assert.equal(entry.poll_count, 1);
	assert.match(lastLog(app).note, /new console token recorded/);

	// Tokens of other shapes are accepted (opaque) and logged as unusual
	const odd = await get(app, '/pushmore/r/ABC-123_x.y~z');
	assert.equal(odd.status, 200);
	assert.match(lastLog(app).note, /not 32 lowercase hex/);
	assert.ok(consoleRow(app, 'ABC-123_x.y~z'));

	// Recording can be turned off; the console still gets an answer
	app.app.settings.set('pushmore.recordUnknownConsoles', false);
	const unrecorded = await get(app, `/pushmore/r/${TOKEN_2}`);
	assert.equal(unrecorded.status, 200);
	assert.equal(consoleRow(app, TOKEN_2), undefined);
	assert.match(lastLog(app).note, /not recorded/);
});

test('routes: default lists serve consoles without their own assignment', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const { device, country } = setupSpecLists(app);

	service.setDefaults({ device_list_ref: device.id, country_list_ref: country.id });
	app.app.settings.set('pushmore.recordUnknownConsoles', false);

	const record = await get(app, `/pushmore/r/${TOKEN}`);
	assert.equal(hexWords(record.body), SPEC_RECORD_HEX);

	// Even an unrecorded token can fetch the default device list at the advertised revision
	const xml = await get(app, `/pushmo/d/${TOKEN}/9999`);
	assert.equal(xml.status, 200);
	assert.equal(xml.body.toString('utf8'), SPEC_DEVICE_XML);
});

test('routes: 404 with a logged lookup failure for unknown revisions, lists, bad numbers and unsafe tokens', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const { device } = setupSpecLists(app);

	service.createConsole({ token: TOKEN, device_list_ref: device.id });

	const cases = [
		[`/pushmo/d/${TOKEN}/9998`, 'device', /lookup failed: no published device list revision 9998/],
		[`/pushmo/d/${TOKEN_2}/9999`, 'device', /lookup failed: unknown token/],
		['/pushmo/c/1/10000', 'country', /lookup failed: country list 1 has no published revision 10000/],
		['/pushmo/c/2/9999', 'country', /lookup failed: no country list 2/],
		[`/pushmo/d/${TOKEN}/abc`, 'device', /not an unsigned 32-bit/],
		[`/pushmo/d/${TOKEN}/4294967296`, 'device', /not an unsigned 32-bit/],
		[`/pushmo/d/${TOKEN}/-1`, 'device', /not an unsigned 32-bit/],
		[`/pushmo/d/${TOKEN}/1e3`, 'device', /not an unsigned 32-bit/],
		['/pushmo/c/0x1/9999', 'country', /unsigned 32-bit/],
		['/pushmo/c/1/99999999999', 'country', /unsigned 32-bit/],
		['/pushmore/r/bad%20token', 'revision', /rejected token/],
		['/pushmore/r/bad%2Ftoken', 'revision', /rejected token/],
		[`/pushmore/r/${'a'.repeat(129)}`, 'revision', /rejected token/],
		['/pushmore/r/..', 'other', /unknown Pushmore path/],
		['/pushmore/x/abc', 'other', /unknown Pushmore path/],
		[`/pushmo/d/${TOKEN}`, 'other', /unknown Pushmore path/]
	];

	for (const [path, route, note] of cases) {
		const response = await get(app, path);
		assert.equal(response.status, 404, path);

		const row = lastLog(app);
		assert.equal(row.http_status, 404, path);
		assert.equal(row.route, route, path);
		assert.match(row.note, note, path);
	}

	assert.equal(consoleRow(app, TOKEN).last_device_get_status, 404);

	// Other methods are refused (and logged)
	const post = await app.fetch(`/pushmore/r/${TOKEN}`, { method: 'POST' });
	assert.equal(post.status, 405);
	assert.equal(lastLog(app).http_status, 405);

	// A disabled list is neither advertised nor served
	service.updateList(device.id, { enabled: false });
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/9999`)).status, 404);
	assert.equal(hexWords((await get(app, `/pushmore/r/${TOKEN}`)).body), '00000001 00000000 FFFFFFFF 00000000 FFFFFFFF 00000000');
});

test('routes: pushmore.enabled off answers 404 on all three routes', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const { device } = setupSpecLists(app);

	service.createConsole({ token: TOKEN, device_list_ref: device.id });
	app.app.settings.set('pushmore.enabled', false);

	for (const path of [`/pushmore/r/${TOKEN}`, `/pushmo/d/${TOKEN}/9999`, '/pushmo/c/1/9999']) {
		const response = await get(app, path);
		assert.equal(response.status, 404, path);
		assert.match(lastLog(app).note, /disabled/);
	}

	assert.equal(consoleRow(app, TOKEN).poll_count, 0);

	app.app.settings.set('pushmore.enabled', true);
	assert.equal((await get(app, `/pushmore/r/${TOKEN}`)).status, 200);
});

// ---- Publishing and revisions ----------------------------------------------------------------------

test('publish: revisions are immutable, only increase and stay served for in-flight polls', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const { device, country } = setupSpecLists(app);

	service.createConsole({ token: TOKEN, device_list_ref: device.id });

	// Draft edits do not change what is served or advertised
	const tasks = service.listTasks(device.id);
	service.updateTask(device.id, tasks[0].id, { title_version: 32 });
	service.createTask(device.id, { title_id: '0005000010101A00' });

	assert.equal(service.getList(device.id).draft_state, 'changed');
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/9999`)).body.toString('utf8'), SPEC_DEVICE_XML);
	assert.equal(hexWords((await get(app, `/pushmore/r/${TOKEN}`)).body), '00000001 00000000 00000001 0000270F FFFFFFFF 00000000');

	// Explicit revisions must be higher than the current one
	assert.throws(() => service.publish(device.id, { revision: 9999 }), error => error.status === 409);
	assert.throws(() => service.publish(device.id, { revision: 5 }), error => error.status === 409);
	assert.throws(() => service.publish(device.id, { revision: 4294967296 }), error => error.status === 400);

	// Default: current + 1; automatic task IDs are new and unique
	const published = service.publish(device.id, { note: 'version bump' });
	assert.equal(published.revision, 10000);
	assert.equal(published.task_count, 3);

	const newXml = (await get(app, `/pushmo/d/${TOKEN}/10000`)).body.toString('utf8');
	assert.match(newXml, /<taskList listId="1" revision="10000">/);
	assert.match(newXml, /taskId="1001" titleId="1407383743151361" titleVersion="32"/);
	assert.match(newXml, /taskId="1005" titleId="1407375153043968"/);
	assert.equal(service.getList(device.id).draft_state, 'in-sync');

	// The previous revision is still served byte for byte
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/9999`)).body.toString('utf8'), SPEC_DEVICE_XML);
	assert.equal(hexWords((await get(app, `/pushmore/r/${TOKEN}`)).body), '00000001 00000000 00000001 00002710 FFFFFFFF 00000000');

	// Publishing at an explicit higher revision
	assert.equal(service.publish(device.id, { revision: 20000 }).revision, 20000);
	assert.deepEqual(service.listRevisions(device.id).map(row => row.revision), [20000, 10000, 9999]);

	// The country list was not touched
	assert.equal(service.getList(country.id).current_revision, 9999);

	// The advertised revision cannot be deleted
	assert.throws(() => service.deleteRevision(device.id, 20000), error => error.status === 409);
});

test('publish: at most 64 tasks; publishing a pair is all-or-nothing', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const { device, country } = setupSpecLists(app);

	const titles = Array.from({ length: 63 }, (_, i) => `00050000101${(0x10000 + i).toString(16).toUpperCase().slice(1)}0`);
	const bulk = service.bulkAddTitles(country.id, { titles });
	assert.equal(bulk.added.length, 63);
	assert.match(bulk.warnings.join('\n'), /65 enabled tasks/);

	assert.throws(() => service.publishMany([device.id, country.id], { revision: 10000 }), /at most 64/);
	assert.equal(service.getList(device.id).current_revision, 9999);
	assert.equal(service.listRevisions(device.id).length, 1);

	// Disabling a task brings it back under the limit
	const last = service.listTasks(country.id).pop();
	service.updateTask(country.id, last.id, { enabled: false });
	const results = service.publishMany([device.id, country.id], { revision: 10000 });
	assert.deepEqual(results.map(row => [row.kind, row.revision, row.task_count]), [['device', 10000, 2], ['country', 10000, 64]]);
});

test('publish: retention keeps the newest revisions and the advertised one', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const { device } = setupSpecLists(app);

	service.createConsole({ token: TOKEN, device_list_ref: device.id });

	for (let i = 0; i < 3; i++) {
		service.publish(device.id);
	}

	assert.deepEqual(service.listRevisions(device.id).map(row => row.revision), [10002, 10001, 10000, 9999]);

	app.app.settings.set('pushmore.revisionRetention', 2);
	service.publish(device.id);
	assert.deepEqual(service.listRevisions(device.id).map(row => row.revision), [10003, 10002]);

	const old = await get(app, `/pushmo/d/${TOKEN}/9999`);
	assert.equal(old.status, 404);
	assert.match(lastLog(app).note, /lookup failed/);
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/10002`)).status, 200);
});

test('task IDs: automatic, never reused, warned when duplicated across lists', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const a = service.createList({ kind: 'device', name: 'A' });
	const b = service.createList({ kind: 'country', name: 'B' });

	assert.equal(a.list_id, 1);
	assert.equal(b.list_id, 1);
	assert.equal(service.nextListId('device'), 2);

	const first = service.createTask(a.id, { title_id: '0005000010101A00' });
	assert.equal(first.task.task_id, '1');
	assert.equal(first.task.title_id_dec, '1407375153043968');

	service.deleteTask(a.id, first.task.id);
	assert.equal(service.createTask(a.id, { title_id: '0005000010101A00' }).task.task_id, '2');

	const manual = service.createTask(a.id, { task_id: '5000', title_id: '0005000010101B00' });
	assert.deepEqual(manual.warnings, []);
	assert.throws(() => service.createTask(a.id, { task_id: '5000', title_id: '0005000010101C00' }), error => error.status === 409);

	const duplicate = service.createTask(b.id, { task_id: '5000', title_id: '0005000010101C00' });
	assert.match(duplicate.warnings.join('\n'), /also used in device list 1/);
	assert.equal(service.createTask(b.id, { title_id: '0005000010101D00' }).task.task_id, '5001');

	// Lists: unique list ID per kind, the sentinel is reserved
	assert.throws(() => service.createList({ kind: 'device', list_id: 1, name: 'C' }), error => error.status === 409);
	assert.throws(() => service.createList({ kind: 'device', list_id: 4294967295, name: 'C' }), /reserved/);
	assert.throws(() => service.createList({ kind: 'other', name: 'C' }), /kind/);
});

// ---- Resolution --------------------------------------------------------------------------------

test('resolution: country list order is override, country (console, device, ECS), default, none', async t => {
	const app = await startApp(t, { config: { http: { trustProxy: true } } });
	const service = app.app.services.pushmore;
	const make = (listId, name) => {
		const list = service.createList({ kind: 'country', list_id: listId, name });
		service.publish(list.id, { revision: listId * 100 });

		return list;
	};
	const us = make(10, 'US list');
	const ca = make(11, 'CA list');
	const fallback = make(12, 'Default');
	const override = make(13, 'Override');
	const jp = make(14, 'JP list');

	service.assignCountries({ countries: ['us'], list_ref: us.id });
	service.assignCountries({ countries: ['CA'], list_ref: ca.id });
	service.assignCountries({ countries: ['JP'], list_ref: jp.id });

	app.app.settings.set('pushmore.autoLinkDevices', false);
	const entry = service.createConsole({ token: TOKEN });
	const resolve = () => service.resolveConsole(TOKEN).countryList;

	// Nothing known: not advertised
	let result = resolve();
	assert.equal(result.advertised, false);
	assert.equal(result.list_id, 0xFFFFFFFF);
	assert.equal(result.revision, 0);

	// Default country list
	service.setDefaults({ country_list_ref: fallback.id });
	result = resolve();
	assert.deepEqual([result.list_id, result.revision, result.source], [12, 1200, 'default']);

	// Country of the most recent ECS request from the console's IP (unlinked console)
	await get(app, `/pushmore/r/${TOKEN}`, { 'X-Forwarded-For': '198.51.100.7' });
	await ecsSystemCall(app, { ip: '198.51.100.7', country: 'JP' });
	result = resolve();
	assert.deepEqual([result.list_id, result.source, result.country, result.country_source], [14, 'country', 'JP', 'ecs']);

	// Linked device's country wins over the ECS country
	const device = registerDevice(app, { deviceId: String((5n << 32n) | 0x7777n), country: 'CA', region: 'USA' });
	service.updateConsole(entry.id, { device_ref: device.id });
	result = resolve();
	assert.deepEqual([result.list_id, result.country, result.country_source], [11, 'CA', 'device']);

	// Console country wins over the device's
	service.updateConsole(entry.id, { country: 'us' });
	result = resolve();
	assert.deepEqual([result.list_id, result.country, result.country_source], [10, 'US', 'console']);

	// A country-list override wins over everything
	service.updateConsole(entry.id, { country_list_ref: override.id });
	result = resolve();
	assert.deepEqual([result.list_id, result.revision, result.source], [13, 1300, 'console']);

	// A disabled override falls back (and says why)
	service.updateList(override.id, { enabled: false });
	result = resolve();
	assert.equal(result.list_id, 10);
	assert.match(result.skipped.join(), /disabled/);

	// A country without a list falls back to the default
	service.updateConsole(entry.id, { country: 'DE', country_list_ref: null });
	assert.equal(resolve().list_id, 12);

	// Unpublished lists are never advertised
	const draft = service.createList({ kind: 'country', list_id: 20, name: 'Draft only' });
	service.assignCountries({ countries: ['DE'], list_ref: draft.id });
	result = resolve();
	assert.equal(result.list_id, 12);
	assert.match(result.skipped.join(), /not been published/);

	// Whole regions can be assigned at once
	const assigned = service.assignCountries({ region: 'JPN', list_ref: jp.id });
	assert.ok(assigned.countries.includes('JP'));
	assert.throws(() => service.assignCountries({ region: 'XXX', list_ref: jp.id }), /Unknown region/);
	assert.throws(() => service.assignCountries({ countries: ['USA'], list_ref: jp.id }), /two-letter/);
});

test('resolution: device list order is console assignment, default, none; disabled consoles get nothing', async t => {
	const app = await startApp(t);
	const service = app.app.services.pushmore;
	const own = service.createList({ kind: 'device', list_id: 3, name: 'Own' });
	const fallback = service.createList({ kind: 'device', list_id: 4, name: 'Default' });

	service.publish(own.id, { revision: 7 });
	service.publish(fallback.id, { revision: 8 });

	const entry = service.createConsole({ token: TOKEN });
	assert.equal(service.resolveConsole(TOKEN).deviceList.list_id, 0xFFFFFFFF);

	service.setDefaults({ device_list_ref: fallback.id });
	assert.deepEqual([service.resolveConsole(TOKEN).deviceList.list_id, service.resolveConsole(TOKEN).deviceList.revision], [4, 8]);

	service.updateConsole(entry.id, { device_list_ref: own.id });
	assert.deepEqual([service.resolveConsole(TOKEN).deviceList.list_id, service.resolveConsole(TOKEN).deviceList.source], [3, 'console']);
	assert.equal(hexWords(service.resolveConsole(TOKEN).record), '00000001 00000000 00000003 00000007 FFFFFFFF 00000000');

	// The device GET serves the revision the last poll advertised even after a reassignment
	await get(app, `/pushmore/r/${TOKEN}`);
	service.updateConsole(entry.id, { device_list_ref: fallback.id });
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/7`)).status, 200);

	service.updateConsole(entry.id, { enabled: false });
	assert.equal(hexWords((await get(app, `/pushmore/r/${TOKEN}`)).body), '00000001 00000000 FFFFFFFF 00000000 FFFFFFFF 00000000');
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/8`)).status, 404);

	// Deleting a default list clears the default
	service.deleteList(fallback.id);
	assert.equal(service.getDefaults().device.list_id, null);
});

// ---- Auto-linking ---------------------------------------------------------------------------------

test('auto-link: the ECS SYSTEM call from the same IP links the token to its device (lazily)', async t => {
	const app = await startApp(t, { config: { http: { trustProxy: true } } });
	const service = app.app.services.pushmore;
	const device = registerDevice(app, { country: 'CA' });

	// Flow: revision GET -> ECS GetAccountStatus (SYSTEM) -> device list GET
	await get(app, `/pushmore/r/${TOKEN}`, { 'X-Forwarded-For': '203.0.113.5' });
	await settle();
	assert.equal(consoleRow(app, TOKEN).device_ref, null);

	const ecs = await ecsSystemCall(app, { ip: '203.0.113.5', country: 'CA' });
	assert.equal(ecs.status, 200);
	assert.equal(app.app.db.get('SELECT ip FROM soap_log WHERE service = \'ecs\' ORDER BY id DESC LIMIT 1').ip, '203.0.113.5');

	// The list GET (404 here: no list yet) triggers the link after responding
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/1`, { 'X-Forwarded-For': '203.0.113.5' })).status, 404);
	await settle();

	const linked = consoleRow(app, TOKEN);
	assert.equal(linked.device_ref, device.id);
	assert.equal(linked.link_mode, 'auto');
	assert.match(linked.link_note, /GetAccountStatus SYSTEM/);

	// The linked device's country now selects the country list
	const ca = service.createList({ kind: 'country', list_id: 2, name: 'Canada' });
	service.publish(ca.id, { revision: 5 });
	service.assignCountries({ countries: ['CA'], list_ref: ca.id });
	assert.equal(hexWords((await get(app, `/pushmore/r/${TOKEN}`, { 'X-Forwarded-For': '203.0.113.5' })).body), '00000001 00000000 FFFFFFFF 00000000 00000002 00000005');

	// A console from another IP is not linked; nor is one whose ECS call is outside the window
	await get(app, `/pushmore/r/${TOKEN_2}`, { 'X-Forwarded-For': '203.0.113.99' });
	await settle();
	assert.equal(consoleRow(app, TOKEN_2).device_ref, null);

	const token3 = '11111111111111111111111111111111';
	await ecsSystemCall(app, { ip: '203.0.113.50' });
	app.app.db.run('UPDATE soap_log SET created_at = created_at - 600000 WHERE ip = ?', ['203.0.113.50']);
	await get(app, `/pushmore/r/${token3}`, { 'X-Forwarded-For': '203.0.113.50' });
	await settle();
	assert.equal(consoleRow(app, token3).device_ref, null);

	// A wider window (setting) finds it when the admin opens the console list
	app.app.settings.set('pushmore.autoLinkWindowSeconds', 900);
	const admin = await app.admin();
	const list = await admin.get('pushmore/consoles');
	assert.equal(list.status, 200);
	assert.equal(list.data.items.find(item => item.token === token3).device.device_id, DEVICE_IDS.wup);

	// An admin can override the link; auto-linking then leaves it alone
	const override = await admin.patch(`pushmore/consoles/${linked.id}`, { device_ref: null });
	assert.equal(override.status, 200);
	assert.equal(override.data.device, null);
	assert.equal(override.data.link_mode, 'manual');
	await get(app, `/pushmo/d/${TOKEN}/1`, { 'X-Forwarded-For': '203.0.113.5' });
	await settle();
	assert.equal(consoleRow(app, TOKEN).device_ref, null);

	// ...until automatic linking is turned back on
	const auto = await admin.patch(`pushmore/consoles/${linked.id}`, { link_mode: 'auto' });
	assert.equal(auto.data.device.id, device.id);
});

test('auto-link: ambiguous IPs are not linked; the setting turns linking off', async t => {
	const app = await startApp(t, { config: { http: { trustProxy: true } } });
	const otherId = String((5n << 32n) | 0x2222n);

	registerDevice(app);
	registerDevice(app, { deviceId: otherId });

	await get(app, `/pushmore/r/${TOKEN}`, { 'X-Forwarded-For': '192.0.2.1' });
	await ecsSystemCall(app, { ip: '192.0.2.1' });
	await ecsSystemCall(app, { ip: '192.0.2.1', deviceId: otherId });
	await get(app, `/pushmo/d/${TOKEN}/1`, { 'X-Forwarded-For': '192.0.2.1' });
	await settle();

	const entry = consoleRow(app, TOKEN);
	assert.equal(entry.device_ref, null);
	assert.match(entry.link_note, /ambiguous: 2 devices/);
	assert.equal(app.app.services.pushmore.consoleLinkCandidates(entry.id).length, 2);

	app.app.settings.set('pushmore.autoLinkDevices', false);
	await get(app, `/pushmore/r/${TOKEN_2}`, { 'X-Forwarded-For': '192.0.2.77' });
	await ecsSystemCall(app, { ip: '192.0.2.77' });
	await get(app, `/pushmo/d/${TOKEN_2}/1`, { 'X-Forwarded-For': '192.0.2.77' });
	await settle();
	assert.equal(consoleRow(app, TOKEN_2).device_ref, null);
});

// ---- Admin API ------------------------------------------------------------------------------------

test('admin API: login and CSRF are required', async t => {
	const app = await startApp(t);
	const prefix = app.config.webui.path;

	const anonymous = await app.fetch(`${prefix}/api/pushmore/lists`);
	assert.equal(anonymous.status, 401);

	const admin = await app.admin();
	const noCsrf = await app.fetch(`${prefix}/api/pushmore/lists`, {
		method: 'POST',
		headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' },
		body: JSON.stringify({ kind: 'device', name: 'x' })
	});
	assert.equal(noCsrf.status, 403);

	const badCsrf = await app.fetch(`${prefix}/api/pushmore/lists`, {
		method: 'POST',
		headers: { Cookie: admin.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': 'nope' },
		body: JSON.stringify({ kind: 'device', name: 'x' })
	});
	assert.equal(badCsrf.status, 403);
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM pushmore_lists').count, 0);

	const ok = await admin.post('pushmore/lists', { kind: 'device', name: 'x' });
	assert.equal(ok.status, 201);
});

test('admin API: lists, tasks, publish, revisions, preview, import/export', async t => {
	const app = await startApp(t);
	const admin = await app.admin();

	// Suggested list ID, then creation
	assert.equal((await admin.get('pushmore/lists/next-id', { query: { kind: 'device' } })).data.list_id, 1);
	const created = await admin.post('pushmore/lists', { kind: 'device', name: 'Living room', list_id: 1 });
	assert.equal(created.status, 201);
	const id = created.data.id;
	assert.equal(created.data.current_revision, null);
	assert.equal(created.data.next_revision, 1);

	// Validation
	assert.equal((await admin.post('pushmore/lists', { kind: 'device', name: 'Dup', list_id: 1 })).status, 409);
	assert.equal((await admin.post('pushmore/lists', { kind: 'device', name: 'Bad', list_id: 4294967295 })).status, 400);
	assert.equal((await admin.post('pushmore/lists', { kind: 'nope', name: 'Bad' })).status, 400);
	assert.equal((await admin.post(`pushmore/lists/${id}/tasks`, { title_id: '000500021012BD01', title_type: 300 })).status, 400);
	assert.equal((await admin.post(`pushmore/lists/${id}/tasks`, { title_id: 'nothex' })).status, 400);
	assert.equal((await admin.post(`pushmore/lists/${id}/tasks`, { title_id: '000500021012BD01', title_tag: 'a]]>' })).status, 400);
	assert.equal((await admin.get('pushmore/lists/999')).status, 404);

	// Tasks: explicit task IDs from the spec, then reorder
	const t1 = await admin.post(`pushmore/lists/${id}/tasks`, { task_id: '1002', title_id: '0005000010139500' });
	const t2 = await admin.post(`pushmore/lists/${id}/tasks`, { task_id: '1001', title_id: '000500021012BD01' });
	assert.equal(t1.status, 201);
	assert.equal(t2.data.task.title_id_dec, '1407383743151361');

	const reordered = await admin.post(`pushmore/lists/${id}/tasks/reorder`, { order: [t2.data.task.id, t1.data.task.id] });
	assert.deepEqual(reordered.data.items.map(task => task.task_id), ['1001', '1002']);
	assert.equal((await admin.post(`pushmore/lists/${id}/tasks/reorder`, { order: [t2.data.task.id] })).status, 400);

	// Preview at the next revision, publish at 9999
	const preview = await admin.get(`pushmore/lists/${id}/preview`, { query: { revision: 9999 }, raw: true });
	assert.equal(preview.status, 200);
	assert.equal(preview.body.toString('utf8'), SPEC_DEVICE_XML);
	const previewJson = await admin.get(`pushmore/lists/${id}/preview`, { query: { format: 'json' } });
	assert.equal(previewJson.data.revision, 1);
	assert.equal(previewJson.data.diff.state, 'unpublished');

	const published = await admin.post(`pushmore/lists/${id}/publish`, { revision: 9999, note: 'capture revision' });
	assert.equal(published.status, 200);
	assert.equal(published.data.revision, 9999);
	assert.equal((await admin.post(`pushmore/lists/${id}/publish`, { revision: 9999 })).status, 409);

	// Diff after a change
	await admin.patch(`pushmore/lists/${id}/tasks/${t1.data.task.id}`, { title_version: 16 });
	const detail = await admin.get(`pushmore/lists/${id}`);
	assert.equal(detail.data.list.current_revision, 9999);
	assert.equal(detail.data.list.draft_changed, true);
	assert.deepEqual(detail.data.diff.modified, [{ task_id: '1002', title_id: '0005000010139500', fields: ['title_version'] }]);
	assert.equal(detail.data.tasks[0].title_id_dec, '1407383743151361');

	// Revisions: list, XML, download, JSON
	const revisions = await admin.get(`pushmore/lists/${id}/revisions`);
	assert.deepEqual(revisions.data.items.map(row => [row.revision, row.task_count, row.note]), [[9999, 2, 'capture revision']]);
	const xml = await admin.get(`pushmore/lists/${id}/revisions/9999`, { raw: true });
	assert.equal(xml.headers.get('content-type'), 'application/xml; charset=utf-8');
	assert.equal(xml.body.toString('utf8'), SPEC_DEVICE_XML);
	const downloaded = await admin.get(`pushmore/lists/${id}/revisions/9999`, { query: { download: 1 }, raw: true });
	assert.match(downloaded.headers.get('content-disposition'), /attachment; filename="pushmore-device-1-r9999\.xml"/);
	assert.equal((await admin.get(`pushmore/lists/${id}/revisions/1234`)).status, 404);

	// Export -> import round trip (as a new country list)
	const exported = await admin.get(`pushmore/lists/${id}/export`, { raw: true });
	assert.match(exported.headers.get('content-disposition'), /attachment/);
	const data = JSON.parse(exported.body.toString('utf8'));
	assert.equal(data.format, 'pushmore-list');
	assert.deepEqual(data.tasks.map(task => task.task_id), ['1001', '1002']);

	const imported = await admin.post('pushmore/lists/import', { data: JSON.stringify(data), kind: 'country', name: 'Imported' });
	assert.equal(imported.status, 201);
	assert.equal(imported.data.imported, 2);
	assert.equal(imported.data.list.kind, 'country');
	assert.equal(imported.data.list.list_id, 1);

	// Import an XML document into an existing list's draft (status elements ignored)
	const statusXml = SPEC_COUNTRY_XML.replace('isDummy="false"/>', 'isDummy="false"><status condition="succeeded" result="0" errorCode="0"/></task>');
	const replaced = await admin.post(`pushmore/lists/${imported.data.list.id}/import`, { data: statusXml });
	assert.equal(replaced.status, 200);
	assert.match(replaced.data.warnings.join(), /status elements were ignored/);
	const countryPreview = await admin.get(`pushmore/lists/${imported.data.list.id}/preview`, { query: { revision: 9999 }, raw: true });
	assert.equal(countryPreview.body.toString('utf8'), SPEC_COUNTRY_XML);
	assert.equal((await admin.post('pushmore/lists/import', { data: 'not json or xml' })).status, 400);

	// Parse tool: byte-identical round trip of the spec example
	const parsed = await admin.post('pushmore/tools/parse', { xml: SPEC_DEVICE_XML });
	assert.equal(parsed.data.roundTrip.identical, true);
	const record = await admin.post('pushmore/tools/record', { device_list_id: 1, device_revision: 9999, country_list_id: '', country_revision: '' });
	assert.equal(record.data.hex, '00000001 00000000 00000001 0000270F FFFFFFFF 00000000');

	// Delete a task, then the list
	assert.equal((await admin.del(`pushmore/lists/${id}/tasks/${t1.data.task.id}`)).status, 200);
	assert.equal((await admin.del(`pushmore/lists/${id}`)).status, 200);
	assert.equal((await admin.get(`pushmore/lists/${id}`)).status, 404);
});

test('admin API: bulk add from the title database', async t => {
	const app = await startApp(t);
	const admin = await app.admin();
	const now = Date.now();

	for (const [titleId, category, name, version] of [
		['000500021012BD01', 'demo', 'Pikmin 3 demo', 16],
		['0005000010139500', 'title', 'Rayman Legends Challenges App', 0],
		['0005000E10139500', 'patch', 'Rayman update', 48],
		['0004000000055D00', 'title', '3DS title', 0]
	]) {
		app.app.db.run('INSERT INTO titles (platform, title_id, category, name, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
			titleId.startsWith('0004') ? 'ctr' : 'wup', titleId, category, name, version, now, now
		]);
	}

	const search = await admin.get('pushmore/titles', { query: { q: 'rayman' } });
	assert.equal(search.status, 200);
	assert.equal(search.data.source, 'titleDb');
	assert.deepEqual(search.data.items.map(item => item.title_id), ['0005000010139500', '0005000E10139500']);
	assert.equal((await admin.get('pushmore/titles')).data.total, 3); // Wii U only
	assert.equal((await admin.get('pushmore/titles', { query: { category: 'bogus' } })).status, 400);

	const list = (await admin.post('pushmore/lists', { kind: 'device', name: 'Bulk' })).data;
	const bulk = await admin.post(`pushmore/lists/${list.id}/tasks/bulk`, {
		titles: ['000500021012BD01', '0005000010139500', '0005000E10139500'],
		version_mode: 'catalog',
		title_type_mode: 'category'
	});
	assert.equal(bulk.status, 201);
	assert.deepEqual(bulk.data.added.map(task => [task.task_id, task.title_name, task.title_version, task.title_type]), [
		['1', 'Pikmin 3 demo', 16, 0],
		['2', 'Rayman Legends Challenges App', 0, 0],
		['3', 'Rayman update', 48, 1]
	]);

	const again = await admin.post(`pushmore/lists/${list.id}/tasks/bulk`, { titles: ['000500021012BD01', { title_id: '0005000010101A00', title_version: 3 }] });
	assert.equal(again.data.added.length, 1);
	assert.equal(again.data.added[0].title_version, 3);
	assert.deepEqual(again.data.skipped, [{ title_id: '000500021012BD01', reason: 'already in the list' }]);
	assert.equal((await admin.post(`pushmore/lists/${list.id}/tasks/bulk`, { titles: [] })).status, 400);
	assert.equal((await admin.post(`pushmore/lists/${list.id}/tasks/bulk`, { titles: ['bad'] })).status, 400);
});

test('admin API: consoles, revision record, countries, defaults, settings, log and trace', async t => {
	const app = await startApp(t);
	const admin = await app.admin();
	const service = app.app.services.pushmore;
	const { device, country } = setupSpecLists(app);

	// A console seen by a poll, then assigned through the API
	await get(app, `/pushmore/r/${TOKEN}`);
	const consoles = await admin.get('pushmore/consoles');
	assert.equal(consoles.data.total, 1);
	const entry = consoles.data.items[0];
	assert.equal(entry.token, TOKEN);
	assert.equal(entry.effective.device.advertised, false);

	const updated = await admin.patch(`pushmore/consoles/${entry.id}`, { label: 'Wii U', device_list_ref: device.id, country: 'US' });
	assert.equal(updated.status, 200);
	assert.equal(updated.data.effective.device.list_id, 1);
	assert.equal((await admin.patch(`pushmore/consoles/${entry.id}`, { device_list_ref: country.id })).status, 400);
	assert.equal((await admin.patch(`pushmore/consoles/${entry.id}`, { country: 'USA' })).status, 400);
	assert.equal((await admin.patch(`pushmore/consoles/${entry.id}`, { device_ref: 12345 })).status, 400);

	// Countries: bulk assignment, listing grouped by region
	const assigned = await admin.put('pushmore/countries', { countries: ['US', 'CA'], list_ref: country.id });
	assert.equal(assigned.status, 200);
	assert.deepEqual(assigned.data.countries, ['CA', 'US']);
	const countries = await admin.get('pushmore/countries');
	assert.ok(countries.data.regions.includes('USA'));
	const us = countries.data.items.find(item => item.code === 'US');
	assert.deepEqual([us.list_id, us.current_revision, us.region, us.consoles], [1, 9999, 'USA', 1]);
	assert.equal((await admin.put('pushmore/countries', { countries: ['US'], list_ref: device.id })).status, 400);
	assert.equal((await admin.del('pushmore/countries/CA')).status, 200);
	assert.equal(service.listCountries().items.find(item => item.code === 'CA').list_ref, null);

	// The revision record exactly as the console receives it
	const record = await admin.get(`pushmore/consoles/${entry.id}/revision-record`);
	assert.equal(record.status, 200);
	assert.equal(record.data.hex, SPEC_RECORD_HEX);
	assert.deepEqual(record.data.words.map(word => word.value), [1, 0, 1, 9999, 1, 9999]);
	assert.match(record.data.urls.device, new RegExp(`/pushmo/d/${TOKEN}/9999$`));
	assert.match(record.data.urls.country, /\/pushmo\/c\/1\/9999$/);
	assert.match(record.data.urls.revision, /^http:\/\/pushmore\.wup\.shop\.nintendo\.net\/pushmore\/r\//);

	const live = await get(app, `/pushmore/r/${TOKEN}`);
	assert.equal(hexWords(live.body), record.data.hex);
	await ecsSystemCall(app, {});
	await get(app, `/pushmo/d/${TOKEN}/9999`);
	await get(app, '/pushmo/c/1/9999');

	// Trace: Pushmore and ECS requests in time order, with the spec section 6 diagnosis
	// Fast consoles can finish multiple requests within the same millisecond.
	const sameTime = Date.now();
	app.app.db.run('UPDATE pushmore_log SET created_at = ?', [sameTime]);
	app.app.db.run('UPDATE soap_log SET created_at = ?', [sameTime]);
	const trace = await admin.get(`pushmore/consoles/${entry.id}/trace`);
	assert.equal(trace.status, 200);
	const kinds = trace.data.events.map(event => `${event.source}:${event.kind}`);
	assert.deepEqual(kinds.slice(-4), ['pushmore:revision', 'ecs:GetAccountStatus', 'pushmore:device', 'pushmore:country']);
	assert.equal(trace.data.events.find(event => event.source === 'ecs').service_level, 'SYSTEM');
	assert.equal(trace.data.diagnosis.stage, 'lists-fetched');

	// Defaults and settings
	const defaults = await admin.put('pushmore/defaults', { device_list_ref: device.id, country_list_ref: country.id });
	assert.equal(defaults.data.device.list_id, 1);
	assert.equal((await admin.put('pushmore/defaults', { device_list_ref: country.id })).status, 400);

	const settings = await admin.get('pushmore/settings');
	const keys = settings.data.items.map(item => item.key);
	for (const key of ['pushmore.enabled', 'pushmore.defaultDeviceList', 'pushmore.defaultCountryList', 'pushmore.revisionRetention', 'pushmore.recordUnknownConsoles', 'pushmore.autoLinkDevices', 'pushmore.autoLinkWindowSeconds']) {
		assert.ok(keys.includes(key), key);
	}
	assert.ok(settings.data.items.every(item => item.group === 'Pushmore'));
	assert.equal((await admin.put('pushmore/settings', { 'pushmore.autoLinkWindowSeconds': 60 })).status, 200);
	assert.equal(app.app.settings.get('pushmore.autoLinkWindowSeconds'), 60);
	assert.equal((await admin.put('pushmore/settings', { 'pushmore.autoLinkWindowSeconds': 0 })).status, 400);
	assert.equal((await admin.put('pushmore/settings', { 'ecs.anything': 1 })).status, 400);
	assert.equal((await admin.put('pushmore/settings', { 'pushmore.revisionRetention': 1.5 })).status, 400);

	// Request log
	const log = await admin.get('pushmore/log', { query: { route: 'device' } });
	assert.equal(log.data.total, 1);
	assert.equal(log.data.items[0].http_status, 200);
	assert.equal((await admin.get('pushmore/log', { query: { route: 'bogus' } })).status, 400);

	const overview = await admin.get('pushmore/overview');
	assert.equal(overview.data.enabled, true);
	assert.equal(overview.data.counts.deviceListsPublished, 1);
	assert.match(overview.data.urls.country, /pushmo\.wup\.shop\.nintendo\.net\/pushmo\/c\/\{countryListId\}\/\{countryRevision\}$/);

	// Manual console creation and deletion
	assert.equal((await admin.post('pushmore/consoles', { token: 'bad token' })).status, 400);
	assert.equal((await admin.post('pushmore/consoles', { token: TOKEN })).status, 409);
	const manual = await admin.post('pushmore/consoles', { token: TOKEN_2, label: 'Spare' });
	assert.equal(manual.status, 201);
	assert.equal(manual.data.created_by, 'admin');
	assert.equal((await admin.del(`pushmore/consoles/${manual.data.id}`)).status, 200);
	assert.equal((await admin.get(`pushmore/consoles/${manual.data.id}`)).status, 404);
});

test('admin API: spec section 6 trials publish both lists at one revision without touching the drafts', async t => {
	const app = await startApp(t);
	const admin = await app.admin();
	const service = app.app.services.pushmore;
	const { device, country } = setupSpecLists(app);
	const entry = service.createConsole({ token: TOKEN });

	const trials = await admin.get('pushmore/trials');
	assert.deepEqual(trials.data.items.map(trial => [trial.id, trial.revision]), [[1, 10000], [2, 10001], [3, 10002]]);
	assert.deepEqual(trials.data.items[0].record_args, [1, 10000, 1, 10000]);
	assert.ok(trials.data.items[1].evidence.some(line => /task 1001/.test(line)));

	// Trial 1: zero tasks at 10000 in both lists
	const first = await admin.post('pushmore/trials/1', { device_list_ref: device.id, country_list_ref: country.id, console_ref: entry.id });
	assert.equal(first.status, 200);
	assert.equal(first.data.revision, 10000);
	assert.equal(first.data.expected_record.hex, '00000001 00000000 00000001 00002710 00000001 00002710');

	assert.equal(hexWords((await get(app, `/pushmore/r/${TOKEN}`)).body), first.data.expected_record.hex);
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/10000`)).body.toString('utf8'), SPEC_EMPTY_XML);
	assert.equal((await get(app, '/pushmo/c/1/10000')).body.toString('utf8'), SPEC_EMPTY_XML);

	// Trial 2: the first device task at 10001, country list empty
	const second = await admin.post('pushmore/trials/2', { device_list_ref: device.id, country_list_ref: country.id });
	assert.equal(second.data.revision, 10001);
	assert.equal((await get(app, `/pushmo/d/${TOKEN}/10001`)).body.toString('utf8'), [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<autoTitleDelivery formatVersion="1" type="dtl">',
		'  <taskList listId="1" revision="10001">',
		'    <task taskId="1001" titleId="1407383743151361" titleVersion="0" titleType="0" taskType="0" isDummy="false"/>',
		'  </taskList>',
		'</autoTitleDelivery>'
	].join('\n'));
	assert.equal((await get(app, '/pushmo/c/1/10001')).body.toString('utf8'), SPEC_EMPTY_XML.replace('10000', '10001'));

	// The drafts still hold the section 3 tasks; revisions are marked as trial snapshots
	assert.equal(service.listTasks(device.id).length, 2);
	assert.equal(service.listRevisions(device.id)[0].source, 'trial');

	// A trial revision must still be higher than the current ones
	assert.equal((await admin.post('pushmore/trials/1', { device_list_ref: device.id, country_list_ref: country.id, revision: 10001 })).status, 409);
	assert.equal((await admin.post('pushmore/trials/1', { device_list_ref: country.id, country_list_ref: device.id })).status, 400);
	assert.equal((await admin.post('pushmore/trials/9', { device_list_ref: device.id, country_list_ref: country.id })).status, 404);
});

test('title IDs typed in decimal (as in the XML) are stored and shown in hex', async t => {
	const { parseTitleIdInput } = require('../src/services/pushmore');

	assert.equal(parseTitleIdInput('1407383743151361'), '000500021012BD01', 'decimal Pikmin 3 demo from the spec');
	assert.equal(parseTitleIdInput('1407375153224704'), '000500001012DC00');
	assert.equal(parseTitleIdInput('000500021012bd01'), '000500021012BD01', 'hex stays hex');
	assert.equal(parseTitleIdInput('0005000010101000'), '0005000010101000', 'all-digit hex starting with 000 stays hex');
	assert.equal(parseTitleIdInput('FFFFFFFFFFFFFFFF'), 'FFFFFFFFFFFFFFFF');
	assert.throws(() => parseTitleIdInput('12345'), /16 hexadecimal digits/);

	const app = await startTestApp();
	t.after(() => app.close());
	const admin = await app.admin();
	const list = await admin.post('pushmore/lists', { kind: 'device', list_id: 77, name: 'Decimal input' });
	assert.equal(list.status, 201, JSON.stringify(list.data));
	const listRef = list.data.list ? list.data.list.id : list.data.id;

	const created = await admin.post(`pushmore/lists/${listRef}/tasks`, { title_id: '1407383743151361' });
	assert.equal(created.status, 201, JSON.stringify(created.data));
	assert.equal(created.data.task.title_id, '000500021012BD01');
	assert.equal(created.data.task.title_id_dec, '1407383743151361');

	const preview = await admin.get(`pushmore/lists/${listRef}/preview`);
	assert.match(JSON.stringify(preview.data), /titleId=\\"1407383743151361\\"/);

	// Tasks already stored from decimal input are repaired by the migration
	const { db } = app.app;
	db.run('UPDATE pushmore_tasks SET title_id = ? WHERE list_ref = ?', ['1407375153224704', listRef]);
	require('../src/database/migrations/072-pushmore-decimal-title-ids').up(db);
	assert.equal(db.get('SELECT title_id FROM pushmore_tasks WHERE list_ref = ?', [listRef]).title_id, '000500001012DC00');
});
