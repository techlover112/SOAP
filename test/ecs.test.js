// ECS (ECommerceSOAP): wire format of every method, authentication, purchases,
// eCards, history and the admin API.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, makeTicket, DEVICE_IDS } = require('./helpers');
const { parseTicket } = require('../src/lib/binary');

const WUP_TITLE = '0005000010102172';
const WUP_TITLE_2 = '0005000010103300';
const CTR_TITLE = '0004000000055D00';
const WUP_CONSOLE = 0x12345678;
const CTR_CONSOLE = 0x0ABCDEF0;

// ---- Local helpers --------------------------------------------------------------------

/** Names of the direct children of <{action}Response>, in order (repeats kept). */
function childNames(xml, action, element) {
	const open = element ? `<${element}>` : `<${action}Response`;
	const start = xml.indexOf(open);
	assert.ok(start >= 0, `${element || action} not found in ${xml}`);
	const contentStart = xml.indexOf('>', start) + 1;
	const names = [];
	const pattern = /<(\/?)([A-Za-z_][\w.-]*)[^>]*?(\/?)>/g;
	let depth = 0;
	let match;

	pattern.lastIndex = contentStart;

	while ((match = pattern.exec(xml))) {
		if (match[1]) {
			if (depth === 0) {
				break;
			}

			depth--;
			continue;
		}

		if (depth === 0) {
			names.push(match[2]);
		}

		if (!match[3]) {
			depth++;
		}
	}

	return names;
}

/** Collapse consecutive repeats: [A, B, B, C] -> [A, B, C]. */
function collapse(names) {
	return names.filter((name, index) => name !== names[index - 1]);
}

const HEADER = ['Version', 'DeviceId', 'MessageId', 'TimeStamp', 'ErrorCode'];
const HEADER_OK = [...HEADER, 'ServiceStandbyMode'];

function asArray(value) {
	if (value === undefined || value === null) {
		return [];
	}

	return Array.isArray(value) ? value : [value];
}

/** Register the test console of a platform directly through the services. */
function registerDevice(t, platform = 'wup', { country = 'US', region = 'USA' } = {}) {
	const { services } = t.app;
	const ctx = { deviceId: DEVICE_IDS[platform], platform, get: () => undefined, memo: (key, fn) => fn() };

	return services.devices.register(services.devices.fromRequest(ctx), { country, region });
}

function auth(device, form = 'ST') {
	return {
		DeviceToken: form === 'ST' ? `ST-${device.device_token}` : `WT-${device.device_token_md5}`,
		AccountId: device.account_id
	};
}

/** Library ticket (no purchase record unless record = true). */
function addTicket(t, { ticketId, titleId = WUP_TITLE, consoleId = WUP_CONSOLE, record = false }) {
	const { ticket } = t.app.services.tickets.importTicket(makeTicket({ ticketId, titleId, consoleId }));

	if (record) {
		t.app.services.purchases.onTicketImported(ticket);
	}

	return ticket;
}

/** Stand-in for the CAS area's catalogue service. */
function mockCas(t, items) {
	t.app.services.cas = {
		getItem: (platform, itemId) => items.find(item => item.platform === platform && item.item_id === Number(itemId)) || null,
		findItemsForTitle: (platform, titleId) => items.filter(item => item.platform === platform && item.title_id === titleId)
	};
}

function item(itemId, titleId, price, extra = {}) {
	return { item_id: itemId, platform: 'wup', title_id: titleId, item_code: `WUP-${itemId}`, name: 'Test', license_kind: 'PERMANENT', price_amount: price, currency: 'USD', limits: [], ...extra };
}

async function startApp(t) {
	const app = await startTestApp();
	t.after(() => app.close());
	// These tests check the shopdeck-compatible integer amounts; the decimal default
	// (and one-cent balances) are covered by test/balance-cents.test.js
	app.app.settings.set('ecs.amountFormat', 'integer');

	return app;
}

// ---- GetAccountStatus ---------------------------------------------------------------------

test('GetAccountStatus: unregistered console gets 901 with AccountStatus U and the ServiceURLs', async t => {
	const app = await startApp(t);

	for (const platform of ['wup', 'ctr']) {
		const response = await app.soap('ecs', 'GetAccountStatus', { Region: 'USA', Country: 'US', Language: 'en' }, { platform });

		assert.equal(response.status, 200);
		assert.equal(response.body.ErrorCode, '901');
		assert.equal(response.body.ErrorMessage, 'IAS - Device Id is not registered');
		assert.equal(response.body.AccountStatus, 'U');
		assert.deepEqual(collapse(childNames(response.xml, 'GetAccountStatus')), [...HEADER, 'ErrorMessage', 'ServiceStandbyMode', 'AccountStatus', 'ServiceURLs']);

		const urls = asArray(response.body.ServiceURLs);
		assert.equal(urls.length, 8);
		assert.deepEqual(urls.map(url => url.Name), ['ContentPrefixURL', 'UncachedContentPrefixURL', 'SystemContentPrefixURL', 'SystemUncachedContentPrefixURL', 'EcsURL', 'IasURL', 'CasURL', 'NusURL']);
		assert.match(urls[5].URI, platform === 'wup' ? /ias\.wup\.shop/ : /ias\.c\.shop/);
	}
});

test('GetAccountStatus: registered Wii U (WT- token) and 3DS (ST- token) in wire order', async t => {
	const app = await startApp(t);
	const { services } = app.app;
	const wup = registerDevice(app, 'wup');
	const ctr = registerDevice(app, 'ctr', { country: 'DE', region: 'EUR' });

	addTicket(app, { ticketId: '1407374884438530', record: true });
	addTicket(app, { ticketId: '1407374884438531', titleId: WUP_TITLE_2, record: true });
	services.devices.claimPurchases(wup);
	services.domains.setHosts({ wup: { ecs: ['ecs.shop.example.net'] } });
	app.app.db.run('UPDATE devices SET balance = 1234, account_attributes = ? WHERE id = ?', [JSON.stringify([{ Name: 'LOYALTY_LOGIN_NAME', Value: 'mario' }, { Name: 'X', Value: 1 }]), wup.id]);

	let response = await app.soap('ecs', 'GetAccountStatus', { ...auth(wup, 'WT'), Region: 'USA', Country: 'US', ServiceLevel: 'SHOP' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'GetAccountStatus')), [
		...HEADER_OK, 'AccountId', 'AccountStatus', 'Balance', 'EulaVersion', 'Country', 'Region', 'AccountAttributes', 'TIV', 'ServiceURLs', 'IVSSyncFlag', 'CountryAttribits'
	]);
	assert.equal(response.body.AccountId, wup.account_id);
	assert.equal(response.body.AccountStatus, 'R');
	assert.deepEqual(childNames(response.xml, 'GetAccountStatus', 'Balance'), ['Amount', 'Currency']);
	assert.deepEqual(response.body.Balance, { Amount: '1234', Currency: 'USD' });
	assert.equal(response.body.EulaVersion, '0');
	assert.equal(response.body.Country, 'US');
	assert.equal(response.body.Region, 'USA');
	assert.deepEqual(asArray(response.body.AccountAttributes), [{ Name: 'LOYALTY_LOGIN_NAME', Value: 'mario' }, { Name: 'X', Value: '1' }]);
	assert.deepEqual(asArray(response.body.TIV), ['1407374884438530.0', '1407374884438531.0']);
	assert.equal(asArray(response.body.ServiceURLs).find(url => url.Name === 'EcsURL').URI, 'https://ecs.shop.example.net/ecs/services/ECommerceSOAP');
	assert.equal(response.body.IVSSyncFlag, 'false');
	assert.equal(response.body.CountryAttribits, '12');
	assert.equal(response.body.ServiceStandbyMode, 'false');

	// Decimal amounts and LatestEulaVersion (right after EulaVersion) when configured
	app.app.settings.set('ecs.amountFormat', 'decimal');
	app.app.settings.set('ecs.latestEulaVersion', 3);
	response = await app.soap('ecs', 'GetAccountStatus', auth(wup, 'WT'));
	assert.deepEqual(collapse(childNames(response.xml, 'GetAccountStatus')).slice(8, 12), ['Balance', 'EulaVersion', 'LatestEulaVersion', 'Country']);
	assert.equal(response.body.LatestEulaVersion, '3');
	assert.equal(response.body.Balance.Amount, '12.34');

	// 3DS: ST- token, its own country/currency, no TIVs, CountryAttribits 15
	response = await app.soap('ecs', 'GetAccountStatus', { ...auth(ctr, 'ST'), Region: 'EUR', Country: 'DE' }, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '0');
	assert.equal(response.body.Balance.Currency, 'EUR');
	assert.equal(response.body.Country, 'DE');
	assert.equal(response.body.Region, 'EUR');
	assert.equal(response.body.TIV, undefined);
	assert.equal(response.body.CountryAttribits, '15');
	assert.match(asArray(response.body.ServiceURLs)[0].URI, /^http:\/\/ccs\.cdn\.c\.shop\.nintendowifi\.net\/ccs\/download$/);
});

test('account calls answer 902 for a wrong AccountId and 903 for a missing or wrong token', async t => {
	const app = await startApp(t);
	const device = registerDevice(app, 'wup');

	let response = await app.soap('ecs', 'GetAccountStatus', { DeviceToken: `ST-${device.device_token}`, AccountId: '999' });
	assert.equal(response.body.ErrorCode, '902');
	assert.equal(response.body.ErrorMessage, 'IAS - Account Id is not registered');
	assert.equal(response.body.AccountStatus, 'R');
	assert.equal(asArray(response.body.ServiceURLs).length, 8);

	response = await app.soap('ecs', 'GetAccountStatus', { DeviceToken: 'ST-wrong', AccountId: device.account_id });
	assert.equal(response.body.ErrorCode, '903');
	assert.equal(response.body.ErrorMessage, 'IAS - Invalid device token');

	response = await app.soap('ecs', 'GetAccountStatus', { AccountId: device.account_id });
	assert.equal(response.body.ErrorCode, '903');

	response = await app.soap('ecs', 'GetAccountStatus', { DeviceToken: 'WT-00000000000000000000000000000000' });
	assert.equal(response.body.ErrorCode, '903');

	for (const action of ['AccountListETicketIds', 'AccountCheckBalance', 'AccountGetETickets', 'GetWalletInfo', 'DeleteSavedCard', 'AccountListPurchaseHistory']) {
		response = await app.soap('ecs', action, { DeviceToken: 'ST-wrong', TicketId: '1' });
		assert.equal(response.body.ErrorCode, '903', action);
		assert.deepEqual(childNames(response.xml, action), [...HEADER, 'ErrorMessage', 'ServiceStandbyMode'], action);
	}

	// Unregistered 3DS console on an account call: 901
	response = await app.soap('ecs', 'AccountCheckBalance', {}, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '901');
});

test('GetAccountStatus at ServiceLevel SYSTEM works without an account (system updates)', async t => {
	const app = await startApp(t);

	let response = await app.soap('ecs', 'GetAccountStatus', { ECVersion: 'EC 4.6.0', Locale: 'en_US', ServiceLevel: 'SYSTEM' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'GetAccountStatus')), [...HEADER_OK, 'AccountStatus', 'ServiceURLs', 'IVSSyncFlag', 'CountryAttribits']);
	assert.equal(response.body.AccountStatus, 'U');

	// 3DS: like the real system-level dump (no IVSSyncFlag / CountryAttribits)
	const ctr = registerDevice(app, 'ctr');
	response = await app.soap('ecs', 'GetAccountStatus', { ServiceLevel: 'SYSTEM', DeviceToken: 'ST-stale' }, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'GetAccountStatus')), [...HEADER_OK, 'AccountStatus', 'ServiceURLs']);
	assert.equal(response.body.AccountStatus, ctr.status);
	assert.ok(asArray(response.body.ServiceURLs).some(url => url.Name === 'NusURL'));
});

test('GetStandbyMode reports the standby flag in the header', async t => {
	const app = await startApp(t);

	let response = await app.soap('ecs', 'GetStandbyMode', {});
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'GetStandbyMode'), HEADER_OK);
	assert.equal(response.body.ServiceStandbyMode, 'false');

	app.app.settings.set('ecs.standbyMode', true);
	response = await app.soap('ecs', 'GetStandbyMode', {}, { platform: 'ctr' });
	assert.equal(response.body.ServiceStandbyMode, 'true');
});

// ---- Tickets ----------------------------------------------------------------------------------

test('TIVs, AccountGetETicketDetails and AccountGetETickets (several IDs, unknown ones recorded)', async t => {
	const app = await startApp(t);
	const { services, db } = app.app;
	const device = registerDevice(app, 'wup');
	const first = addTicket(app, { ticketId: '1407374884438530', record: true });
	const second = addTicket(app, { ticketId: '1407374884438531', titleId: WUP_TITLE_2, record: true });

	services.devices.claimPurchases(device);
	db.run('UPDATE purchases SET tiv_version = 2 WHERE ticket_id = ?', ['1407374884438531']);
	db.run('INSERT INTO titles (platform, title_id, category, size, created_at, updated_at) VALUES (\'wup\', ?, \'title\', 123456, 0, 0)', [WUP_TITLE]);

	let response = await app.soap('ecs', 'AccountListETicketIds', auth(device, 'WT'));
	assert.deepEqual(childNames(response.xml, 'AccountListETicketIds'), [...HEADER_OK, 'TIV', 'TIV']);
	assert.deepEqual(response.body.TIV, ['1407374884438530.0', '1407374884438531.2']);

	response = await app.soap('ecs', 'AccountGetETicketDetails', { ...auth(device), TicketIds: ['1407374884438530', '1407374884438531', '777'] });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'AccountGetETicketDetails')), [...HEADER_OK, 'ETicketInfos']);
	assert.deepEqual(childNames(response.xml, 'AccountGetETicketDetails', 'ETicketInfos'), ['TicketId', 'TitleId', 'Version', 'FormatVersion', 'MigrateCount', 'MigrateLimit', 'EstimatedSize']);
	const infos = asArray(response.body.ETicketInfos);
	assert.equal(infos.length, 2);
	assert.deepEqual(infos[0], { TicketId: '1407374884438530', TitleId: WUP_TITLE, Version: '0', FormatVersion: '1', MigrateCount: '0', MigrateLimit: '0', EstimatedSize: '123456' });
	assert.equal(infos[1].Version, '2');

	// Several TicketIds in one request; the unknown one is recorded for the web UI
	response = await app.soap('ecs', 'AccountGetETickets', { ...auth(device, 'WT'), DeviceCert: 'Q0VSVA==', TicketId: ['1407374884438530', '1407374884438531', '1407374884438599'] });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'AccountGetETickets')), [...HEADER_OK, 'ETickets', 'Certs']);
	assert.deepEqual(response.body.ETickets, [first.data.toString('base64'), second.data.toString('base64')]);
	assert.equal(asArray(response.body.Certs).length, services.tickets.getCerts('wup').length);
	assert.ok(asArray(response.body.Certs).length > 0);
	assert.equal(services.devices.findById(device.id).device_cert, 'Q0VSVA==');

	const unknown = db.get('SELECT * FROM unknown_ticket_requests WHERE ticket_id = ?', ['1407374884438599']);
	assert.equal(unknown.device_id, DEVICE_IDS.wup);
	assert.equal(unknown.action, 'AccountGetETickets');

	// Nothing servable: 701 (Cemu's ECS_NO_PERMISSION)
	response = await app.soap('ecs', 'AccountGetETickets', { ...auth(device), TicketId: '1407374884438598' });
	assert.equal(response.body.ErrorCode, '701');
	assert.equal(response.body.ETickets, undefined);
	assert.equal(db.get('SELECT COUNT(*) AS n FROM unknown_ticket_requests').n, 3);
	assert.equal(db.get('SELECT action FROM unknown_ticket_requests WHERE ticket_id = ?', ['777']).action, 'AccountGetETicketDetails');
});

// ---- Purchases --------------------------------------------------------------------------------

test('makeTicket stores a parseable synthetic common ticket with requested content rights', async t => {
	const app = await startTestApp();
	t.after(() => app.close());

	const ticket = app.app.services.tickets.makeTicket('wup', WUP_TITLE, 7, [1, 31, 1024, 65535, 1], 'common');
	const parsed = parseTicket(ticket.data);

	assert.equal(ticket.source, 'generated');
	assert.equal(ticket.kind, 'common');
	assert.equal(ticket.title_id, WUP_TITLE);
	assert.equal(ticket.title_version, 7);
	assert.equal(ticket.size, ticket.data.length);
	assert.equal(parsed.ticketId, ticket.ticket_id);
	assert.equal(parsed.consoleId, 0);
	assert.deepEqual(parsed.contentRights, [1, 31, 1024, 65535]);
});

test('AccountPurchaseTitle hands out the library ticket for this console and charges the CAS price', async t => {
	const app = await startApp(t);
	app.app.settings.set('ecs.autoGenerateTicket', false);
	const { services, db } = app.app;
	const device = registerDevice(app, 'wup');
	const ticket = addTicket(app, { ticketId: '1407374884438540' });
	addTicket(app, { ticketId: '1407374884438541', titleId: WUP_TITLE_2, consoleId: 0x11111111 });

	mockCas(app, [item(77, WUP_TITLE, '500', { limits: [{ Limits: 0, LimitKind: 'PR' }] }), item(78, WUP_TITLE_2, '100')]);
	services.ecs.adjustBalance(device, 800, { type: 'ADJUST', note: 'test' });

	let response = await app.soap('ecs', 'AccountPurchaseTitle', {
		...auth(device), ItemId: 77, TitleId: WUP_TITLE, Price: { Amount: '500', Currency: 'USD' }, DeviceCert: 'Q0VSVA=='
	});
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(collapse(childNames(response.xml, 'AccountPurchaseTitle')), [...HEADER_OK, 'Balance', 'Transactions', 'ETickets', 'Certs', 'TitleIdTicketId']);
	assert.deepEqual(childNames(response.xml, 'AccountPurchaseTitle', 'Transactions'), ['TransactionId', 'Date', 'Type', 'TotalPaid', 'Currency']);
	assert.deepEqual(response.body.Balance, { Amount: '300', Currency: 'USD' });
	assert.equal(response.body.Transactions.Type, 'PURCHGAME');
	assert.equal(response.body.Transactions.TotalPaid, '500');
	assert.equal(response.body.ETickets, ticket.data.toString('base64'));
	assert.deepEqual(response.body.TitleIdTicketId, { TitleId: WUP_TITLE, TicketId: '1407374884438540' });

	const purchase = services.purchases.findByTicketId('1407374884438540');
	assert.equal(purchase.device_ref, device.id);
	assert.equal(purchase.item_id, 77);
	assert.equal(purchase.transaction_id, response.body.Transactions.TransactionId);
	assert.deepEqual(JSON.parse(purchase.limits), [{ Limits: 0, LimitKind: 'PR' }]);
	assert.equal(services.devices.findById(device.id).balance, 300);
	assert.deepEqual(services.purchases.tivsForDevice(device), ['1407374884438540.0']);
	const charge = db.get('SELECT * FROM ecs_transactions WHERE type = \'PURCHGAME\'');
	assert.equal(charge.amount, -500);
	assert.equal(charge.purchase_ref, purchase.id);

	// Buying again re-sends the ticket without charging twice
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), ItemId: 77, TitleId: WUP_TITLE });
	assert.equal(response.body.ErrorCode, '0');
	assert.equal(response.body.Balance.Amount, '300');
	assert.equal(response.body.Transactions.TransactionId, purchase.transaction_id);

	// The library only has another console's ticket for this title: refused, nothing created
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), ItemId: 78, TitleId: WUP_TITLE_2 });
	assert.equal(response.body.ErrorCode, '701');
	assert.match(response.body.ErrorMessage, /No ticket/);
	assert.equal(services.purchases.findByTicketId('1407374884438541'), undefined);

	// No ticket at all
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), TitleId: '0005000010109999' });
	assert.equal(response.body.ErrorCode, '701');

	// A purchase record of another device blocks it too
	const otherTicket = addTicket(app, { ticketId: '1407374884438542', titleId: '0005000010104400' });
	db.run('INSERT INTO devices (platform, device_id, status, balance, created_at, updated_at) VALUES (\'wup\', \'1\', \'R\', 0, 0, 0)');
	services.purchases.createFromTicket(otherTicket, { device_ref: services.devices.findByDeviceId('1').id });
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), TitleId: '0005000010104400' });
	assert.equal(response.body.ErrorCode, '701');
	assert.match(response.body.ErrorMessage, /another console/);

	// ItemId of another title
	addTicket(app, { ticketId: '1407374884438543', titleId: WUP_TITLE_2 });
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), ItemId: 77, TitleId: WUP_TITLE_2 });
	assert.equal(response.body.ErrorCode, '640');

	// Not enough money: refused and nothing changes
	mockCas(app, [item(78, WUP_TITLE_2, '1000')]);
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), ItemId: 78, TitleId: WUP_TITLE_2 });
	assert.equal(response.body.ErrorCode, '644');
	assert.equal(response.body.ErrorMessage, 'ECS - Insufficient balance');
	assert.equal(services.purchases.findByTicketId('1407374884438543'), undefined);
	assert.equal(services.devices.findById(device.id).balance, 300);

	// With ecs.chargeBalance off it is free
	app.app.settings.set('ecs.chargeBalance', false);
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), ItemId: 78, TitleId: WUP_TITLE_2 });
	assert.equal(response.body.ErrorCode, '0');
	assert.equal(response.body.Transactions.TotalPaid, '0');
	assert.equal(services.devices.findById(device.id).balance, 300);
});

test('DownloadExpressETicket (3DS): nested Limits, short Transactions, TitleIdTicketId; works without CAS', async t => {
	const app = await startApp(t);
	app.app.settings.set('ecs.autoGenerateTicket', false);
	const { services } = app.app;
	const device = registerDevice(app, 'ctr');
	const ticket = addTicket(app, { ticketId: '1125899906842700', titleId: CTR_TITLE, consoleId: CTR_CONSOLE, record: true });

	// Record exists but is unassigned (imported before the console registered): it gets attached
	services.purchases.findByTicketId('1125899906842700');
	app.app.db.run('UPDATE purchases SET device_ref = NULL');

	let response = await app.soap('ecs', 'DownloadExpressETicket', {
		...auth(device), ItemId: 5, TitleId: CTR_TITLE, Limits: [{ Limits: 0, LimitKind: 'PR' }, { Limits: 10, LimitKind: 'TR' }], DeviceCert: 'Q1Q=', PurchaseNotes: 'gift'
	}, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(collapse(childNames(response.xml, 'DownloadExpressETicket')), [...HEADER_OK, 'Transactions', 'ETickets', 'Certs', 'TitleIdTicketId']);
	assert.deepEqual(childNames(response.xml, 'DownloadExpressETicket', 'Transactions'), ['TransactionId', 'Date', 'Type']);
	assert.deepEqual(childNames(response.xml, 'DownloadExpressETicket', 'TitleIdTicketId'), ['TitleId', 'TicketId']);
	assert.equal(response.body.ETickets, ticket.data.toString('base64'));
	assert.deepEqual(response.body.TitleIdTicketId, { TitleId: CTR_TITLE, TicketId: '1125899906842700' });
	assert.equal(asArray(response.body.Certs).length, services.tickets.getCerts('ctr').length);

	const purchase = services.purchases.findByTicketId('1125899906842700');
	assert.equal(purchase.device_ref, device.id);
	assert.equal(purchase.item_id, 5);
	assert.deepEqual(JSON.parse(purchase.limits), [{ Limits: 0, LimitKind: 'PR' }, { Limits: 10, LimitKind: 'TR' }]);

	response = await app.soap('ecs', 'DownloadExpressETicket', { ...auth(device), ItemId: 6, TitleId: '0004000000099900' }, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '701');
	assert.equal(response.body.ETickets, undefined);
});

// ---- eCards and balance -------------------------------------------------------------------------

test('eCards: CheckECard, AccountReplenishment, balance checks and paying for a title', async t => {
	const app = await startApp(t);
	const { services } = app.app;
	const device = registerDevice(app, 'wup');
	const admin = await app.admin();

	let result = await admin.post('ecs/ecards/generate', { count: 2, prefix: 'GIFT', type: 'points', amount: 1500, max_uses: 1 });
	assert.equal(result.status, 201, JSON.stringify(result.data));
	const [points, spare] = result.data.items;
	assert.match(points.code, /^GIFT\d{12}$/);

	let response = await app.soap('ecs', 'CheckECard', { ...auth(device), ECardId: points.code, ECardAttributes: ['ECardType', 'Amount', 'Status'] });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'CheckECard')), [...HEADER_OK, 'ECardAttributes']);
	assert.deepEqual(response.body.ECardAttributes, [{ Name: 'ECardType', Value: 'POINTS' }, { Name: 'Amount', Value: '1500' }, { Name: 'Status', Value: 'ACTIVE' }]);

	response = await app.soap('ecs', 'CheckECard', { ...auth(device), ECardId: '0000000000000000' });
	assert.equal(response.body.ErrorCode, '641');

	// Redeem (dashes and spaces are ignored)
	const dashed = points.code.replace(/(.{4})(?!$)/g, '$1-');
	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), ECardId: dashed });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(childNames(response.xml, 'AccountReplenishment'), [...HEADER_OK, 'Balance', 'Transactions']);
	assert.deepEqual(response.body.Balance, { Amount: '1500', Currency: 'USD' });
	assert.equal(response.body.Transactions.Type, 'ECARD');
	assert.equal(response.body.Transactions.TotalPaid, '1500');
	assert.equal(services.ecs.getECard(points.id).status, 'used');
	assert.equal(services.ecs.getECard(points.id).redeemed_by, device.id);

	// Used up: refused, with the card's attributes
	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), ECardId: points.code });
	assert.equal(response.body.ErrorCode, '642');
	response = await app.soap('ecs', 'CheckECard', { ...auth(device), ECardId: points.code });
	assert.equal(response.body.ErrorCode, '642');
	assert.ok(asArray(response.body.ECardAttributes).some(entry => entry.Name === 'Status' && entry.Value === 'USED'));

	// Payment/ECardPayment/ECardNumber form, with a balance limit
	app.app.settings.set('ecs.maxBalance', 2000);
	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), Payment: { PaymentMethod: 'ECARD', ECardPayment: { ECardNumber: spare.code } } });
	assert.equal(response.body.ErrorCode, '645');
	assert.equal(services.ecs.getECard(spare.id).uses, 0, 'rolled back');
	app.app.settings.set('ecs.maxBalance', 0);
	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), Payment: { PaymentMethod: 'ECARD', ECardPayment: { ECardNumber: spare.code } } });
	assert.equal(response.body.Balance.Amount, '3000');

	response = await app.soap('ecs', 'AccountCheckBalance', { DeviceToken: `WT-${device.device_token_md5}` });
	assert.deepEqual(childNames(response.xml, 'AccountCheckBalance'), [...HEADER_OK, 'Balance']);
	assert.deepEqual(response.body.Balance, { Amount: '3000', Currency: 'USD' });

	response = await app.soap('ecs', 'CurrencyAccountsCheckBalance', { DeviceToken: `WT-${device.device_token_md5}` });
	assert.deepEqual(childNames(response.xml, 'CurrencyAccountsCheckBalance'), [...HEADER_OK, 'Balance']);
	assert.deepEqual(childNames(response.xml, 'CurrencyAccountsCheckBalance', 'Balance'), ['Amount', 'Currency']);

	// A title download code pays for that title (still needs the console's ticket)
	addTicket(app, { ticketId: '1407374884438550' });
	mockCas(app, [item(90, WUP_TITLE, '99999')]);
	result = await admin.post('ecs/ecards', { type: 'title', title_id: WUP_TITLE.toLowerCase() });
	assert.equal(result.status, 201);
	const titleCard = result.data;
	result = await admin.post('ecs/ecards', { type: 'title', title_id: WUP_TITLE_2 });
	const wrongCard = result.data;

	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), ItemId: 90, TitleId: WUP_TITLE, Payment: { PaymentMethod: 'ECARD', ECardPayment: { ECardNumber: wrongCard.code } } });
	assert.equal(response.body.ErrorCode, '643');

	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), ItemId: 90, TitleId: WUP_TITLE, Payment: { PaymentMethod: 'ECARD', ECardPayment: { ECardNumber: titleCard.code } } });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.equal(response.body.Balance.Amount, '3000', 'covered by the card');
	assert.equal(services.ecs.getECard(titleCard.id).status, 'used');

	// A title code redeemed as balance: wrong type
	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), ECardId: wrongCard.code });
	assert.equal(response.body.ErrorCode, '643');

	// Contract methods for other areas
	const check = services.ecs.checkECard('wup', wrongCard.code, device);
	assert.equal(check.found, true);
	assert.equal(check.usable, true);
	assert.ok(check.attributes.some(entry => entry.Name === 'TitleId' && entry.Value === WUP_TITLE_2));
	assert.equal(services.ecs.checkECard('ctr', 'NOPE1234', device).found, false);
	assert.equal(services.ecs.adjustBalance(device, -1000, { type: 'ADJUST', note: 'contract' }), 2000);
	assert.throws(() => services.ecs.adjustBalance(device, -5000, {}), /Insufficient balance/);
});

test('AccountReplenishment without an eCard: off by default, configured amounts only', async t => {
	const app = await startApp(t);
	const device = registerDevice(app, 'ctr', { country: 'JP', region: 'JPN' });

	let response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), Amount: '1000' }, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '646');

	app.app.settings.set('ecs.allowFreeReplenishment', true);
	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), Amount: '1234' }, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '640');

	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), Price: { Amount: '1000', Currency: 'JPY' } }, { platform: 'ctr' });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(response.body.Balance, { Amount: '1000', Currency: 'JPY' });
	assert.equal(response.body.Transactions.Type, 'REPLENISH');
});

test('AccountListPurchaseHistory: purchases and balance transactions, newest first, paged', async t => {
	const app = await startApp(t);
	const { services, db } = app.app;
	const device = registerDevice(app, 'wup');

	mockCas(app, [item(77, WUP_TITLE, '500')]);
	services.purchases.create({
		platform: 'wup', ticket_id: '1407374884438560', title_id: WUP_TITLE, device_ref: device.id, item_id: 77,
		price_amount: '500', currency: 'USD', limits: [{ Limits: 0, LimitKind: 'PR' }], purchased_at: 1000
	});
	services.purchases.create({ platform: 'wup', ticket_id: '1407374884438561', title_id: WUP_TITLE_2, device_ref: device.id, purchased_at: 3000 });
	services.purchases.create({ platform: 'wup', ticket_id: '1407374884438562', title_id: WUP_TITLE_2, device_ref: device.id, purchased_at: 3500, status: 'deleted' });
	const topUp = services.ecs.applyBalanceChange(device, 2000, { type: 'REPLENISH' }).transaction;
	const adjust = services.ecs.applyBalanceChange(device, 5, { type: 'ADJUST' }).transaction;
	db.run('UPDATE ecs_transactions SET created_at = 2000 WHERE id = ?', [topUp.id]);
	db.run('UPDATE ecs_transactions SET created_at = 2500 WHERE id = ?', [adjust.id]);

	let response = await app.soap('ecs', 'AccountListPurchaseHistory', { ...auth(device), beginDate: 0, endDate: '4832585298182', ListResultOffset: 0, ListResultLimit: 2 });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(collapse(childNames(response.xml, 'AccountListPurchaseHistory')), [...HEADER_OK, 'ListResultTotalSize', 'Transactions']);
	assert.equal(response.body.ListResultTotalSize, '3', 'deleted purchases and admin adjustments are hidden');
	let transactions = asArray(response.body.Transactions);
	assert.equal(transactions.length, 2);
	assert.deepEqual(transactions.map(entry => entry.Date), ['3000', '2000']);
	assert.equal(transactions[0].Type, 'PURCHGAME');
	assert.equal(transactions[1].Type, 'REPLENISH');
	assert.equal(transactions[1].TotalPaid, '2000');
	assert.equal(transactions[1].ReferenceId, topUp.reference);

	response = await app.soap('ecs', 'AccountListPurchaseHistory', { ...auth(device), beginDate: 0, endDate: '4832585298182', ListResultOffset: 2, ListResultLimit: 2 });
	transactions = asArray(response.body.Transactions);
	assert.equal(response.body.ListResultTotalSize, '3');
	assert.equal(transactions.length, 1);
	assert.deepEqual(childNames(response.xml, 'AccountListPurchaseHistory', 'Transactions'), [
		'TransactionId', 'Date', 'Type', 'TotalPaid', 'Currency', 'ItemPricing', 'TitleId', 'ItemCode', 'ReferenceId', 'Limits'
	]);
	assert.deepEqual(childNames(response.xml, 'AccountListPurchaseHistory', 'ItemPricing'), ['ItemId', 'Price', 'Limits', 'LicenseKind']);
	assert.equal(transactions[0].TitleId, WUP_TITLE);
	assert.equal(transactions[0].TotalPaid, '500');
	assert.equal(transactions[0].ItemCode, 'WUP-77');
	assert.match(transactions[0].ReferenceId, /^[0-9A-F]{32}$/);
	assert.deepEqual(transactions[0].Limits, { Limits: '0', LimitKind: 'PR' });

	// Date range
	response = await app.soap('ecs', 'AccountListPurchaseHistory', { ...auth(device), beginDate: 1500, endDate: 2500, ListResultOffset: 0, ListResultLimit: 10 });
	assert.equal(response.body.ListResultTotalSize, '1');
	assert.equal(response.body.Transactions.Type, 'REPLENISH');
});

test('AccountDeleteTitleETickets marks the purchases deleted (configurable)', async t => {
	const app = await startApp(t);
	const { services } = app.app;
	const device = registerDevice(app, 'wup');

	addTicket(app, { ticketId: '1407374884438570', record: true });
	addTicket(app, { ticketId: '1407374884438571', titleId: WUP_TITLE_2, record: true });
	services.devices.claimPurchases(device);

	app.app.settings.set('ecs.honourTicketDeletion', false);
	let response = await app.soap('ecs', 'AccountDeleteTitleETickets', { ...auth(device), Titles: WUP_TITLE });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'AccountDeleteTitleETickets'), HEADER_OK);
	assert.equal(services.purchases.tivsForDevice(device).length, 2);

	app.app.settings.set('ecs.honourTicketDeletion', true);
	response = await app.soap('ecs', 'AccountDeleteTitleETickets', { ...auth(device), Titles: WUP_TITLE.toLowerCase() });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(services.purchases.tivsForDevice(device), ['1407374884438571.0']);
	assert.equal(services.purchases.findByTicketId('1407374884438570').status, 'deleted');

	response = await app.soap('ecs', 'AccountDeleteTitleETickets', { ...auth(device), Titles: 'nope' });
	assert.equal(response.body.ErrorCode, '640');

	// Buying it again brings it back without a charge
	response = await app.soap('ecs', 'AccountPurchaseTitle', { ...auth(device), TitleId: WUP_TITLE });
	assert.equal(response.body.ErrorCode, '0');
	assert.equal(services.purchases.findByTicketId('1407374884438570').status, 'active');
});

test('wallet, saved card, country attributes, taxes and purchase info', async t => {
	const app = await startApp(t);
	const { settings } = app.app;
	const device = registerDevice(app, 'wup');

	let response = await app.soap('ecs', 'GetWalletInfo', auth(device));
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'GetWalletInfo'), HEADER_OK, 'no SavedCreditCardInfo');

	response = await app.soap('ecs', 'DeleteSavedCard', auth(device));
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'DeleteSavedCard'), HEADER_OK);

	settings.set('shop.countries', [{ code: 'US', attributes: [{ Name: 'MinAge', Value: 13 }, { Name: 'Tax', Value: 'excluded' }] }]);
	response = await app.soap('ecs', 'GetCountryAttributes', { Country: 'US' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'GetCountryAttributes')), [...HEADER_OK, 'CountryAttribits', 'CountryAttributes']);
	assert.equal(response.body.CountryAttribits, '12');
	assert.deepEqual(response.body.CountryAttributes, [{ Name: 'MinAge', Value: '13' }, { Name: 'Tax', Value: 'excluded' }]);

	response = await app.soap('ecs', 'GetCountryAttributes', { Country: 'JP' }, { platform: 'ctr' });
	assert.equal(response.body.CountryAttribits, '15');
	assert.equal(response.body.CountryAttributes, undefined);

	// Tax free by default (shopdeck layout)
	mockCas(app, [item(77, WUP_TITLE, '1000')]);
	response = await app.soap('ecs', 'GetTaxes', { ...auth(device), Items: '77' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'GetTaxes'), [...HEADER_OK, 'LocationTaxes']);
	assert.deepEqual(childNames(response.xml, 'GetTaxes', 'LocationTaxes'), [
		'TaxLocationId', 'Description', 'ItemTaxes', 'TaxGrandTotal', 'PreTaxGrandTotal', 'AfterTaxGrandTotal', 'DiscountsTotal', 'Currency', 'TaxExcluded'
	]);
	assert.deepEqual(childNames(response.xml, 'GetTaxes', 'ItemTaxes'), ['ItemId', 'TaxCategory', 'TotalTax', 'PreTaxAmount', 'AfterTaxAmount', 'Taxes', 'Discounts']);
	assert.deepEqual(response.body.LocationTaxes.ItemTaxes.Taxes, { TaxType: 'VAT', TaxAmount: '0.00', TaxRate: '0.0' });
	assert.equal(response.body.LocationTaxes.AfterTaxGrandTotal, '1000.00');
	assert.equal(response.body.LocationTaxes.TaxExcluded, 'true');

	// 10 % on top, decimal amounts, nested Items form
	settings.set('ecs.taxRatesByCountry', { US: 10 });
	settings.set('ecs.amountFormat', 'decimal');
	response = await app.soap('ecs', 'GetTaxes', { Items: { ItemId: '77' } });
	assert.equal(response.body.LocationTaxes.Description, 'US');
	assert.equal(response.body.LocationTaxes.ItemTaxes.TotalTax, '1.00');
	assert.equal(response.body.LocationTaxes.PreTaxGrandTotal, '10.00');
	assert.equal(response.body.LocationTaxes.AfterTaxGrandTotal, '11.00');
	assert.equal(response.body.LocationTaxes.ItemTaxes.Taxes.TaxRate, '10.0');

	response = await app.soap('ecs', 'GetTaxLocation', { Country: 'US' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'GetTaxLocation', 'TaxLocations'), ['TaxLocationId', 'Description']);
	assert.deepEqual(response.body.TaxLocations, { TaxLocationId: '71662', Description: 'US' });

	response = await app.soap('ecs', 'GetPurchaseInfo', { ...auth(device), ItemId: '77' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'GetPurchaseInfo'), [...HEADER_OK, 'Balance', 'LocationTaxes']);
	assert.equal(response.body.LocationTaxes.AfterTaxGrandTotal, '11.00');

	response = await app.soap('ecs', 'GetPurchaseInfo', { ItemId: '77' });
	assert.equal(response.body.ErrorCode, '903', 'registered console without its token');
});

// ---- Admin API ---------------------------------------------------------------------------

test('admin API: login required, overview, settings, eCards, balances, transactions, taxes', async t => {
	const app = await startApp(t);
	const { services } = app.app;
	const device = registerDevice(app, 'wup');

	const anonymous = await app.fetch(`${app.config.webui.path}/api/ecs/overview`);
	assert.equal(anonymous.status, 401);

	const admin = await app.admin();

	// Overview
	let result = await admin.get('ecs/overview');
	assert.equal(result.status, 200);
	assert.equal(result.data.platforms.length, 2);
	assert.equal(result.data.platforms[0].serviceUrls.length, 8);
	assert.equal(result.data.platforms.find(entry => entry.platform === 'ctr').countryAttribits, 15);
	assert.equal(result.data.standby.ecs, false);
	assert.equal(result.data.counts.registeredDevices, 1);
	assert.ok(result.data.errors.some(entry => entry.code === 701));

	// Settings
	result = await admin.get('ecs/settings');
	assert.ok(result.data.items.some(entry => entry.key === 'ecs.latestEulaVersion'));
	assert.ok(!result.data.items.some(entry => entry.key === 'ecs.taxRate'), 'taxes have their own endpoint');
	result = await admin.put('ecs/settings', { 'ecs.standbyMode': true, 'ecs.countryAttribits.wup': 13 });
	assert.equal(result.status, 200);
	assert.equal(app.app.settings.get('ecs.standbyMode'), true);
	assert.equal(app.app.settings.get('ecs.countryAttribits.wup'), 13);
	result = await admin.put('ecs/settings', { 'ias.autoRegister': false });
	assert.equal(result.status, 400);
	result = await admin.put('ecs/settings', { 'ecs.latestEulaVersion': 2, 'ecs.amountFormat': 'nope' });
	assert.equal(result.status, 400);
	assert.equal(app.app.settings.get('ecs.latestEulaVersion'), -1, 'nothing saved when one value is invalid');
	const forged = await app.fetch(`${app.config.webui.path}/api/ecs/settings`, {
		method: 'PUT',
		headers: { Cookie: admin.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': 'wrong' },
		body: JSON.stringify({ 'ecs.standbyMode': false })
	});
	assert.equal(forged.status, 403);

	// eCards: validation
	for (const body of [{ type: 'points' }, { type: 'title' }, { type: 'item' }, { type: 'bogus', amount: 1 }, { amount: -5 }, { amount: 100, code: '!!' }, { amount: 100, platform: 'wii' }]) {
		result = await admin.post('ecs/ecards', body);
		assert.equal(result.status, 400, JSON.stringify(body));
	}

	result = await admin.post('ecs/ecards', { code: 'abcd-1234-efgh', amount: 500, currency: 'usd', platform: 'wup', notes: 'for Sam' });
	assert.equal(result.status, 201);
	assert.equal(result.data.code, 'ABCD1234EFGH');
	assert.equal(result.data.currency, 'USD');
	const card = result.data;
	result = await admin.post('ecs/ecards', { code: 'ABCD1234EFGH', amount: 500 });
	assert.equal(result.status, 400);

	result = await admin.post('ecs/ecards/generate', { count: 3, type: 'item', item_id: 12, alphabet: 'alphanumeric', length: 10 });
	assert.equal(result.status, 201);
	assert.equal(result.data.total, 3);
	assert.ok(result.data.items.every(entry => /^[A-Z2-9]{10}$/.test(entry.code)));
	result = await admin.post('ecs/ecards/generate', { count: 0, amount: 1 });
	assert.equal(result.status, 400);
	result = await admin.post('ecs/ecards/generate', { count: 2, type: 'title' });
	assert.equal(result.status, 400);

	result = await admin.get('ecs/ecards', { query: { type: 'item' } });
	assert.equal(result.data.total, 3);
	result = await admin.get('ecs/ecards', { query: { search: 'abcd-1234' } });
	assert.equal(result.data.total, 1);
	result = await admin.get('ecs/ecards', { query: { search: 'Sam' } });
	assert.equal(result.data.items[0].id, card.id);
	result = await admin.get('ecs/ecards', { query: { status: 'weird' } });
	assert.equal(result.status, 400);

	result = await admin.patch(`ecs/ecards/${card.id}`, { status: 'disabled' });
	assert.equal(result.data.state, 'DISABLED');
	let response = await app.soap('ecs', 'CheckECard', { ...auth(device), ECardId: card.code });
	assert.equal(response.body.ErrorCode, '642');
	result = await admin.patch(`ecs/ecards/${card.id}`, { type: 'title' });
	assert.equal(result.status, 400, 'a title card needs a title ID');
	result = await admin.patch(`ecs/ecards/${card.id}`, { status: 'active', max_uses: 2 });
	assert.equal(result.data.usable, true);

	result = await admin.get('ecs/ecards/export', { raw: true });
	assert.equal(result.status, 200);
	assert.match(result.headers.get('content-disposition'), /attachment/);
	assert.match(result.body.toString(), /^code,type,platform/);
	assert.match(result.body.toString(), /ABCD1234EFGH,points,wup,500,USD/);

	result = await admin.get(`ecs/ecards/${card.id}`);
	assert.deepEqual(result.data.transactions, []);
	result = await admin.del(`ecs/ecards/${card.id}`);
	assert.equal(result.status, 200);
	result = await admin.get(`ecs/ecards/${card.id}`);
	assert.equal(result.status, 404);

	// Balances
	result = await admin.get('ecs/balances', { query: { search: DEVICE_IDS.wup.slice(0, 6) } });
	assert.equal(result.data.total, 1);
	assert.equal(result.data.items[0].balance_currency, 'USD');

	result = await admin.post(`ecs/devices/${device.id}/balance`, { delta: 2500, note: 'welcome gift' });
	assert.equal(result.status, 200);
	assert.equal(result.data.balance, 2500);
	assert.equal(result.data.transaction.type, 'ADJUST');
	result = await admin.post(`ecs/devices/${device.id}/balance`, { delta: -9999 });
	assert.equal(result.status, 400);
	result = await admin.post(`ecs/devices/${device.id}/balance`, { delta: 'x' });
	assert.equal(result.status, 400);
	result = await admin.post('ecs/devices/9999/balance', { delta: 1 });
	assert.equal(result.status, 404);
	assert.equal(services.devices.findById(device.id).balance, 2500);

	result = await admin.get('ecs/transactions', { query: { device_ref: device.id } });
	assert.equal(result.data.total, 1);
	assert.equal(result.data.items[0].note, 'welcome gift');
	assert.equal(result.data.items[0].device_id, DEVICE_IDS.wup);
	result = await admin.get('ecs/transactions', { query: { type: 'ECARD' } });
	assert.equal(result.data.total, 0);

	// Taxes
	result = await admin.get('ecs/taxes');
	assert.equal(result.data.settings.taxRate, 0);
	result = await admin.put('ecs/taxes', { taxRate: 150 });
	assert.equal(result.status, 400);
	result = await admin.put('ecs/taxes', { taxRatesByCountry: { germany: 19 } });
	assert.equal(result.status, 400);
	result = await admin.put('ecs/taxes', { taxRate: 20, taxIncluded: true, taxRatesByCountry: { DE: '19' } });
	assert.equal(result.status, 200);
	assert.deepEqual(result.data.settings.taxRatesByCountry, { DE: 19 });
	result = await admin.get('ecs/taxes/preview', { query: { country: 'GB', amount: 1200 } });
	assert.equal(result.status, 200);
	assert.equal(result.data.rate, 20);
	assert.deepEqual(result.data.totals, { pre: 1000, tax: 200, after: 1200 });
	result = await admin.get('ecs/taxes/preview', { query: { country: 'Germany', amount: 1 } });
	assert.equal(result.status, 400);

	// The page module is listed for the web UI
	result = await admin.get('ui/pages');
	assert.ok(result.data.pages.includes('ecs.js'));
	response = await app.fetch(`${app.config.webui.path}/static/pages/ecs.css`);
	assert.equal(response.status, 200);
});
