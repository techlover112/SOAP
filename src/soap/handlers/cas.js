// CAS: CatalogingSOAP (urn:cas.wsapi.broadon.com), all 13 methods kinnay lists plus
// GetCountryAttributes (cleaninty sends it to CAS, cas.py:132-137), Wii U and 3DS.
//
// Sources (research notes): cleaninty = the real 3DS client's request builders and response
// parsers (ctr/soap/cas.py, "no CAS commands left to add"); shopdeck = a replacement 3DS eShop
// known to work (ListItems, ListTitlesEx templates); kinnay wiki CAS-Server.md = method list and
// error codes 2 / 1702-1799. No Wii U client or server documents CAS (Cemu never calls it), so
// the Wii U uses the same formats by analogy.
//
// Documented by cleaninty (client-RE): GetContentSizes, GetCountryAttributes,
// GetCountryMigrateAttributes, ListCashReplenishAmounts, ListECardItems, ListTitlesEx,
// ListContentSetsEx, ListItems, ListContentSetGroups. Not documented anywhere: GetMessages,
// ListContentSets, ListECardItemPricings, ListPointsPricings, ListTitles. Their formats follow
// the documented siblings and are marked "Format inferred". Admins can patch any response with a
// SOAP override.
//
// Shared listing request (cleaninty cas.py:226-370), in order: ListResultOffset, ListResultLimit,
// Attributes* (names), AttributeFilters*{Name, Value} (non-Ex) or AttributeFiltersEx*{FilterType,
// DataType, Name, Value*} + OrderByAttribute{OrderByType, DataType, Name} (Ex), method tags,
// TitleId*. Both filter forms are accepted by every listing here. Shared listing response:
// ListResultTotalSize, then the result element repeated, each
//   { TitleId, Contents*{TitleIncluded, ContentIndex*}, Attributes*{Name, Value},
//     Ratings*{Name, Rating, Age, Descriptors}, Prices*{ItemId, Price{Amount, Currency},
//     Limits*{Limits, LimitKind}, LicenseKind} }.
// Every attribute is returned whatever the request's Attributes names (as shopdeck does; the
// client looks the ones it needs up by name).

const { textOf } = require('../request');
const { SoapError } = require('../errors');
const { normalizeTitleId } = require('../../lib/platforms');

// [ErrorCode, ErrorMessage] from kinnay CAS-Server.md (messages are the official ones, the part after
// ": " carries the detail). 902/903 are the IAS account errors ECS also uses.
const ERRORS = {
	INVALID_TITLE_ID: [1702, 'Invalid title ID'],
	APPLICATION_ID_REQUIRED: [1703, 'Application Id is required'],
	INVALID_APPLICATION_ID: [1704, 'Invalid application ID'],
	INVALID_COUNTRY: [1706, 'Invalid country code'],
	APPLICATION_TIN_MISMATCH: [1710, 'AppId/TIN validation failed'],
	TIN_REQUIRED: [1711, 'TIN is required'],
	INVALID_TIN: [1712, 'Invalid TIN'],
	NO_MESSAGES: [1719, 'No messages found'],
	NULL_FILTER_VALUES: [1720, 'Declared array contains null value or is null'],
	DEVICE_ID_REQUIRED: [1722, 'Device id is required.'],
	INVALID_ECARD_TYPE: [1735, 'Invalid ecard type'],
	INVALID_PARAMETER: [1736, 'Invalid Parameter'],
	INTERNAL: [1799, 'CAS internal error'],
	BAD_ACCOUNT: [902, 'IAS - Account Id is not registered'],
	BAD_TOKEN: [903, 'IAS - Invalid device token']
};

function fail(ctx, key, detail, fields) {
	const [code, message] = ERRORS[key];

	ctx.fail(code, detail ? `${message}: ${detail}` : message, fields);
}

// ---- Request helpers ---------------------------------------------------------------------

function asArray(value) {
	if (value === undefined || value === null) {
		return [];
	}

	return Array.isArray(value) ? value : [value];
}

/** Text of a nested request value: child(entry, 'Name'); '' and missing -> undefined. */
function child(value, ...path) {
	let current = value;

	for (const key of path) {
		if (Array.isArray(current)) {
			current = current[0];
		}

		if (!current || typeof current !== 'object') {
			return undefined;
		}

		current = current[key];
	}

	if (Array.isArray(current)) {
		current = current[0];
	}

	const text = textOf(current);

	return text === undefined || text === '' ? undefined : text;
}

/** Every text value of a repeated child (AttributeFiltersEx Value*). */
function children(value, key) {
	if (!value || typeof value !== 'object') {
		return [];
	}

	return asArray(value[key]).map(textOf).filter(text => text !== undefined);
}

/** TitleId* of the request, normalised; an unparsable one answers 1702 (kinnay). */
function titleIdsFromRequest(ctx) {
	const ids = [];

	for (const raw of ctx.getAll('TitleId')) {
		const id = normalizeTitleId(raw);

		if (!id) {
			fail(ctx, 'INVALID_TITLE_ID', `Error parsing title \`${String(raw).slice(0, 64)}\``);
		}

		ids.push(id);
	}

	return [...new Set(ids)];
}

/** ItemId* of the request (s32). Format inferred: no client sends it to CAS; accepted as a filter. */
function itemIdsFromRequest(ctx) {
	return ctx.getAll('ItemId').map(raw => {
		if (!/^\d{1,10}$/.test(raw) || Number(raw) > 0x7FFFFFFF) {
			fail(ctx, 'INVALID_PARAMETER', `Invalid Parameter - Invalid ItemId \`${String(raw).slice(0, 32)}\``);
		}

		return Number(raw);
	});
}

/**
 * ListResultOffset / ListResultLimit. Negative values answer 1736 with the official messages
 * (kinnay). A missing or zero limit means "as many as allowed" (cas.maxListResults).
 */
function paging(ctx) {
	const max = Math.max(1, Number(ctx.settings.get('cas.maxListResults')) || 1000);
	const read = name => {
		const text = ctx.get(name);

		if (text === undefined || text === '') {
			return 0;
		}

		if (!/^-?\d{1,18}$/.test(text)) {
			fail(ctx, 'INVALID_PARAMETER', `Invalid Parameter - ${name} is not a number`);
		}

		const value = Number(text);

		if (value < 0) {
			fail(ctx, 'INVALID_PARAMETER', `Invalid Parameter - ${name} cannot be negative`);
		}

		return value;
	};
	const offset = read('ListResultOffset');
	const limit = read('ListResultLimit');

	return { offset, limit: limit > 0 ? Math.min(limit, max) : max };
}

/** AttributeFilters*{Name, Value} (cleaninty cas.py:254-268; shopdeck reads sys.ItemCode from them). */
function attributeFilters(ctx) {
	return ctx.getObjects('AttributeFilters')
		.map(entry => ({ name: child(entry, 'Name'), value: child(entry, 'Value') || '' }))
		.filter(entry => entry.name);
}

/**
 * AttributeFiltersEx*{FilterType, DataType, Name, Value*} (cleaninty cas.py:270-276). A filter
 * without values answers 1720 (kinnay: "Values array in Attribute Filters is null").
 */
function attributeFiltersEx(ctx) {
	return ctx.getObjects('AttributeFiltersEx').map(entry => {
		const filter = {
			type: String(child(entry, 'FilterType') || 'EQ').toUpperCase(),
			dataType: String(child(entry, 'DataType') || 'STRING').toUpperCase(),
			name: child(entry, 'Name'),
			values: children(entry, 'Value')
		};

		if (!filter.values.length) {
			fail(ctx, 'NULL_FILTER_VALUES', 'Values array in Attribute Filters is null.');
		}

		return filter;
	}).filter(filter => filter.name);
}

/** OrderByAttribute{OrderByType, DataType, Name} (cleaninty cas.py:277-282), or null. */
function orderByAttribute(ctx) {
	const entry = ctx.getObjects('OrderByAttribute')[0];
	const name = entry ? child(entry, 'Name') : undefined;

	if (!name) {
		return null;
	}

	return {
		name,
		descending: /^DESC/i.test(child(entry, 'OrderByType') || ''),
		dataType: String(child(entry, 'DataType') || 'STRING').toUpperCase()
	};
}

// ---- Attribute filtering ---------------------------------------------------------------------
// Format inferred: the FilterType / DataType / OrderByType vocabularies are not documented. Common
// spellings are accepted; an unknown FilterType is ignored (logged) rather than failing the listing.

const NUMERIC_TYPES = /^(INT|INTEGER|LONG|SHORT|NUMBER|NUMERIC|DECIMAL|FLOAT|DOUBLE|DATE|TIME|TIMESTAMP)/;

function compare(a, b, dataType) {
	if (NUMERIC_TYPES.test(dataType)) {
		const x = Number(a);
		const y = Number(b);

		if (Number.isFinite(x) && Number.isFinite(y)) {
			return x - y;
		}
	}

	return String(a).localeCompare(String(b));
}

function likePattern(pattern) {
	const escaped = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');

	return new RegExp(`^${escaped}$`, 'i');
}

const FILTER_TYPES = {
	equal: ['EQ', 'EQUAL', 'EQUALS', 'IS', 'IN', 'ANY'],
	notEqual: ['NE', 'NEQ', 'NOT', 'NOTEQUAL', 'NOT_EQUAL', 'NOTIN', 'NOT_IN', 'IS_NOT'],
	less: ['LT', 'LESS', 'LESSTHAN', 'LESS_THAN'],
	lessEqual: ['LE', 'LTE', 'LESSEQUAL', 'LESS_EQUAL', 'LESS_THAN_OR_EQUAL'],
	greater: ['GT', 'GREATER', 'GREATERTHAN', 'GREATER_THAN'],
	greaterEqual: ['GE', 'GTE', 'GREATEREQUAL', 'GREATER_EQUAL', 'GREATER_THAN_OR_EQUAL'],
	range: ['BETWEEN', 'RANGE'],
	like: ['LIKE', 'CONTAINS', 'CONTAIN', 'SUBSTRING'],
	prefix: ['PREFIX', 'STARTSWITH', 'STARTS_WITH', 'BEGINSWITH', 'BEGINS_WITH']
};

const FILTER_KIND = new Map(Object.entries(FILTER_TYPES).flatMap(([kind, names]) => names.map(name => [name, kind])));

/** Does an Ex filter accept a value? Returns null for an unknown FilterType. */
function exMatches(filter, value) {
	const kind = FILTER_KIND.get(filter.type);
	const cmp = other => compare(value, other, filter.dataType);

	switch (kind) {
		case 'equal':
			return filter.values.some(other => cmp(other) === 0);
		case 'notEqual':
			return filter.values.every(other => cmp(other) !== 0);
		case 'less':
			return cmp(filter.values[0]) < 0;
		case 'lessEqual':
			return cmp(filter.values[0]) <= 0;
		case 'greater':
			return cmp(filter.values[0]) > 0;
		case 'greaterEqual':
			return cmp(filter.values[0]) >= 0;
		case 'range':
			return cmp(filter.values[0]) >= 0 && (filter.values.length < 2 || cmp(filter.values[1]) <= 0);
		case 'like':
			return filter.values.some(other => (/[%_]/.test(other) ? likePattern(other).test(value) : String(value).toLowerCase().includes(String(other).toLowerCase())));
		case 'prefix':
			return filter.values.some(other => String(value).toLowerCase().startsWith(String(other).toLowerCase()));
		default:
			return null;
	}
}

/**
 * Apply filters, ordering and paging to listing entries ({ attributes: Map, element }).
 * Filters on an attribute an entry does not have only exclude it with cas.strictAttributeFilters
 * (the 3DS adds TitleType=CTR_TKT / TitleKind=SERVICE filters to every ListItems, cleaninty
 * cas.py:463-466, and shopdeck ignores the first three filters).
 */
function listing(ctx, entries) {
	const filters = attributeFilters(ctx);
	const filtersEx = attributeFiltersEx(ctx);
	const order = orderByAttribute(ctx);
	const { offset, limit } = paging(ctx);
	const strict = Boolean(ctx.settings.get('cas.strictAttributeFilters'));
	const warned = new Set();

	let rows = entries.filter(entry => {
		for (const filter of filters) {
			if (!entry.attributes.has(filter.name)) {
				if (strict) {
					return false;
				}

				continue;
			}

			if (entry.attributes.get(filter.name) !== filter.value) {
				return false;
			}
		}

		for (const filter of filtersEx) {
			if (!entry.attributes.has(filter.name)) {
				if (strict) {
					return false;
				}

				continue;
			}

			const result = exMatches(filter, entry.attributes.get(filter.name));

			if (result === null) {
				if (!warned.has(filter.type)) {
					warned.add(filter.type);
					ctx.logger.warn(`[CAS] ${ctx.action}: ignoring unknown FilterType ${filter.type}`);
				}

				continue;
			}

			if (!result) {
				return false;
			}
		}

		return true;
	});

	if (order) {
		const direction = order.descending ? -1 : 1;

		rows = rows.map((entry, index) => ({ entry, index })).sort((a, b) => {
			const x = a.entry.attributes.get(order.name);
			const y = b.entry.attributes.get(order.name);

			if (x === undefined || y === undefined) {
				// Entries without the attribute go last, in their original order
				return (x === undefined) - (y === undefined) || a.index - b.index;
			}

			return direction * compare(x, y, order.dataType) || a.index - b.index;
		}).map(({ entry }) => entry);
	}

	return { total: rows.length, page: rows.slice(offset, offset + limit).map(entry => entry.element) };
}

// ---- Console context (device, country, currency) -----------------------------------------------

/**
 * Checks shared by every method and the console's catalogue view:
 * DeviceId is required (1722, kinnay); a malformed Country answers 1706. CAS needs no eShop
 * account (catalogue data is public), but a registered console that sends a wrong AccountId or
 * DeviceToken gets 902 / 903 like ECS. A missing token is accepted: which CAS calls the Wii U
 * signs is unknown (the 3DS sends WT- tokens, cleaninty §3.1).
 */
function consoleView(ctx) {
	return ctx.memo('casView', () => {
		const deviceId = ctx.deviceId;

		if (!deviceId || !/^\d{1,20}$/.test(deviceId)) {
			fail(ctx, 'DEVICE_ID_REQUIRED');
		}

		const headerCountry = ctx.get('Country') || ctx.get('CountryCode');

		if (headerCountry !== undefined && headerCountry !== '' && !/^[A-Za-z]{2}$/.test(headerCountry)) {
			fail(ctx, 'INVALID_COUNTRY', `Invalid country code \`${String(headerCountry).slice(0, 16)}\``);
		}

		const devices = ctx.services.devices;
		// Previews from the web UI must not touch device rows
		const device = ctx.preview ? devices.findByDeviceId(deviceId) || null : devices.fromRequest(ctx, { create: false });

		if (device && device.status !== 'U') {
			const accountId = ctx.get('AccountId');

			if (accountId && device.account_id && accountId !== String(device.account_id)) {
				fail(ctx, 'BAD_ACCOUNT');
			}

			const token = ctx.get('DeviceToken');

			if (token && ctx.settings.get('ias.verifyDeviceToken') && devices.checkToken(device, token) !== 'ok') {
				fail(ctx, 'BAD_TOKEN');
			}

			if (device.account_id) {
				ctx.accountId = device.account_id;
			}
		}

		const cas = ctx.services.cas;
		const country = (headerCountry || (device && device.country) || '').toUpperCase() || null;
		const titleInfo = new Map();

		return {
			platform: ctx.platform,
			device,
			country,
			language: (ctx.get('Language') || (device && device.language) || '').toLowerCase() || null,
			currency: cas.currencyFor(device, country),
			titleInfo(titleId) {
				if (!titleInfo.has(titleId)) {
					titleInfo.set(titleId, cas.titleInfo(ctx.platform, titleId));
				}

				return titleInfo.get(titleId);
			}
		};
	});
}

// ---- Response pieces ------------------------------------------------------------------------------

/** Attribute list with later entries replacing earlier ones of the same name (in place). */
function mergeAttributes(...lists) {
	const merged = new Map();

	for (const entry of lists.flat()) {
		if (entry && entry.Name) {
			merged.set(entry.Name, entry.Value === null || entry.Value === undefined ? '' : String(entry.Value));
		}
	}

	return merged;
}

function attributeElements(map) {
	return [...map].map(([Name, Value]) => ({ Name, Value }));
}

/** Contents{TitleIncluded, ContentIndex*} (cleaninty _content_parser; shopdeck sends TitleIncluded true). */
function contentsElement(titleIncluded, indexes) {
	return { TitleIncluded: Boolean(titleIncluded), ContentIndex: Array.isArray(indexes) ? indexes : [] };
}

/** Ratings*{Name, Rating, Age, Descriptors}: cleaninty requires all four. */
function ratingElements(ratings) {
	return (Array.isArray(ratings) ? ratings : []).map(rating => ({
		Name: rating.Name,
		Rating: rating.Rating === undefined || rating.Rating === null ? '' : String(rating.Rating),
		Age: Number.isInteger(Number(rating.Age)) ? Number(rating.Age) : 0,
		Descriptors: rating.Descriptors === undefined || rating.Descriptors === null ? '' : String(rating.Descriptors)
	}));
}

/**
 * Prices{ItemId, Price{Amount, Currency}, Limits*{Limits, LimitKind}, LicenseKind} (cleaninty
 * _price_parser, shopdeck item.xml). pricing (an eCard pricing) replaces the item's price;
 * its empty limits / license kind mean the item's own.
 */
function priceElement(ctx, view, item, pricing) {
	const cas = ctx.services.cas;
	const currency = (pricing && pricing.currency) || item.currency || view.currency;
	const amount = pricing ? pricing.price_amount : item.price_amount;
	const limits = pricing && Array.isArray(pricing.limits) && pricing.limits.length ? pricing.limits : item.limits;

	return {
		ItemId: item.item_id,
		Price: { Amount: cas.wireAmount(amount, currency), Currency: currency },
		Limits: (limits || []).map(limit => ({ Limits: limit.Limits, LimitKind: limit.LimitKind })),
		LicenseKind: (pricing && pricing.license_kind) || item.license_kind
	};
}

/**
 * One <Items> entry per item, element for element as shopdeck's components/item.xml: TitleId,
 * Contents, Attributes (TitleVersion, InitialPurchaseOnly, sys.ItemCode, then the item's own),
 * Ratings, Prices. A missing item code still filters as '' so a sys.ItemCode filter selects
 * exactly the items with that code.
 */
function itemEntry(ctx, view, item, pricing) {
	const info = view.titleInfo(item.title_id);
	const version = item.title_version !== null && item.title_version !== undefined ? item.title_version : (info.version || 0);
	const attributes = mergeAttributes(
		{ Name: 'TitleVersion', Value: String(version) },
		{ Name: 'InitialPurchaseOnly', Value: item.initial_purchase_only ? 'true' : 'false' },
		item.item_code ? { Name: 'sys.ItemCode', Value: item.item_code } : null,
		item.attributes
	);
	const filterAttributes = new Map(attributes);

	if (!filterAttributes.has('sys.ItemCode')) {
		filterAttributes.set('sys.ItemCode', '');
	}

	return {
		attributes: filterAttributes,
		element: {
			TitleId: item.title_id,
			Contents: contentsElement(item.title_included, item.content_indexes),
			Attributes: attributeElements(attributes),
			Ratings: ratingElements(item.ratings),
			Prices: [priceElement(ctx, view, item, pricing)]
		}
	};
}

/** Items filtered by the request's TitleId* / ItemId* and the console's country. */
function selectItems(ctx, view, items) {
	const titleIds = titleIdsFromRequest(ctx);
	const itemIds = itemIdsFromRequest(ctx);
	const cas = ctx.services.cas;

	return items.filter(item => (!titleIds.length || titleIds.includes(item.title_id))
		&& (!itemIds.length || itemIds.includes(item.item_id))
		&& cas.offeredIn(item.countries, view.country));
}

/**
 * The eCard an ECardIdentifier names. Kind ECardTypeCode (the only kind cleaninty sends, cas.py:387-390)
 * selects the operator's eCard-type tables. Format inferred: any other kind (ECardNumber, ECardId...)
 * is looked up as an eCard code in the ECS eCard library: a title card lists that title's items, an
 * item card its item (both paid by the card, price 0).
 * Returns { kind: 'type', type } or { kind: 'card', items }.
 */
function ecardTarget(ctx, view) {
	const identifier = ctx.get('ECardIdentifier');

	if (!identifier) {
		fail(ctx, 'INVALID_ECARD_TYPE', 'ECardIdentifier is not specified');
	}

	if (Buffer.byteLength(identifier, 'utf8') > 63) {
		fail(ctx, 'INVALID_ECARD_TYPE', 'ECardIdentifier is too long');
	}

	const kind = ctx.get('ECardIdentifierKind') || 'ECardTypeCode';

	if (/^ECardTypeCode$/i.test(kind)) {
		return { kind: 'type', type: identifier };
	}

	const ecs = ctx.services.ecs;
	const cas = ctx.services.cas;
	let items = [];

	if (ecs && typeof ecs.checkECard === 'function') {
		const result = ecs.checkECard(ctx.platform, identifier, view.device);
		const card = result && result.found && result.usable ? result.ecard : null;

		if (card && card.type === 'item' && card.item_id !== null && card.item_id !== undefined) {
			const item = cas.getItem(ctx.platform, card.item_id);
			items = item && item.visible ? [item] : [];
		} else if (card && card.type === 'title' && normalizeTitleId(card.title_id)) {
			items = cas.catalogItems(ctx.platform, { country: view.country, titleIds: [normalizeTitleId(card.title_id)] });
		}
	}

	return { kind: 'card', items };
}

const FREE_PRICING = { price_amount: '0', currency: null, license_kind: null, limits: [] };

// ---- Actions -----------------------------------------------------------------------------------------

const actions = {
	/**
	 * Request (cleaninty cas.py:55-70): TitleId (%016X), TitleVersion, ContentIndex* (comma-joined
	 * indexes, at most 100 per element; none = all). Response (cas.py:26-34,82-89): ContentSize*
	 * "<content ID hex>,<index>,<size>", TMDSize, MaxContentIndex. Sizes come from the title's TMD
	 * on disk, the same one the CDN serves (tmd.<version>, else title.tmd as app.titles.readTmd).
	 * Format inferred: content IDs are written as 8 hex digits (the CDN file name; cleaninty parses
	 * them base 16); TMDSize is the size of the served TMD file.
	 *
	 * ApplicationId / TIN: Nintendo's CAS requires both here (cleaninty: "its a must"; kinnay 1703 /
	 * 1711). The check is off by default (cas.requireApplicationId) because only the 3DS request is
	 * documented, the Wii U's is unknown and might not carry them, and content sizes are no secret:
	 * failing a console that does not send them would only break downloads.
	 */
	async GetContentSizes(ctx) {
		const view = consoleView(ctx);

		if (ctx.settings.get('cas.requireApplicationId')) {
			checkApplication(ctx);
		}

		const rawTitle = ctx.get('TitleId');
		const titleId = normalizeTitleId(rawTitle);

		if (!titleId) {
			fail(ctx, 'INVALID_TITLE_ID', rawTitle ? `Error parsing title \`${String(rawTitle).slice(0, 64)}\`` : 'Missing TitleId');
		}

		const versionText = ctx.get('TitleVersion');
		let version = null;

		if (versionText !== undefined && versionText !== '') {
			if (!/^\d{1,5}$/.test(versionText) || Number(versionText) > 0xFFFF) {
				fail(ctx, 'INVALID_PARAMETER', `Invalid Parameter - Invalid TitleVersion \`${String(versionText).slice(0, 16)}\``);
			}

			version = Number(versionText);
		}

		const wanted = [];

		for (const list of ctx.getAll('ContentIndex')) {
			for (const part of list.split(',').map(text => text.trim()).filter(Boolean)) {
				if (!/^\d{1,5}$/.test(part) || Number(part) > 0xFFFF) {
					fail(ctx, 'INVALID_PARAMETER', `Invalid Parameter - Invalid ContentIndex \`${part.slice(0, 16)}\``);
				}

				wanted.push(Number(part));
			}
		}

		const info = ctx.services.cas.readTmdInfo(view.platform, titleId, version);

		if (!info) {
			fail(ctx, 'INVALID_TITLE_ID', `Title \`${titleId}\` is not available`);
		}

		if (version !== null && info.titleVersion !== version) {
			ctx.logger.warn(`[CAS] GetContentSizes: ${titleId} v${version} requested, answering with the TMD of v${info.titleVersion}`);
		}

		const contents = info.tmd.contents;
		const selected = wanted.length
			? [...new Set(wanted)].map(index => contents.find(content => content.index === index)).filter(Boolean)
			: contents;

		return {
			ContentSize: selected.map(content => `${content.id.toString(16).padStart(8, '0')},${content.index},${content.size}`),
			TMDSize: info.fileSize,
			MaxContentIndex: contents.reduce((max, content) => Math.max(max, content.index), 0)
		};
	},

	/**
	 * CountryAttribits + CountryAttributes*{Name, Value} (cleaninty cas.py:132-137). Same data as the
	 * ECS method: the countries service and the ecs.countryAttribits.<platform> setting.
	 */
	async GetCountryAttributes(ctx) {
		const view = consoleView(ctx);
		const country = ctx.services.countries.get(view.country);
		const attributes = country && Array.isArray(country.attributes) ? country.attributes : [];
		const ecs = ctx.services.ecs;
		let attribits = country && country.attribits !== undefined && Number.isFinite(Number(country.attribits)) ? Number(country.attribits) : null;

		if (attribits === null) {
			attribits = ecs && typeof ecs.countryAttribits === 'function' ? ecs.countryAttribits(ctx.platform) : 0;
		}

		return {
			CountryAttribits: attribits,
			CountryAttributes: attributes
				.filter(entry => entry && typeof entry.Name === 'string')
				.map(entry => ({ Name: entry.Name, Value: entry.Value === null || entry.Value === undefined ? '' : String(entry.Value) }))
		};
	},

	/**
	 * EnableMigrateTitle, EnableMigrateAccount (both required booleans, cleaninty cas.py:167-168), from
	 * the console country's row, the '*' row, or the cas.enableMigrate* settings. Format inferred: the
	 * row's optional extra attributes follow as Attributes*{Name, Value} (none by default).
	 */
	async GetCountryMigrateAttributes(ctx) {
		const view = consoleView(ctx);
		const result = ctx.services.cas.migrateAttributesFor(view.country);

		return {
			EnableMigrateTitle: result.enableMigrateTitle,
			EnableMigrateAccount: result.enableMigrateAccount,
			Attributes: attributeElements(mergeAttributes(result.attributes))
		};
	},

	/**
	 * Format inferred (no client or server documents GetMessages; kinnay lists error 1719 "No messages
	 * found"): the enabled messages for the console's platform, language and country within their
	 * date window, as Messages*{MessageId, Type, Language, Country, Text, StartDate, EndDate} (dates in
	 * ms; unset fields left out). Optional request filters: MessageType* / Type*, ListResultOffset /
	 * ListResultLimit. No message answers 1719.
	 */
	async GetMessages(ctx) {
		const view = consoleView(ctx);
		const types = ctx.getAll('MessageType').concat(ctx.getAll('Type')).map(type => type.toUpperCase());
		const { offset, limit } = paging(ctx);
		const messages = ctx.services.cas.catalogMessages(view.platform, { language: view.language, country: view.country })
			.filter(message => !types.length || types.includes(String(message.type).toUpperCase()))
			.slice(offset, offset + limit);

		if (!messages.length) {
			fail(ctx, 'NO_MESSAGES');
		}

		return {
			Messages: messages.map(message => ({
				MessageId: message.id,
				Type: message.type,
				Language: message.language,
				Country: message.country,
				Text: message.text,
				StartDate: message.starts_at,
				EndDate: message.ends_at
			}))
		};
	},

	/**
	 * Currency, MinCash, MaxCashBalance (strings, required), ListAmounts* (cleaninty cas.py:199-203).
	 * Amounts are the configured ones for the console's currency (country rows first), else ECS's
	 * free top-up amounts; written like every other amount (ecs.amountFormat). Format inferred:
	 * MinCash = the smallest listed amount; MaxCashBalance = ecs.maxBalance, or cas.maxCashBalance
	 * when ECS has no limit.
	 */
	async ListCashReplenishAmounts(ctx) {
		const view = consoleView(ctx);
		const cas = ctx.services.cas;
		const { amounts } = cas.catalogReplenishAmounts(view.platform, view.country, view.currency);
		const ecsMax = Number(ctx.settings.get('ecs.maxBalance')) || 0;
		const max = ecsMax > 0 ? ecsMax : Math.max(0, Number(ctx.settings.get('cas.maxCashBalance')) || 0);

		return {
			Currency: view.currency,
			MinCash: cas.wireMinor(amounts.length ? Math.min(...amounts) : 0, view.currency),
			MaxCashBalance: cas.wireMinor(max, view.currency),
			ListAmounts: amounts.map(amount => cas.wireMinor(amount, view.currency))
		};
	},

	/**
	 * Request (cleaninty cas.py:500-508): ListResultOffset, ListResultLimit, GroupFilter{Name, Len},
	 * TitleId*. Response (cas.py:518-535): ListResultTotalSize, AttributeGroups*{Name, Size} (Size is
	 * a single element; cleaninty's list parse of it is a bug, §12). Format inferred: GroupFilter
	 * selects groups whose name starts with the first Len characters of Name (all of Name when Len
	 * <= 0); TitleId* keeps groups of those titles (the group's own title or its content sets').
	 * Size is the group's configured size, else its number of visible content sets.
	 */
	async ListContentSetGroups(ctx) {
		const view = consoleView(ctx);
		const titleIds = titleIdsFromRequest(ctx);
		const { offset, limit } = paging(ctx);
		const filter = ctx.getObjects('GroupFilter')[0];
		const filterName = filter ? child(filter, 'Name') || '' : '';
		const lengthText = filter ? child(filter, 'Len') : undefined;
		const length = lengthText !== undefined && /^-?\d{1,19}$/.test(lengthText) ? Number(lengthText) : 0;
		const prefix = (length > 0 ? filterName.slice(0, length) : filterName).toLowerCase();

		const groups = ctx.services.cas.catalogGroups(view.platform).filter(group => {
			if (prefix && !group.name.toLowerCase().startsWith(prefix)) {
				return false;
			}

			return !titleIds.length || titleIds.includes(group.title_id) || group.titleIds.some(id => titleIds.includes(id));
		});

		return {
			ListResultTotalSize: groups.length,
			AttributeGroups: groups.slice(offset, offset + limit).map(group => ({ Name: group.name, Size: group.size }))
		};
	},

	/**
	 * Format inferred: the non-Ex variant of ListContentSetsEx (same entries, AttributeFilters{Name, Value}
	 * instead of AttributeFiltersEx), as ListItems is to the Ex listings.
	 */
	async ListContentSets(ctx) {
		return contentSetListing(ctx);
	},

	/**
	 * ListResultTotalSize + Contents* (cleaninty cas.py:420-442, result element "Contents"). Each
	 * entry: TitleId, Contents{TitleIncluded, ContentIndex*} (the set's part of the title),
	 * Attributes, Ratings, Prices (the items that sell the set).
	 */
	async ListContentSetsEx(ctx) {
		return contentSetListing(ctx);
	},

	/**
	 * Format inferred (undocumented): the pricings an eCard type has (ECardIdentifier /
	 * ECardIdentifierKind as ListECardItems; 1735 without an identifier) as ListResultTotalSize +
	 * ItemPricings*{ItemId, Price{Amount, Currency}, Limits*, LicenseKind}, the shape of a Prices
	 * entry and of ECS's ItemPricing. TitleId* / ItemId* / paging apply.
	 */
	async ListECardItemPricings(ctx) {
		const view = consoleView(ctx);
		const target = ecardTarget(ctx, view);
		const cas = ctx.services.cas;
		const entries = target.kind === 'type'
			? cas.ecardTypePricings(target.type).map(({ pricing, item }) => ({ pricing, item }))
			: target.items.map(item => ({ pricing: FREE_PRICING, item }));
		const allowed = new Set(selectItems(ctx, view, entries.map(entry => entry.item)));
		const { offset, limit } = paging(ctx);
		const rows = entries.filter(entry => allowed.has(entry.item));

		return {
			ListResultTotalSize: rows.length,
			ItemPricings: rows.slice(offset, offset + limit).map(entry => priceElement(ctx, view, entry.item, entry.pricing))
		};
	},

	/**
	 * Request (cleaninty cas.py:375-397): the shared listing plus ECardIdentifier (< 64 bytes) and
	 * ECardIdentifierKind = ECardTypeCode; no identifier answers 1735 (kinnay). Response:
	 * ListResultTotalSize + Items* like ListItems, priced with the eCard type's pricing when it has one.
	 */
	async ListECardItems(ctx) {
		const view = consoleView(ctx);
		const target = ecardTarget(ctx, view);
		const cas = ctx.services.cas;
		const items = selectItems(ctx, view, target.kind === 'type' ? cas.ecardTypeItems(target.type) : target.items);
		const entries = items.map(item => itemEntry(ctx, view, item, target.kind === 'type' ? cas.ecardPricing(target.type, item.id) : FREE_PRICING));
		const { total, page } = listing(ctx, entries);

		return { ListResultTotalSize: total, Items: page };
	},

	/**
	 * Request (cleaninty cas.py:444-470): the shared listing; the 3DS prepends AttributeFilters
	 * TitleType=CTR_TKT and TitleKind=SERVICE; shopdeck selects one item with a sys.ItemCode filter.
	 * Response (shopdeck listItems.xml + item.xml): ListResultTotalSize + Items*, one per item.
	 */
	async ListItems(ctx) {
		const view = consoleView(ctx);
		// The country must reach catalogItems: without it, items sold only in some countries are dropped
		const items = selectItems(ctx, view, ctx.services.cas.catalogItems(view.platform, { country: view.country }));
		const { total, page } = listing(ctx, items.map(item => itemEntry(ctx, view, item, null)));

		return { ListResultTotalSize: total, Items: page };
	},

	/**
	 * Format inferred (undocumented): the points a console can buy, as ListResultTotalSize +
	 * PointsPricings*{ItemId, Points, Price{Amount, Currency}, LicenseKind}, for the console's platform
	 * and country (country rows win over rows for every country). Paging applies.
	 */
	async ListPointsPricings(ctx) {
		const view = consoleView(ctx);
		const cas = ctx.services.cas;
		const pricings = cas.catalogPointsPricings(view.platform, view.country);
		const { offset, limit } = paging(ctx);

		return {
			ListResultTotalSize: pricings.length,
			PointsPricings: pricings.slice(offset, offset + limit).map(pricing => {
				const currency = pricing.currency || view.currency;

				return {
					ItemId: pricing.item_id,
					Points: pricing.points,
					Price: { Amount: cas.wireAmount(pricing.price_amount, currency), Currency: currency },
					LicenseKind: pricing.license_kind
				};
			})
		};
	},

	/** Format inferred: the non-Ex variant of ListTitlesEx (same Titles entries, AttributeFilters{Name, Value}). */
	async ListTitles(ctx) {
		return titleListing(ctx);
	},

	/**
	 * Request (cleaninty cas.py:399-418): the shared Ex listing. Response (shopdeck listTitlesEx.xml):
	 * ListResultTotalSize + Titles*{TitleId, Attributes: MaxUserFileSize, Version, ...}. Titles are the
	 * enabled title-database rows of the platform and titles that have items; Prices lists the title's
	 * items for the console's country.
	 */
	async ListTitlesEx(ctx) {
		return titleListing(ctx);
	}
};

/** ApplicationId / TIN rules of GetContentSizes (kinnay 1703 / 1704 / 1710 / 1711 / 1712). */
function checkApplication(ctx) {
	const applicationId = ctx.get('ApplicationId');
	const tin = ctx.get('TIN');

	if (!applicationId) {
		fail(ctx, 'APPLICATION_ID_REQUIRED', 'Missing applicationId');
	}

	if (!/^[0-9a-fA-F]{16}$/.test(applicationId)) {
		fail(ctx, 'INVALID_APPLICATION_ID', `Invalid applicationId \`${String(applicationId).slice(0, 32)}\``);
	}

	if (!tin) {
		fail(ctx, 'TIN_REQUIRED', 'Missing TIN');
	}

	if (!/^\d{1,10}$/.test(tin)) {
		fail(ctx, 'INVALID_TIN', `Error parsing TIN \`${String(tin).slice(0, 32)}\``);
	}

	const pairs = ctx.settings.get('cas.applicationTins');

	if (pairs && typeof pairs === 'object' && !Array.isArray(pairs) && Object.keys(pairs).length) {
		const expected = Object.entries(pairs).find(([id]) => id.toLowerCase() === applicationId.toLowerCase());

		if (!expected || String(expected[1]) !== tin) {
			fail(ctx, 'APPLICATION_TIN_MISMATCH', `Either applicationId (${applicationId}) or TIN (${tin}) are wrong.`);
		}
	}
}

function titleListing(ctx) {
	const view = consoleView(ctx);
	const cas = ctx.services.cas;
	const titleIds = titleIdsFromRequest(ctx);
	const titles = cas.catalogTitles(view.platform, { titleIds });
	const items = cas.catalogItems(view.platform, { country: view.country, titleIds });
	const entries = titles.map(title => {
		// Attribute order as shopdeck's listTitlesEx.xml
		const attributes = mergeAttributes(
			{ Name: 'MaxUserFileSize', Value: String(title.size || 0) },
			{ Name: 'Version', Value: String(title.version || 0) },
			title.attributes
		);

		return {
			attributes,
			element: {
				TitleId: title.title_id,
				Attributes: attributeElements(attributes),
				Ratings: ratingElements(title.ratings),
				Prices: items.filter(item => item.title_id === title.title_id).map(item => priceElement(ctx, view, item, null))
			}
		};
	});
	const { total, page } = listing(ctx, entries);

	return { ListResultTotalSize: total, Titles: page };
}

function contentSetListing(ctx) {
	const view = consoleView(ctx);
	const cas = ctx.services.cas;
	const titleIds = titleIdsFromRequest(ctx);
	const entries = cas.catalogContentSets(view.platform, { titleIds }).map(set => {
		const attributes = mergeAttributes(set.attributes);
		const items = set.items.filter(item => cas.offeredIn(item.countries, view.country));

		return {
			attributes,
			element: {
				TitleId: set.title_id,
				Contents: contentsElement(set.title_included, set.content_indexes),
				Attributes: attributeElements(attributes),
				Ratings: ratingElements(set.ratings),
				Prices: items.map(item => priceElement(ctx, view, item, null))
			}
		};
	});
	const { total, page } = listing(ctx, entries);

	return { ListResultTotalSize: total, Contents: page };
}

/**
 * Unexpected failures answer 1799 "CAS internal error" (kinnay) with HTTP 200 instead of a SOAP
 * fault, so consoles show an error code rather than a connection failure.
 */
function wrap(name, handler) {
	return async function casAction(ctx) {
		try {
			return await handler(ctx);
		} catch (error) {
			if (error instanceof SoapError) {
				throw error;
			}

			ctx.logger.error(`[CAS] ${name} failed: ${error.stack || error.message}`);
			const [code, message] = ERRORS.INTERNAL;
			throw new SoapError(code, `${message}: Unexpected error`);
		}
	};
}

module.exports = {
	service: 'cas',
	// cleaninty parses ServiceStandbyMode on every service (only ECS requires it); shopdeck leaves it
	// out of CAS. It is sent so the cas.standbyMode setting reaches consoles.
	standbyField: true,
	ERRORS,
	actions: Object.fromEntries(Object.entries(actions).map(([name, handler]) => [name, wrap(name, handler)]))
};
