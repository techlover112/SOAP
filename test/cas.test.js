// CAS (CatalogingSOAP): wire format of every method, filters and paging, error codes, the
// getItem/findItemsForTitle contract and the admin API.

const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, makeTmd, DEVICE_IDS } = require('./helpers');

const GAME = '0005000010101A00';
const DLC = '0005000C10101A00';
const GAME_2 = '0005000010102B00';
const CTR_GAME = '0004000000055D00';

// ---- Local helpers -------------------------------------------------------------------------

/** Names of the direct children of <{action}Response> (or of the first <element>), in order. */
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

const HEADER_OK = ['Version', 'DeviceId', 'MessageId', 'TimeStamp', 'ErrorCode', 'ServiceStandbyMode'];
const HEADER_ERROR = ['Version', 'DeviceId', 'MessageId', 'TimeStamp', 'ErrorCode', 'ErrorMessage', 'ServiceStandbyMode'];

function asArray(value) {
	if (value === undefined || value === null) {
		return [];
	}

	return Array.isArray(value) ? value : [value];
}

/** { name: value } of an Attributes list. */
function attributeMap(entry) {
	return Object.fromEntries(asArray(entry.Attributes).map(attribute => [attribute.Name, attribute.Value === undefined ? '' : attribute.Value]));
}

async function startApp(t) {
	const app = await startTestApp();
	// These tests check the shopdeck-compatible integer amounts; the decimal default is checked below
	app.app.settings.set('ecs.amountFormat', 'integer');
	t.after(() => app.close());

	return app;
}

function addTitle(t, { platform = 'wup', titleId, category = 'title', name = 'Game', version = null, size = null, enabled = 1, productCode = null }) {
	t.app.db.run(`INSERT INTO titles (platform, title_id, category, name, product_code, version, size, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`, [platform, titleId, category, name, productCode, version, size, enabled]);
}

function writeTmd(t, { platform = 'wup', titleId, version = 0, contents, file = 'title.tmd' }) {
	const dir = t.app.titles.ensureTitleDir(platform, titleId);
	const data = makeTmd({ titleId, version, contents });
	fs.writeFileSync(path.join(dir, file), data);

	return data;
}

function registerDevice(t, platform = 'wup', { country = 'US', region = 'USA' } = {}) {
	const { services } = t.app;
	const ctx = { deviceId: DEVICE_IDS[platform], platform, get: () => undefined, memo: (key, fn) => fn() };

	return services.devices.register(services.devices.fromRequest(ctx), { country, region });
}

function item(t, values) {
	return t.app.services.cas.create('items', { platform: 'wup', ...values });
}

// ---- ListItems ------------------------------------------------------------------------------------

test('ListItems: one Items entry per item, element for element as shopdeck', async t => {
	const app = await startApp(t);
	writeTmd(app, { titleId: DLC, version: 48, contents: [{ id: 0, index: 0, size: 10 }] });
	item(app, { title_id: DLC, item_code: 'DLC001', price_amount: '150', currency: 'CREDIT', license_kind: 'SERVICE', limits: [{ Limits: 5, LimitKind: 'CR' }] });
	item(app, { title_id: DLC, item_code: 'DLC002', price_amount: '200', content_indexes: [1, 2], title_included: false, attributes: [{ Name: 'Extra', Value: 'x' }],
		ratings: [{ Name: 'PEGI', Rating: '7', Age: 7, Descriptors: 'none' }] });

	const response = await app.soap('cas', 'ListItems', { Country: 'US', Language: 'en', ListResultOffset: 0, ListResultLimit: 10, TitleId: DLC });

	assert.equal(response.status, 200);
	assert.deepEqual(collapse(childNames(response.xml, 'ListItems')), [...HEADER_OK, 'ListResultTotalSize', 'Items']);
	assert.match(response.xml, /<ListItemsResponse xmlns="urn:cas.wsapi.broadon.com">/);
	assert.equal(response.body.ErrorCode, '0');
	assert.equal(response.body.ServiceStandbyMode, 'false');
	assert.equal(response.body.ListResultTotalSize, '2');

	const items = asArray(response.body.Items);
	assert.equal(items.length, 2);
	assert.deepEqual(childNames(response.xml, 'ListItems', 'Items'), ['TitleId', 'Contents', 'Attributes', 'Attributes', 'Attributes', 'Prices']);
	assert.deepEqual(childNames(response.xml, 'ListItems', 'Prices'), ['ItemId', 'Price', 'Limits', 'LicenseKind']);
	assert.deepEqual(childNames(response.xml, 'ListItems', 'Price'), ['Amount', 'Currency']);

	const [first, second] = items;
	assert.equal(first.TitleId, DLC);
	assert.deepEqual(first.Contents, { TitleIncluded: 'true' });
	assert.deepEqual(asArray(first.Attributes).map(attribute => attribute.Name), ['TitleVersion', 'InitialPurchaseOnly', 'sys.ItemCode']);
	assert.deepEqual(attributeMap(first), { TitleVersion: '48', InitialPurchaseOnly: 'false', 'sys.ItemCode': 'DLC001' });
	assert.deepEqual(first.Prices, { ItemId: '1', Price: { Amount: '150', Currency: 'CREDIT' }, Limits: { Limits: '5', LimitKind: 'CR' }, LicenseKind: 'SERVICE' });

	// Content indexes, extra attributes, ratings; the console's currency when the item has none
	assert.deepEqual(second.Contents, { TitleIncluded: 'false', ContentIndex: ['1', '2'] });
	assert.equal(attributeMap(second).Extra, 'x');
	assert.deepEqual(second.Ratings, { Name: 'PEGI', Rating: '7', Age: '7', Descriptors: 'none' });
	assert.deepEqual(second.Prices.Price, { Amount: '200', Currency: 'USD' });
	assert.equal(second.Prices.Limits, undefined);
	assert.equal(second.Prices.LicenseKind, 'PERMANENT');
});

test('ListItems: sys.ItemCode filter, lenient and strict AttributeFilters, ItemId and country filters', async t => {
	const app = await startApp(t);
	item(app, { title_id: DLC, item_code: 'DLC001' });
	item(app, { title_id: DLC, item_code: 'DLC002' });
	item(app, { title_id: DLC });
	item(app, { title_id: DLC, item_code: 'JP-ONLY', countries: ['JP'] });
	item(app, { title_id: DLC, item_code: 'HIDDEN', visible: false });

	// The 3DS adds TitleType / TitleKind filters (cleaninty cas.py:463-466); items without them still match
	const filters = [{ Name: 'TitleType', Value: 'CTR_TKT' }, { Name: 'TitleKind', Value: 'SERVICE' }, { Name: 'Other', Value: '1' }];
	let response = await app.soap('cas', 'ListItems', { Country: 'US', AttributeFilters: filters, TitleId: DLC });
	assert.equal(response.body.ListResultTotalSize, '3');

	response = await app.soap('cas', 'ListItems', { Country: 'US', AttributeFilters: [...filters, { Name: 'sys.ItemCode', Value: 'DLC002' }], TitleId: DLC });
	assert.equal(response.body.ListResultTotalSize, '1');
	assert.equal(attributeMap(response.body.Items)['sys.ItemCode'], 'DLC002');

	// Items without a code never match a sys.ItemCode filter
	response = await app.soap('cas', 'ListItems', { Country: 'US', AttributeFilters: { Name: 'sys.ItemCode', Value: '' } });
	assert.equal(response.body.ListResultTotalSize, '1');
	assert.equal(attributeMap(response.body.Items)['sys.ItemCode'], undefined);

	// Country-restricted items
	response = await app.soap('cas', 'ListItems', { Country: 'JP' });
	assert.equal(response.body.ListResultTotalSize, '4');
	response = await app.soap('cas', 'ListItems', {});
	assert.equal(response.body.ListResultTotalSize, '3', 'unknown country: only unrestricted items');

	// ItemId filter (format inferred)
	response = await app.soap('cas', 'ListItems', { Country: 'US', ItemId: ['1', '3'] });
	assert.deepEqual(asArray(response.body.Items).map(entry => entry.Prices.ItemId), ['1', '3']);

	// Strict filters exclude items that do not have the attribute
	app.app.settings.set('cas.strictAttributeFilters', true);
	response = await app.soap('cas', 'ListItems', { Country: 'US', AttributeFilters: filters });
	assert.equal(response.body.ListResultTotalSize, '0');
	response = await app.soap('cas', 'ListItems', { Country: 'US', AttributeFilters: { Name: 'InitialPurchaseOnly', Value: 'false' } });
	assert.equal(response.body.ListResultTotalSize, '3');
});

test('listings page with ListResultOffset / ListResultLimit and report the total', async t => {
	const app = await startApp(t);

	for (let i = 0; i < 7; i++) {
		item(app, { title_id: DLC, item_code: `C${i}`, sort: i });
	}

	let response = await app.soap('cas', 'ListItems', { ListResultOffset: 2, ListResultLimit: 3 });
	assert.equal(response.body.ListResultTotalSize, '7');
	assert.deepEqual(asArray(response.body.Items).map(entry => attributeMap(entry)['sys.ItemCode']), ['C2', 'C3', 'C4']);

	response = await app.soap('cas', 'ListItems', { ListResultOffset: 6, ListResultLimit: 3 });
	assert.deepEqual(asArray(response.body.Items).map(entry => attributeMap(entry)['sys.ItemCode']), ['C6']);

	// 0 = no limit (up to cas.maxListResults)
	response = await app.soap('cas', 'ListItems', { ListResultOffset: 0, ListResultLimit: 0 });
	assert.equal(asArray(response.body.Items).length, 7);

	app.app.settings.set('cas.maxListResults', 2);
	response = await app.soap('cas', 'ListItems', { ListResultLimit: 50 });
	assert.equal(asArray(response.body.Items).length, 2);
	assert.equal(response.body.ListResultTotalSize, '7');
});

// ---- ListTitles / ListTitlesEx --------------------------------------------------------------------

test('ListTitlesEx / ListTitles: titles from the title database and items, MaxUserFileSize and Version', async t => {
	const app = await startApp(t);
	addTitle(app, { titleId: GAME, name: 'Game', version: 32, size: 123456 });
	addTitle(app, { titleId: GAME_2, name: 'Other' });
	addTitle(app, { titleId: '0005000010103C00', name: 'Disabled', enabled: 0 });
	writeTmd(app, { titleId: GAME_2, version: 16, contents: [{ id: 0, index: 0, size: 1000 }, { id: 1, index: 1, size: 24 }] });
	item(app, { title_id: GAME, price_amount: '999', limits: [{ Limits: 1, LimitKind: 'PR' }] });
	item(app, { title_id: DLC, price_amount: '100' });
	app.app.services.cas.create('titleAttributes', { platform: 'wup', title_id: GAME, attributes: [{ Name: 'Genre', Value: 'Puzzle' }, { Name: 'Version', Value: '33' }],
		ratings: [{ Name: 'ESRB', Rating: 'E', Age: 6 }] });

	for (const action of ['ListTitlesEx', 'ListTitles']) {
		const response = await app.soap('cas', action, { Country: 'US', ListResultOffset: 0, ListResultLimit: 10 });

		assert.equal(response.body.ErrorCode, '0');
		assert.deepEqual(collapse(childNames(response.xml, action)), [...HEADER_OK, 'ListResultTotalSize', 'Titles']);
		assert.equal(response.body.ListResultTotalSize, '3');

		const titles = asArray(response.body.Titles);
		assert.deepEqual(titles.map(title => title.TitleId), [GAME, GAME_2, DLC]);
		assert.deepEqual(childNames(response.xml, action, 'Titles'), ['TitleId', 'Attributes', 'Attributes', 'Attributes', 'Ratings', 'Prices']);

		// Order of shopdeck's listTitlesEx.xml; a title attribute with the same name replaces Version
		assert.deepEqual(asArray(titles[0].Attributes).map(attribute => attribute.Name), ['MaxUserFileSize', 'Version', 'Genre']);
		assert.deepEqual(attributeMap(titles[0]), { MaxUserFileSize: '123456', Version: '33', Genre: 'Puzzle' });
		assert.deepEqual(titles[0].Ratings, { Name: 'ESRB', Rating: 'E', Age: '6', Descriptors: '' });
		assert.deepEqual(titles[0].Prices, { ItemId: '1', Price: { Amount: '999', Currency: 'USD' }, Limits: { Limits: '1', LimitKind: 'PR' }, LicenseKind: 'PERMANENT' });

		// Version and size from the TMD on disk when the title database has none
		assert.deepEqual(attributeMap(titles[1]), { MaxUserFileSize: '1024', Version: '16' });
		assert.equal(titles[1].Prices, undefined);
		assert.deepEqual(attributeMap(titles[2]), { MaxUserFileSize: '0', Version: '0' });
	}

	// TitleId filter, AttributeFiltersEx and OrderByAttribute
	let response = await app.soap('cas', 'ListTitlesEx', { TitleId: [GAME_2, DLC] });
	assert.deepEqual(asArray(response.body.Titles).map(title => title.TitleId), [GAME_2, DLC]);

	response = await app.soap('cas', 'ListTitlesEx', {
		AttributeFiltersEx: { FilterType: 'GT', DataType: 'INT', Name: 'Version', Value: '10' },
		OrderByAttribute: { OrderByType: 'DESC', DataType: 'INT', Name: 'Version' }
	});
	assert.deepEqual(asArray(response.body.Titles).map(title => title.TitleId), [GAME, GAME_2]);

	response = await app.soap('cas', 'ListTitlesEx', { AttributeFiltersEx: { FilterType: 'EQ', DataType: 'STRING', Name: 'Genre', Value: ['Racing', 'Puzzle'] } });
	assert.deepEqual(asArray(response.body.Titles).map(title => title.TitleId), [GAME, GAME_2, DLC], 'titles without Genre pass (lenient)');

	response = await app.soap('cas', 'ListTitlesEx', { OrderByAttribute: { OrderByType: 'ASC', DataType: 'INT', Name: 'MaxUserFileSize' } });
	assert.deepEqual(asArray(response.body.Titles).map(title => title.TitleId), [DLC, GAME_2, GAME]);

	// The other platform has its own catalogue
	response = await app.soap('cas', 'ListTitlesEx', {}, { platform: 'ctr' });
	assert.equal(response.body.ListResultTotalSize, '0');
});

// ---- Content sets and groups ------------------------------------------------------------------------

test('ListContentSetsEx / ListContentSets and ListContentSetGroups', async t => {
	const app = await startApp(t);
	const cas = app.app.services.cas;
	const dlc = item(app, { title_id: DLC, price_amount: '300' });
	const set1 = cas.create('contentSets', { platform: 'wup', title_id: DLC, name: 'Pack A', content_indexes: [1, 2], item_ids: [dlc.item_id], attributes: [{ Name: 'Pack', Value: 'A' }] });
	const set2 = cas.create('contentSets', { platform: 'wup', title_id: GAME, name: 'Base', title_included: true, ratings: [{ Name: 'CERO', Rating: 'A', Age: 0 }] });
	cas.create('contentSets', { platform: 'wup', title_id: GAME, name: 'Hidden', visible: false });
	cas.create('groups', { platform: 'wup', name: 'Season pass', content_set_ids: [set1.id, set2.id] });
	cas.create('groups', { platform: 'wup', name: 'Seasonal', title_id: GAME_2, size: 9 });
	cas.create('groups', { platform: 'wup', name: 'Other', content_set_ids: [set2.id] });

	for (const action of ['ListContentSetsEx', 'ListContentSets']) {
		const response = await app.soap('cas', action, { ListResultOffset: 0, ListResultLimit: 10 });

		assert.deepEqual(collapse(childNames(response.xml, action)), [...HEADER_OK, 'ListResultTotalSize', 'Contents']);
		assert.equal(response.body.ListResultTotalSize, '2');

		const [first, second] = asArray(response.body.Contents);
		assert.deepEqual(childNames(response.xml, action, 'Contents'), ['TitleId', 'Contents', 'Attributes', 'Prices']);
		assert.equal(first.TitleId, DLC);
		assert.deepEqual(first.Contents, { TitleIncluded: 'false', ContentIndex: ['1', '2'] });
		assert.deepEqual(first.Attributes, { Name: 'Pack', Value: 'A' });
		assert.equal(first.Prices.ItemId, String(dlc.item_id));
		assert.deepEqual(second.Contents, { TitleIncluded: 'true' });
		assert.deepEqual(second.Ratings, { Name: 'CERO', Rating: 'A', Age: '0', Descriptors: '' });
	}

	let response = await app.soap('cas', 'ListContentSetsEx', { AttributeFilters: { Name: 'Pack', Value: 'B' } });
	assert.equal(response.body.ListResultTotalSize, '1', 'only the set with Pack=A is excluded');

	response = await app.soap('cas', 'ListContentSetGroups', { ListResultOffset: 0, ListResultLimit: 10, GroupFilter: { Name: '', Len: 0 } });
	assert.deepEqual(collapse(childNames(response.xml, 'ListContentSetGroups')), [...HEADER_OK, 'ListResultTotalSize', 'AttributeGroups']);
	assert.deepEqual(childNames(response.xml, 'ListContentSetGroups', 'AttributeGroups'), ['Name', 'Size']);
	assert.deepEqual(asArray(response.body.AttributeGroups), [{ Name: 'Other', Size: '1' }, { Name: 'Season pass', Size: '2' }, { Name: 'Seasonal', Size: '9' }]);

	// GroupFilter: name prefix (first Len characters); TitleId: the group's title or its sets' titles
	response = await app.soap('cas', 'ListContentSetGroups', { GroupFilter: { Name: 'Seasonxyz', Len: 6 } });
	assert.deepEqual(asArray(response.body.AttributeGroups).map(group => group.Name), ['Season pass', 'Seasonal']);
	response = await app.soap('cas', 'ListContentSetGroups', { TitleId: GAME_2 });
	assert.deepEqual(asArray(response.body.AttributeGroups).map(group => group.Name), ['Seasonal']);
	response = await app.soap('cas', 'ListContentSetGroups', { TitleId: DLC, ListResultLimit: 1 });
	assert.equal(response.body.ListResultTotalSize, '1');
	assert.deepEqual(response.body.AttributeGroups, { Name: 'Season pass', Size: '2' });
});

// ---- eCards -----------------------------------------------------------------------------------------------

test('ListECardItems / ListECardItemPricings by eCard type code and by eCard code', async t => {
	const app = await startApp(t);
	const cas = app.app.services.cas;
	const first = item(app, { title_id: DLC, item_code: 'A', price_amount: '500', limits: [{ Limits: 1, LimitKind: 'PR' }] });
	const second = item(app, { title_id: DLC, item_code: 'B', price_amount: '700' });
	const game = item(app, { title_id: GAME, price_amount: '2000' });
	cas.create('ecardItems', { ecard_type: 'POINTS1000', platform: 'wup', item_id: first.item_id });
	cas.create('ecardItems', { ecard_type: 'POINTS1000', item_ref: second.id, sort: 1 });
	cas.create('ecardPricings', { ecard_type: 'POINTS1000', platform: 'wup', item_id: first.item_id, price_amount: '0', currency: 'POINTS', license_kind: 'SERVICE' });

	let response = await app.soap('cas', 'ListECardItems', { ListResultOffset: 0, ListResultLimit: 10, ECardIdentifier: 'POINTS1000', ECardIdentifierKind: 'ECardTypeCode' });
	assert.deepEqual(collapse(childNames(response.xml, 'ListECardItems')), [...HEADER_OK, 'ListResultTotalSize', 'Items']);
	assert.equal(response.body.ListResultTotalSize, '2');
	const [paid, regular] = asArray(response.body.Items);
	assert.deepEqual(paid.Prices, { ItemId: String(first.item_id), Price: { Amount: '0', Currency: 'POINTS' }, Limits: { Limits: '1', LimitKind: 'PR' }, LicenseKind: 'SERVICE' });
	assert.deepEqual(regular.Prices.Price, { Amount: '700', Currency: 'USD' });

	response = await app.soap('cas', 'ListECardItemPricings', { ECardIdentifier: 'POINTS1000', ECardIdentifierKind: 'ECardTypeCode' });
	assert.deepEqual(collapse(childNames(response.xml, 'ListECardItemPricings')), [...HEADER_OK, 'ListResultTotalSize', 'ItemPricings']);
	assert.deepEqual(childNames(response.xml, 'ListECardItemPricings', 'ItemPricings'), ['ItemId', 'Price', 'Limits', 'LicenseKind']);
	assert.equal(response.body.ListResultTotalSize, '1');
	assert.deepEqual(response.body.ItemPricings.Price, { Amount: '0', Currency: 'POINTS' });

	response = await app.soap('cas', 'ListECardItems', { ECardIdentifier: 'UNKNOWN' });
	assert.equal(response.body.ErrorCode, '0');
	assert.equal(response.body.ListResultTotalSize, '0');

	// A code from the ECS eCard library (any other identifier kind): a title card lists that title's items
	const ecs = app.app.services.ecs;
	const card = ecs.createECard({ code: 'TITLECARD0001', type: 'title', title_id: GAME, platform: 'wup' });
	response = await app.soap('cas', 'ListECardItems', { ECardIdentifier: card.code, ECardIdentifierKind: 'ECardNumber' });
	assert.equal(response.body.ListResultTotalSize, '1');
	assert.equal(response.body.Items.Prices.ItemId, String(game.item_id));
	assert.equal(response.body.Items.Prices.Price.Amount, '0', 'paid by the card');

	// ... including items sold only in the console's country
	item(app, { title_id: GAME, price_amount: '2500', countries: ['US'] });
	response = await app.soap('cas', 'ListECardItems', { Country: 'US', ECardIdentifier: card.code, ECardIdentifierKind: 'ECardNumber' });
	assert.equal(response.body.ListResultTotalSize, '2');
	response = await app.soap('cas', 'ListECardItems', { Country: 'JP', ECardIdentifier: card.code, ECardIdentifierKind: 'ECardNumber' });
	assert.equal(response.body.ListResultTotalSize, '1');

	// ListECardItemPricings for a card: the card's items at price 0
	response = await app.soap('cas', 'ListECardItemPricings', { Country: 'US', ECardIdentifier: card.code, ECardIdentifierKind: 'ECardNumber' });
	assert.equal(response.body.ListResultTotalSize, '2');
	assert.deepEqual(asArray(response.body.ItemPricings).map(pricing => pricing.Price.Amount), ['0', '0']);
});

// ---- Funds, points, messages, countries ------------------------------------------------------------

test('ListCashReplenishAmounts: configured amounts per currency/country, ECS fallback, limits', async t => {
	const app = await startApp(t);
	const cas = app.app.services.cas;

	// Nothing configured: ECS's free top-up amounts
	let response = await app.soap('cas', 'ListCashReplenishAmounts', { Country: 'US' });
	assert.deepEqual(childNames(response.xml, 'ListCashReplenishAmounts'), [...HEADER_OK, 'Currency', 'MinCash', 'MaxCashBalance', 'ListAmounts', 'ListAmounts', 'ListAmounts']);
	assert.equal(response.body.Currency, 'USD');
	assert.equal(response.body.MinCash, '1000');
	assert.equal(response.body.MaxCashBalance, '25000');
	assert.deepEqual(response.body.ListAmounts, ['1000', '2000', '5000']);

	cas.create('replenishAmounts', { currency: 'EUR', amount: 1500 });
	cas.create('replenishAmounts', { currency: 'EUR', amount: 3000 });
	cas.create('replenishAmounts', { currency: 'EUR', amount: 2500, country: 'FR' });
	cas.create('replenishAmounts', { currency: 'USD', amount: 9999, platform: 'ctr' });
	app.app.settings.set('ecs.maxBalance', 30000);
	app.app.settings.set('ecs.amountFormat', 'decimal');

	response = await app.soap('cas', 'ListCashReplenishAmounts', { Country: 'DE' });
	assert.equal(response.body.Currency, 'EUR');
	assert.deepEqual(response.body.ListAmounts, ['15.00', '30.00']);
	assert.equal(response.body.MinCash, '15.00');
	assert.equal(response.body.MaxCashBalance, '300.00');

	response = await app.soap('cas', 'ListCashReplenishAmounts', { Country: 'FR' });
	assert.equal(response.body.ListAmounts, '25.00', 'country rows replace the others');

	// Configured, but nothing for this currency on this platform
	response = await app.soap('cas', 'ListCashReplenishAmounts', { Country: 'US' });
	assert.equal(response.body.ListAmounts, undefined);
	assert.equal(response.body.MinCash, '0.00');
});

test('ListPointsPricings, GetMessages, GetCountryMigrateAttributes, GetCountryAttributes', async t => {
	const app = await startApp(t);
	const cas = app.app.services.cas;

	cas.create('pointsPricings', { item_id: 9001, points: 1000, price_amount: '1000', currency: 'USD' });
	cas.create('pointsPricings', { item_id: 9002, points: 2000, price_amount: '2000' });
	cas.create('pointsPricings', { item_id: 9003, points: 1000, price_amount: '1500', country: 'CA', currency: 'CAD' });

	let response = await app.soap('cas', 'ListPointsPricings', { Country: 'US' });
	assert.deepEqual(collapse(childNames(response.xml, 'ListPointsPricings')), [...HEADER_OK, 'ListResultTotalSize', 'PointsPricings']);
	assert.deepEqual(childNames(response.xml, 'ListPointsPricings', 'PointsPricings'), ['ItemId', 'Points', 'Price', 'LicenseKind']);
	assert.deepEqual(asArray(response.body.PointsPricings), [
		{ ItemId: '9001', Points: '1000', Price: { Amount: '1000', Currency: 'USD' }, LicenseKind: 'SERVICE' },
		{ ItemId: '9002', Points: '2000', Price: { Amount: '2000', Currency: 'USD' }, LicenseKind: 'SERVICE' }
	]);
	response = await app.soap('cas', 'ListPointsPricings', { Country: 'CA' });
	assert.equal(response.body.ListResultTotalSize, '1');
	assert.equal(response.body.PointsPricings.ItemId, '9003');

	// GetMessages: 1719 without messages, then filtered by platform, language, country and dates
	response = await app.soap('cas', 'GetMessages', { Country: 'US', Language: 'en' });
	assert.equal(response.body.ErrorCode, '1719');
	assert.equal(response.body.ErrorMessage, 'No messages found');
	assert.deepEqual(childNames(response.xml, 'GetMessages'), HEADER_ERROR);

	const now = Date.now();
	const welcome = cas.create('messages', { text: 'Welcome!', type: 'NEWS', starts_at: now - 1000 });
	cas.create('messages', { text: 'Bonjour', language: 'fr' });
	cas.create('messages', { text: 'Only 3DS', platform: 'ctr' });
	cas.create('messages', { text: 'Expired', ends_at: now - 1000 });
	cas.create('messages', { text: 'Disabled', enabled: false });
	cas.create('messages', { text: 'Canada', country: 'CA', type: 'INFO' });

	response = await app.soap('cas', 'GetMessages', { Country: 'US', Language: 'en' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(collapse(childNames(response.xml, 'GetMessages')), [...HEADER_OK, 'Messages']);
	assert.deepEqual(childNames(response.xml, 'GetMessages', 'Messages'), ['MessageId', 'Type', 'Text', 'StartDate']);
	assert.deepEqual(response.body.Messages, { MessageId: String(welcome.id), Type: 'NEWS', Text: 'Welcome!', StartDate: String(now - 1000) });

	response = await app.soap('cas', 'GetMessages', { Country: 'CA', Language: 'fr' });
	assert.deepEqual(asArray(response.body.Messages).map(message => message.Text), ['Welcome!', 'Bonjour', 'Canada']);
	response = await app.soap('cas', 'GetMessages', { Country: 'CA', Language: 'fr', MessageType: 'INFO' });
	assert.deepEqual(asArray(response.body.Messages).map(message => message.Text), ['Bonjour', 'Canada']);

	// GetCountryMigrateAttributes: settings, '*' row, country row
	response = await app.soap('cas', 'GetCountryMigrateAttributes', { Country: 'US' });
	assert.deepEqual(childNames(response.xml, 'GetCountryMigrateAttributes'), [...HEADER_OK, 'EnableMigrateTitle', 'EnableMigrateAccount']);
	assert.equal(response.body.EnableMigrateTitle, 'true');
	assert.equal(response.body.EnableMigrateAccount, 'true');

	cas.create('migrateAttributes', { country: '*', enable_migrate_title: false, enable_migrate_account: true });
	cas.create('migrateAttributes', { country: 'JP', enable_migrate_title: true, enable_migrate_account: false, attributes: { Note: 'x' } });
	response = await app.soap('cas', 'GetCountryMigrateAttributes', { Country: 'US' });
	assert.equal(response.body.EnableMigrateTitle, 'false');
	assert.equal(response.body.EnableMigrateAccount, 'true');
	response = await app.soap('cas', 'GetCountryMigrateAttributes', { Country: 'JP' });
	assert.deepEqual(childNames(response.xml, 'GetCountryMigrateAttributes'), [...HEADER_OK, 'EnableMigrateTitle', 'EnableMigrateAccount', 'Attributes']);
	assert.equal(response.body.EnableMigrateAccount, 'false');
	assert.deepEqual(response.body.Attributes, { Name: 'Note', Value: 'x' });

	// GetCountryAttributes (sent to CAS by cleaninty): CountryAttribits + CountryAttributes
	app.app.settings.set('shop.countries', [{ code: 'US', attributes: [{ Name: 'TaxRegion', Value: 'NA' }] }]);
	response = await app.soap('cas', 'GetCountryAttributes', { Country: 'US' });
	assert.deepEqual(childNames(response.xml, 'GetCountryAttributes'), [...HEADER_OK, 'CountryAttribits', 'CountryAttributes']);
	assert.equal(response.body.CountryAttribits, '12');
	assert.deepEqual(response.body.CountryAttributes, { Name: 'TaxRegion', Value: 'NA' });
	response = await app.soap('cas', 'GetCountryAttributes', { Country: 'DE' }, { platform: 'ctr' });
	assert.equal(response.body.CountryAttribits, '15');
});

// ---- GetContentSizes --------------------------------------------------------------------------------

test('GetContentSizes: sizes from the TMD on disk, ApplicationId / TIN rules', async t => {
	const app = await startApp(t);
	const contents = [{ id: 0, index: 0, size: 0x8000 }, { id: 0x1A, index: 1, size: 123456789 }, { id: 0x1B, index: 5, size: 42 }];
	const tmd = writeTmd(app, { titleId: GAME, version: 32, contents });
	writeTmd(app, { titleId: GAME, version: 16, contents: [{ id: 0, index: 0, size: 1 }], file: 'tmd.16' });

	let response = await app.soap('cas', 'GetContentSizes', { TitleId: GAME, TitleVersion: 32, ContentIndex: '0,1,5' });
	assert.equal(response.body.ErrorCode, '0');
	assert.deepEqual(childNames(response.xml, 'GetContentSizes'), [...HEADER_OK, 'ContentSize', 'ContentSize', 'ContentSize', 'TMDSize', 'MaxContentIndex']);
	assert.deepEqual(response.body.ContentSize, ['00000000,0,32768', '0000001a,1,123456789', '0000001b,5,42']);
	assert.equal(response.body.TMDSize, String(tmd.length));
	assert.equal(response.body.MaxContentIndex, '5');

	// Several ContentIndex elements (at most 100 indexes each); unknown indexes are skipped
	response = await app.soap('cas', 'GetContentSizes', { TitleId: GAME.toLowerCase(), ContentIndex: ['5', '1,9'] });
	assert.deepEqual(response.body.ContentSize, ['0000001b,5,42', '0000001a,1,123456789']);

	// No index: all of them; a specific version uses tmd.<version>
	response = await app.soap('cas', 'GetContentSizes', { TitleId: GAME, TitleVersion: 16 });
	assert.equal(response.body.ContentSize, '00000000,0,1');
	assert.equal(response.body.MaxContentIndex, '0');

	// Errors: 1702 for a bad or unknown title, 1736 for a bad index
	response = await app.soap('cas', 'GetContentSizes', { TitleId: 'nope' });
	assert.equal(response.body.ErrorCode, '1702');
	assert.equal(response.body.ErrorMessage, 'Invalid title ID: Error parsing title `nope`');
	response = await app.soap('cas', 'GetContentSizes', {});
	assert.equal(response.body.ErrorCode, '1702');
	response = await app.soap('cas', 'GetContentSizes', { TitleId: GAME_2 });
	assert.equal(response.body.ErrorCode, '1702');
	response = await app.soap('cas', 'GetContentSizes', { TitleId: GAME, ContentIndex: '1,x' });
	assert.equal(response.body.ErrorCode, '1736');

	// ApplicationId / TIN only when cas.requireApplicationId is on
	app.app.settings.set('cas.requireApplicationId', true);
	response = await app.soap('cas', 'GetContentSizes', { TitleId: GAME });
	assert.equal(response.body.ErrorCode, '1703');
	assert.equal(response.body.ErrorMessage, 'Application Id is required: Missing applicationId');
	response = await app.soap('cas', 'GetContentSizes', { ApplicationId: '0004013000002c02', TitleId: GAME });
	assert.equal(response.body.ErrorCode, '1711');
	assert.equal(response.body.ErrorMessage, 'TIN is required: Missing TIN');
	response = await app.soap('cas', 'GetContentSizes', { ApplicationId: 'xyz', TIN: '1234', TitleId: GAME });
	assert.equal(response.body.ErrorCode, '1704');
	response = await app.soap('cas', 'GetContentSizes', { ApplicationId: '0004013000002c02', TIN: 'abc', TitleId: GAME });
	assert.equal(response.body.ErrorCode, '1712');
	response = await app.soap('cas', 'GetContentSizes', { ApplicationId: '0004013000002c02', TIN: '1234', TitleId: GAME });
	assert.equal(response.body.ErrorCode, '0');

	app.app.settings.set('cas.applicationTins', { '0004013000002C02': '1234' });
	response = await app.soap('cas', 'GetContentSizes', { ApplicationId: '0004013000002c02', TIN: '9999', TitleId: GAME });
	assert.equal(response.body.ErrorCode, '1710');
	response = await app.soap('cas', 'GetContentSizes', { ApplicationId: '0004013000002c02', TIN: '1234', TitleId: GAME });
	assert.equal(response.body.ErrorCode, '0');
});

// ---- Errors shared by every method ------------------------------------------------------------------

test('shared errors: 1702, 1706, 1720, 1722, 1735, 1736 and account checks', async t => {
	const app = await startApp(t);

	let response = await app.soap('cas', 'ListItems', { TitleId: '12345' });
	assert.equal(response.body.ErrorCode, '1702');
	assert.equal(response.body.ErrorMessage, 'Invalid title ID: Error parsing title `12345`');
	assert.deepEqual(childNames(response.xml, 'ListItems'), HEADER_ERROR);

	response = await app.soap('cas', 'ListTitlesEx', { ListResultLimit: -1 });
	assert.equal(response.body.ErrorCode, '1736');
	assert.equal(response.body.ErrorMessage, 'Invalid Parameter: Invalid Parameter - ListResultLimit cannot be negative');
	response = await app.soap('cas', 'ListContentSetGroups', { ListResultOffset: -5 });
	assert.equal(response.body.ErrorCode, '1736');
	assert.equal(response.body.ErrorMessage, 'Invalid Parameter: Invalid Parameter - ListResultOffset cannot be negative');
	response = await app.soap('cas', 'ListItems', { ListResultOffset: 'abc' });
	assert.equal(response.body.ErrorCode, '1736');

	response = await app.soap('cas', 'ListTitlesEx', { AttributeFiltersEx: { FilterType: 'EQ', DataType: 'STRING', Name: 'Version' } });
	assert.equal(response.body.ErrorCode, '1720');

	response = await app.soap('cas', 'ListECardItems', { ECardIdentifierKind: 'ECardTypeCode' });
	assert.equal(response.body.ErrorCode, '1735');
	assert.equal(response.body.ErrorMessage, 'Invalid ecard type: ECardIdentifier is not specified');

	response = await app.soap('cas', 'ListItems', { DeviceId: '' });
	assert.equal(response.body.ErrorCode, '1722');
	assert.equal(response.body.ErrorMessage, 'Device id is required.');

	response = await app.soap('cas', 'ListItems', { Country: 'USA' });
	assert.equal(response.body.ErrorCode, '1706');

	// CAS needs no account, but a registered console with a wrong AccountId / token gets 902 / 903
	const device = registerDevice(app);
	response = await app.soap('cas', 'ListItems', { DeviceToken: `WT-${device.device_token_md5}`, AccountId: device.account_id });
	assert.equal(response.body.ErrorCode, '0');
	response = await app.soap('cas', 'ListItems', {});
	assert.equal(response.body.ErrorCode, '0', 'no token: allowed');
	response = await app.soap('cas', 'ListItems', { DeviceToken: 'WT-0000', AccountId: device.account_id });
	assert.equal(response.body.ErrorCode, '903');
	response = await app.soap('cas', 'ListItems', { DeviceToken: `ST-${device.device_token}`, AccountId: '1' });
	assert.equal(response.body.ErrorCode, '902');

	// The request log shows the account; CAS requests never create device rows
	const logged = app.app.db.get('SELECT account_id FROM soap_log WHERE service = \'cas\' AND error_code = 0 ORDER BY id DESC LIMIT 1');
	assert.equal(logged.account_id, device.account_id);
	await app.soap('cas', 'ListItems', {}, { platform: 'ctr' });
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM devices').count, 1);

	// Standby mode reaches CAS responses
	app.app.settings.set('cas.standbyMode', true);
	response = await app.soap('cas', 'GetCountryMigrateAttributes', {});
	assert.equal(response.body.ServiceStandbyMode, 'true');
});

// ---- Cross-area contract ----------------------------------------------------------------------------

test('getItem / findItemsForTitle contract, and ECS prices purchases with it', async t => {
	const app = await startApp(t);
	const cas = app.app.services.cas;
	const hidden = item(app, { title_id: GAME, item_id: 50, name: 'Old', price_amount: '100', visible: false, sort: -5 });
	const shown = item(app, { title_id: GAME, item_id: 60, name: 'Game', item_code: 'G1', price_amount: '1999', currency: 'USD', license_kind: 'PERMANENT', limits: [{ Limits: 2, LimitKind: 'tr' }] });

	const result = cas.getItem('wup', 60);
	assert.equal(result.item_id, 60);
	assert.equal(result.platform, 'wup');
	assert.equal(result.title_id, GAME);
	assert.equal(result.item_code, 'G1');
	assert.equal(result.name, 'Game');
	assert.equal(result.license_kind, 'PERMANENT');
	assert.equal(result.price_amount, '1999');
	assert.equal(result.currency, 'USD');
	assert.deepEqual(result.limits, [{ Limits: 2, LimitKind: 'TR' }]);
	assert.deepEqual(cas.getItem('wup', '60'), result);
	assert.equal(cas.getItem('ctr', 60), null);
	assert.equal(cas.getItem('wup', 61), null);
	assert.equal(cas.getItem('wup', 'abc'), null);
	assert.equal(cas.getItem('wup', 50).visible, false, 'hidden items are still found by ID');

	assert.deepEqual(cas.findItemsForTitle('wup', GAME.toLowerCase()).map(entry => entry.item_id), [shown.item_id, hidden.item_id]);
	assert.deepEqual(cas.findItemsForTitle('wup', GAME_2), []);
	assert.deepEqual(cas.findItemsForTitle('wup', 'bad'), []);

	// ECS uses the real CAS service for prices
	const price = app.app.services.ecs.priceFor('wup', { titleId: GAME });
	assert.equal(price.amount, 1999);
	assert.equal(price.item.item_id, 60);
	assert.equal(app.app.services.ecs.priceFor('wup', { itemId: 50 }).amount, 100);
});

// ---- Admin API ----------------------------------------------------------------------------------------------

test('admin API requires a session and the CSRF token', async t => {
	const app = await startApp(t);

	assert.equal((await app.fetch('/admin/api/cas/items')).status, 401);
	assert.equal((await app.fetch('/admin/api/cas/overview')).status, 401);
	assert.equal((await app.fetch('/admin/api/cas/preview?action=ListItems')).status, 401);

	const admin = await app.admin();
	const noCsrf = await app.fetch('/admin/api/cas/items', {
		method: 'POST',
		headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' },
		body: JSON.stringify({ platform: 'wup', title_id: GAME })
	});
	assert.equal(noCsrf.status, 403);
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM cas_items').count, 0);
});

test('admin API: items CRUD and validation', async t => {
	const app = await startApp(t);
	const admin = await app.admin();

	let result = await admin.post('cas/items', {
		platform: 'wup', title_id: GAME.toLowerCase(), name: 'Game', price_amount: '10.50', currency: 'eur',
		limits: [{ limits: 3, kind: 'pr' }], attributes: { Color: 'Red' }, content_indexes: '3, 1, 1', countries: 'us, ca'
	});
	assert.equal(result.status, 201);
	const created = result.data;
	assert.equal(created.item_id, 1);
	assert.equal(created.title_id, GAME);
	assert.equal(created.currency, 'EUR');
	assert.deepEqual(created.limits, [{ Limits: 3, LimitKind: 'PR' }]);
	assert.deepEqual(created.attributes, [{ Name: 'Color', Value: 'Red' }]);
	assert.deepEqual(created.content_indexes, [1, 3]);
	assert.deepEqual(created.countries, ['US', 'CA']);
	assert.equal(created.visible, true);

	result = await admin.post('cas/items', { platform: 'wup', title_id: DLC, item_id: 77 });
	assert.equal(result.status, 201);
	result = await admin.post('cas/items', { platform: 'wup', title_id: DLC });
	assert.equal(result.data.item_id, 78, 'next free ItemId');

	// Validation
	const invalid = [
		[{ platform: 'wup' }, /title_id is required/],
		[{ platform: 'wii', title_id: GAME }, /platform must be wup or ctr/],
		[{ platform: 'wup', title_id: 'xyz' }, /title_id must be 16 hex digits/],
		[{ platform: 'wup', title_id: CTR_GAME }, /3DS title/],
		[{ platform: 'wup', title_id: GAME, item_id: 77 }, /already used/],
		[{ platform: 'wup', title_id: GAME, item_id: -1 }, /item_id must be between/],
		[{ platform: 'wup', title_id: GAME, price_amount: '-5' }, /price_amount/],
		[{ platform: 'wup', title_id: GAME, license_kind: 'FOREVER' }, /license_kind must be one of/],
		[{ platform: 'wup', title_id: GAME, limits: [{ Limits: 1, LimitKind: 'TOOLONG' }] }, /LimitKind/],
		[{ platform: 'wup', title_id: GAME, limits: '{bad json' }, /not valid JSON/],
		[{ platform: 'wup', title_id: GAME, attributes: [{ Name: 'has space', Value: 'x' }] }, /Name must be/],
		[{ platform: 'wup', title_id: GAME, ratings: [{ Rating: 'E' }] }, /Name is required/],
		[{ platform: 'wup', title_id: GAME, content_indexes: [70000] }, /between 0 and 65535/],
		[{ platform: 'wup', title_id: GAME, countries: ['USA'] }, /2-letter country code/],
		[{ platform: 'wup', title_id: GAME, item_code: 'has space' }, /item_code/],
		[[{ platform: 'wup', title_id: GAME }], /JSON object/],
		// express.json (strict) refuses a bare JSON string before the API sees it
		['not an object', /not valid JSON/]
	];

	for (const [body, pattern] of invalid) {
		result = await admin.post('cas/items', body);
		assert.ok([400, 409].includes(result.status), `${JSON.stringify(body)} -> ${result.status}`);
		assert.match(result.data.error, pattern);
	}

	// Read, filter, search, update, delete
	result = await admin.get(`cas/items/${created.id}`);
	assert.equal(result.data.name, 'Game');
	result = await admin.get('cas/items', { query: { platform: 'wup', search: 'gam' } });
	assert.equal(result.data.total, 1);
	result = await admin.get('cas/items', { query: { title_id: DLC.toLowerCase() } });
	assert.equal(result.data.total, 2);
	result = await admin.get('cas/items', { query: { platform: 'nope' } });
	assert.equal(result.status, 400);

	result = await admin.patch(`cas/items/${created.id}`, { visible: false, attributes: null, countries: '', price_amount: '0' });
	assert.equal(result.status, 200);
	assert.equal(result.data.visible, false);
	assert.deepEqual(result.data.attributes, []);
	assert.equal(result.data.countries, null);
	result = await admin.get('cas/items', { query: { visible: 'false' } });
	assert.equal(result.data.total, 1);

	result = await admin.patch(`cas/items/${created.id}`, { platform: 'ctr' });
	assert.equal(result.status, 400);
	result = await admin.patch(`cas/items/${created.id}`, { item_id: 77 });
	assert.equal(result.status, 409);
	result = await admin.patch(`cas/items/${created.id}`, {});
	assert.equal(result.status, 400);
	result = await admin.patch('cas/items/999', { name: 'x' });
	assert.equal(result.status, 404);
	result = await admin.put(`cas/items/${created.id}`, { name: 'Renamed' });
	assert.equal(result.data.name, 'Renamed');

	result = await admin.del(`cas/items/${created.id}`);
	assert.deepEqual(result.data, { ok: true });
	result = await admin.get(`cas/items/${created.id}`);
	assert.equal(result.status, 404);
	result = await admin.del(`cas/items/${created.id}`);
	assert.equal(result.status, 404);
	result = await admin.get('cas/items/abc');
	assert.equal(result.status, 400);
});

test('admin API: create items from the title database', async t => {
	const app = await startApp(t);
	const admin = await app.admin();
	addTitle(app, { titleId: GAME, name: 'Game', productCode: 'WUP-P-ABCE' });
	addTitle(app, { titleId: '0005000210101A00', category: 'demo', name: 'Demo' });
	addTitle(app, { titleId: DLC, category: 'aoc', name: 'DLC' });
	addTitle(app, { titleId: '0005000E10101A00', category: 'patch', name: 'Update' });
	addTitle(app, { titleId: GAME_2, name: 'Disabled', enabled: 0 });
	addTitle(app, { platform: 'ctr', titleId: CTR_GAME, name: '3DS game' });
	item(app, { title_id: DLC, item_id: 10 });

	let result = await admin.post('cas/items/from-titles', { platform: 'wup' });
	assert.equal(result.status, 201);
	assert.equal(result.data.total, 2);
	assert.equal(result.data.skipped, 1);

	const [game, demo] = result.data.items;
	assert.equal(game.title_id, GAME);
	assert.equal(game.item_id, 11);
	assert.equal(game.name, 'Game');
	assert.equal(game.item_code, 'WUP-P-ABCE');
	assert.equal(game.price_amount, '0');
	assert.equal(game.license_kind, 'PERMANENT');
	assert.equal(demo.license_kind, 'DEMO');

	// Running it again creates nothing; categories and prices can be chosen
	result = await admin.post('cas/items/from-titles', { platform: 'wup' });
	assert.equal(result.status, 200);
	assert.equal(result.data.total, 0);
	result = await admin.post('cas/items/from-titles', { platform: 'wup', categories: ['patch'], price_amount: '100', currency: 'USD' });
	assert.equal(result.data.total, 1);
	assert.equal(result.data.items[0].price_amount, '100');
	result = await admin.post('cas/items/from-titles', { platform: 'ctr' });
	assert.equal(result.data.items[0].title_id, CTR_GAME);
	assert.equal(result.data.items[0].item_id, 1);

	result = await admin.post('cas/items/from-titles', { platform: 'wii' });
	assert.equal(result.status, 400);
	result = await admin.post('cas/items/from-titles', { platform: 'wup', categories: ['games'] });
	assert.equal(result.status, 400);

	// The created items are listed to consoles
	const response = await app.soap('cas', 'ListItems', { TitleId: GAME });
	assert.equal(response.body.Items.Prices.ItemId, '11');
});

test('admin API: titles view, title attributes, content sets, groups', async t => {
	const app = await startApp(t);
	const admin = await app.admin();
	addTitle(app, { titleId: GAME, name: 'Game', version: 5, size: 100 });
	item(app, { title_id: DLC, item_id: 3 });

	let result = await admin.get('cas/titles', { query: { platform: 'wup' } });
	assert.equal(result.data.total, 2);
	assert.deepEqual(result.data.items.map(title => [title.title_id, title.items, title.title_attributes_id]), [[GAME, 0, null], [DLC, 1, null]]);
	result = await admin.get('cas/titles', { query: { platform: 'wup', search: 'game' } });
	assert.equal(result.data.total, 1);
	result = await admin.get('cas/titles', { query: { platform: 'x' } });
	assert.equal(result.status, 400);

	result = await admin.post('cas/title-attributes', { platform: 'wup', title_id: GAME, attributes: [{ Name: 'MaxUserFileSize', Value: '4096' }] });
	assert.equal(result.status, 201);
	const extraId = result.data.id;
	result = await admin.post('cas/title-attributes', { platform: 'wup', title_id: GAME });
	assert.equal(result.status, 409);
	result = await admin.get('cas/titles', { query: { platform: 'wup' } });
	assert.equal(result.data.items[0].title_attributes_id, extraId);
	let response = await app.soap('cas', 'ListTitlesEx', { TitleId: GAME });
	assert.equal(attributeMap(response.body.Titles).MaxUserFileSize, '4096');

	// Content sets with items (by ItemId), groups with content sets
	result = await admin.post('cas/content-sets', { platform: 'wup', title_id: DLC, name: 'Pack', item_ids: [3], content_indexes: [1] });
	assert.equal(result.status, 201);
	assert.deepEqual(result.data.item_ids, [3]);
	const setId = result.data.id;
	result = await admin.post('cas/content-sets', { platform: 'wup', title_id: DLC, name: 'Bad', item_ids: [99] });
	assert.equal(result.status, 400);
	assert.match(result.data.error, /no wup item 99/);
	result = await admin.post('cas/content-sets', { platform: 'wup', title_id: DLC });
	assert.match(result.data.error, /name is required/);

	result = await admin.post('cas/content-set-groups', { platform: 'wup', name: 'G', content_set_ids: [setId] });
	assert.equal(result.status, 201);
	assert.deepEqual(result.data.content_set_ids, [setId]);
	assert.equal(result.data.effective_size, 1);
	const groupId = result.data.id;
	result = await admin.post('cas/content-set-groups', { platform: 'ctr', name: 'G', content_set_ids: [setId] });
	assert.match(result.data.error, /other platform/);

	result = await admin.patch(`cas/content-sets/${setId}`, { item_ids: [] });
	assert.deepEqual(result.data.item_ids, []);
	result = await admin.patch(`cas/content-set-groups/${groupId}`, { size: 4 });
	assert.equal(result.data.effective_size, 4);

	// Deleting an item or a set removes it from sets and groups
	result = await admin.patch(`cas/content-sets/${setId}`, { item_ids: [3] });
	assert.deepEqual(result.data.item_ids, [3]);
	const itemRow = app.app.services.cas.getItem('wup', 3);
	await admin.del(`cas/items/${itemRow.id}`);
	result = await admin.get(`cas/content-sets/${setId}`);
	assert.deepEqual(result.data.item_ids, []);
	await admin.del(`cas/content-sets/${setId}`);
	result = await admin.get(`cas/content-set-groups/${groupId}`);
	assert.deepEqual(result.data.content_set_ids, []);

	response = await app.soap('cas', 'ListContentSetGroups', {});
	assert.deepEqual(response.body.AttributeGroups, { Name: 'G', Size: '4' });
});

test('admin API: messages, pricings, amounts, eCard tables, migrate attributes', async t => {
	const app = await startApp(t);
	const admin = await app.admin();
	item(app, { title_id: DLC, item_id: 5 });

	let result = await admin.post('cas/messages', { text: 'Hello', language: 'EN', country: 'us', starts_at: '2026-01-01T00:00:00Z' });
	assert.equal(result.status, 201);
	assert.equal(result.data.language, 'en');
	assert.equal(result.data.country, 'US');
	assert.equal(result.data.platform, '*');
	assert.equal(result.data.type, 'INFO');
	assert.equal(result.data.starts_at, Date.parse('2026-01-01T00:00:00Z'));
	result = await admin.post('cas/messages', { text: 'x', starts_at: 2000, ends_at: 1000 });
	assert.match(result.data.error, /ends_at must be after/);
	result = await admin.post('cas/messages', { text: '' });
	assert.match(result.data.error, /text is required/);
	result = await admin.post('cas/messages', { text: 'x', language: 'english' });
	assert.equal(result.status, 400);
	result = await admin.get('cas/messages', { query: { platform: 'wup' } });
	assert.equal(result.data.total, 1, 'platform=wup includes rows for every platform');

	result = await admin.post('cas/points-pricings', { item_id: 1, points: 500, price_amount: '5.00', currency: 'USD' });
	assert.equal(result.status, 201);
	assert.equal(result.data.license_kind, 'SERVICE');
	result = await admin.post('cas/points-pricings', { item_id: 1, price_amount: '5' });
	assert.match(result.data.error, /points is required/);

	result = await admin.post('cas/cash-replenish-amounts', { currency: 'usd', amount: 2000 });
	assert.equal(result.status, 201);
	assert.equal(result.data.currency, 'USD');
	result = await admin.post('cas/cash-replenish-amounts', { currency: 'USD', amount: 0 });
	assert.equal(result.status, 400);
	result = await admin.post('cas/cash-replenish-amounts', { amount: 10 });
	assert.match(result.data.error, /currency is required/);

	result = await admin.post('cas/ecard-items', { ecard_type: 'TYPE01', platform: 'wup', item_id: 5 });
	assert.equal(result.status, 201);
	assert.equal(result.data.item.item_id, 5);
	const ecardItemId = result.data.id;
	result = await admin.post('cas/ecard-items', { ecard_type: 'TYPE01', platform: 'wup', item_id: 5 });
	assert.equal(result.status, 409);
	result = await admin.post('cas/ecard-items', { ecard_type: 'TYPE01', platform: 'wup', item_id: 6 });
	assert.match(result.data.error, /no wup item 6/);
	result = await admin.post('cas/ecard-items', { ecard_type: 'x'.repeat(64), platform: 'wup', item_id: 5 });
	assert.equal(result.status, 400);
	result = await admin.patch(`cas/ecard-items/${ecardItemId}`, { ecard_type: 'TYPE02' });
	assert.equal(result.data.ecard_type, 'TYPE02');

	result = await admin.post('cas/ecard-item-pricings', { ecard_type: 'TYPE02', platform: 'wup', item_id: 5, price_amount: '0', limits: [{ Limits: 1, LimitKind: 'PR' }] });
	assert.equal(result.status, 201);
	assert.equal(result.data.license_kind, null);
	assert.deepEqual(result.data.limits, [{ Limits: 1, LimitKind: 'PR' }]);
	let response = await app.soap('cas', 'ListECardItems', { ECardIdentifier: 'TYPE02' });
	assert.equal(response.body.Items.Prices.Price.Amount, '0');
	assert.equal(response.body.Items.Prices.LicenseKind, 'PERMANENT', 'the item\'s own license kind');

	result = await admin.post('cas/country-migrate-attributes', { country: '*', enable_migrate_title: false });
	assert.equal(result.status, 201);
	assert.equal(result.data.enable_migrate_account, true);
	result = await admin.post('cas/country-migrate-attributes', { country: '*' });
	assert.equal(result.status, 409);
	result = await admin.post('cas/country-migrate-attributes', { country: 'USA' });
	assert.equal(result.status, 400);
	response = await app.soap('cas', 'GetCountryMigrateAttributes', { Country: 'US' });
	assert.equal(response.body.EnableMigrateTitle, 'false');

	result = await admin.get('cas/overview');
	assert.equal(result.status, 200);
	assert.equal(result.data.methods.length, 14);
	assert.ok(result.data.errors.some(entry => entry.code === 1736));
	assert.equal(result.data.counts.messages, 1);
	assert.equal(result.data.counts.ecardPricings, 1);
	assert.match(result.data.platforms[0].casUrl, /\/cas\/services\/CatalogingSOAP$/);
});

test('admin API: settings and the response preview', async t => {
	const app = await startApp(t);
	const admin = await app.admin();
	item(app, { title_id: DLC, item_code: 'X1', price_amount: '42' });

	let result = await admin.get('cas/settings');
	const keys = result.data.items.map(entry => entry.key);
	assert.ok(keys.includes('cas.requireApplicationId'));
	assert.ok(keys.includes('cas.standbyMode'));
	assert.ok(keys.every(key => key.startsWith('cas.')));

	result = await admin.put('cas/settings', { 'cas.requireApplicationId': true, 'cas.maxListResults': 50 });
	assert.equal(result.status, 200);
	assert.equal(app.app.settings.get('cas.requireApplicationId'), true);
	result = await admin.put('cas/settings', { 'ecs.taxRate': 5 });
	assert.equal(result.status, 400);
	result = await admin.put('cas/settings', { 'cas.maxListResults': 0 });
	assert.equal(result.status, 400);
	result = await admin.put('cas/settings', { 'cas.applicationTins': { nope: '1' } });
	assert.equal(result.status, 400);
	result = await admin.put('cas/settings', {});
	assert.equal(result.status, 400);

	result = await admin.get('cas/preview', { query: { action: 'ListItems', platform: 'wup', country: 'us', query: JSON.stringify({ AttributeFilters: [{ Name: 'sys.ItemCode', Value: 'X1' }] }) } });
	assert.equal(result.status, 200);
	assert.equal(result.data.errorCode, 0);
	assert.match(result.data.request, /<cas:ListItems xsi:type="cas:ListItemsRequestType">/);
	assert.match(result.data.request, /<cas:Country>US<\/cas:Country>/);
	assert.match(result.data.request, /<cas:AttributeFilters><cas:Name>sys.ItemCode<\/cas:Name><cas:Value>X1<\/cas:Value><\/cas:AttributeFilters>/);
	assert.match(result.data.response, /<ListItemsResponse xmlns="urn:cas.wsapi.broadon.com">/);
	assert.match(result.data.response, /<Amount>42<\/Amount>/);
	assert.equal(result.data.override, null);

	result = await admin.get('cas/preview', { query: { action: 'GetContentSizes', platform: 'ctr', titleId: CTR_GAME } });
	assert.equal(result.data.errorCode, 1703, 'requireApplicationId is on');
	assert.match(result.data.response, /<ErrorMessage>Application Id is required: Missing applicationId<\/ErrorMessage>/);

	// A registered console's DeviceId: previewing must not touch its record
	const device = registerDevice(app);
	const before = app.app.services.devices.findById(device.id);
	result = await admin.get('cas/preview', { query: { action: 'GetMessages', deviceId: device.device_id, country: 'FR', language: 'fr' } });
	assert.equal(result.data.errorCode, 1719);
	assert.deepEqual(app.app.services.devices.findById(device.id), before);
	assert.equal(app.app.db.get('SELECT COUNT(*) AS count FROM devices').count, 1);

	app.app.db.run(`INSERT INTO soap_overrides (platform, service, action, mode, xml, enabled, created_at, updated_at)
		VALUES ('*', 'cas', 'ListItems', 'append', '<X/>', 1, 0, 0)`);
	result = await admin.get('cas/preview', { query: { action: 'ListItems' } });
	assert.equal(result.data.override.mode, 'append');

	for (const query of [{ action: 'DeleteEverything' }, { action: 'ListItems', platform: 'wii' }, { action: 'ListItems', query: '[1]' }, { action: 'ListItems', query: '{bad' },
		{ action: 'ListItems', query: JSON.stringify({ 'bad name': 1 }) }, { action: 'ListItems', deviceId: 'abc' }, { action: 'ListItems', country: 'USA' }]) {
		result = await admin.get('cas/preview', { query });
		assert.equal(result.status, 400, JSON.stringify(query));
	}
});

test('prices follow the decimal amount default (0.01 steps), like ECS balances', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const { cas } = app.app.services;

	cas.create('items', { platform: 'wup', title_id: '0005000C10101A00', item_code: 'CENT', price_amount: '1', currency: 'USD' });

	const response = await app.soap('cas', 'ListItems', { TitleId: '0005000C10101A00' }, { platform: 'wup' });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	const items = [].concat(response.body.Items);
	assert.equal(items[0].Prices.Price.Amount, '0.01');
	assert.equal(items[0].Prices.Price.Currency, 'USD');
});
