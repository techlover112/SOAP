// CAS (CatalogingSOAP) catalogue tables.
//
// Wire facts (research notes): CAS listings return Items / Titles / Contents elements of
// { TitleId, Contents*{TitleIncluded, ContentIndex*}, Attributes*{Name, Value},
//   Ratings*{Name, Rating, Age, Descriptors}, Prices*{ItemId, Price{Amount, Currency},
//   Limits*{Limits, LimitKind}, LicenseKind} } (cleaninty cas.py:226-370, shopdeck item.xml).
// Formats that no client documents are stored generically (JSON name/value lists) so an
// operator can shape them without a schema change.
//
// Conventions: platform 'wup' | 'ctr' ('*' = every platform where allowed); title IDs are 16
// upper-case hex digits; JSON columns hold arrays (NULL = empty); amounts in cas_items /
// pricings are text ("1000" = smallest currency unit, "10.50" = major units, like ECS
// parseAmount); cash replenish amounts are integers in the smallest unit (like ECS balances).

module.exports = {
	up(db) {
		db.exec(`
			-- Purchasable items (ListItems, ListTitles Prices, ECS purchase prices).
			--   item_id         ItemId sent to consoles (s32, unique per platform)
			--   license_kind    LicenseKind; 3DS NIM accepts PERMANENT, DEMO, TRIAL, RENTAL, SUBSCRIPT, SERVICE
			--   price_amount    "1000" (smallest unit) or "10.50"; written as ecs.amountFormat says
			--   currency        NULL = the console's own currency
			--   limits          JSON [{ "Limits": 1, "LimitKind": "PR" }] (Limits u32, LimitKind <= 4 chars)
			--   attributes      JSON [{ "Name": "...", "Value": "..." }] sent after the built-in ones
			--   ratings         JSON [{ "Name": "ESRB", "Rating": "E", "Age": 6, "Descriptors": "" }]
			--   title_included / content_indexes   the Contents element (whole title and/or content indexes)
			--   title_version   TitleVersion attribute (NULL = from the title database / TMD)
			--   countries       JSON ["US", "CA"]; NULL = sold everywhere
			CREATE TABLE cas_items (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				item_id INTEGER NOT NULL CHECK (item_id BETWEEN 0 AND 2147483647),
				title_id TEXT NOT NULL,
				item_code TEXT,
				name TEXT,
				license_kind TEXT NOT NULL DEFAULT 'PERMANENT'
					CHECK (license_kind IN ('PERMANENT', 'DEMO', 'TRIAL', 'RENTAL', 'SUBSCRIPT', 'SERVICE')),
				price_amount TEXT NOT NULL DEFAULT '0',
				currency TEXT,
				limits TEXT,
				attributes TEXT,
				ratings TEXT,
				title_included INTEGER NOT NULL DEFAULT 1,
				content_indexes TEXT,
				title_version INTEGER,
				initial_purchase_only INTEGER NOT NULL DEFAULT 0,
				visible INTEGER NOT NULL DEFAULT 1,
				countries TEXT,
				sort INTEGER NOT NULL DEFAULT 0,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (platform, item_id)
			);
			CREATE INDEX cas_items_title ON cas_items (platform, title_id);

			-- Extra Attributes / Ratings for ListTitles(Ex) entries (the titles themselves come from
			-- the titles table and from cas_items).
			CREATE TABLE cas_title_attributes (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				title_id TEXT NOT NULL,
				attributes TEXT,
				ratings TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (platform, title_id)
			);

			-- Content sets (ListContentSets / ListContentSetsEx): part of a title (whole title and/or
			-- content indexes) with attributes, ratings and the items that sell it.
			CREATE TABLE cas_content_sets (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				title_id TEXT NOT NULL,
				name TEXT NOT NULL,
				title_included INTEGER NOT NULL DEFAULT 0,
				content_indexes TEXT,
				attributes TEXT,
				ratings TEXT,
				visible INTEGER NOT NULL DEFAULT 1,
				sort INTEGER NOT NULL DEFAULT 0,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX cas_content_sets_title ON cas_content_sets (platform, title_id);

			CREATE TABLE cas_content_set_items (
				content_set_id INTEGER NOT NULL REFERENCES cas_content_sets(id) ON DELETE CASCADE,
				item_ref INTEGER NOT NULL REFERENCES cas_items(id) ON DELETE CASCADE,
				PRIMARY KEY (content_set_id, item_ref)
			);

			-- Content set groups (ListContentSetGroups -> AttributeGroups { Name, Size }).
			--   title_id  NULL = not tied to one title
			--   size      Size sent to consoles; NULL = number of visible member content sets
			CREATE TABLE cas_content_set_groups (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				title_id TEXT,
				name TEXT NOT NULL,
				size INTEGER,
				sort INTEGER NOT NULL DEFAULT 0,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);

			CREATE TABLE cas_content_set_group_members (
				group_id INTEGER NOT NULL REFERENCES cas_content_set_groups(id) ON DELETE CASCADE,
				content_set_id INTEGER NOT NULL REFERENCES cas_content_sets(id) ON DELETE CASCADE,
				PRIMARY KEY (group_id, content_set_id)
			);

			-- Messages (GetMessages). language / country NULL = every language / country;
			-- starts_at / ends_at NULL = no limit.
			CREATE TABLE cas_messages (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL DEFAULT '*' CHECK (platform IN ('*', 'wup', 'ctr')),
				language TEXT,
				country TEXT,
				type TEXT NOT NULL DEFAULT 'INFO',
				text TEXT NOT NULL,
				starts_at INTEGER,
				ends_at INTEGER,
				enabled INTEGER NOT NULL DEFAULT 1,
				sort INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);

			-- Points pricings (ListPointsPricings): how much it costs to buy a number of points.
			CREATE TABLE cas_points_pricings (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL DEFAULT '*' CHECK (platform IN ('*', 'wup', 'ctr')),
				country TEXT,
				item_id INTEGER NOT NULL CHECK (item_id BETWEEN 0 AND 2147483647),
				points INTEGER NOT NULL CHECK (points >= 0),
				price_amount TEXT NOT NULL,
				currency TEXT,
				license_kind TEXT NOT NULL DEFAULT 'SERVICE'
					CHECK (license_kind IN ('PERMANENT', 'DEMO', 'TRIAL', 'RENTAL', 'SUBSCRIPT', 'SERVICE')),
				enabled INTEGER NOT NULL DEFAULT 1,
				sort INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);

			-- Amounts offered when adding funds (ListCashReplenishAmounts), smallest currency unit.
			CREATE TABLE cas_cash_replenish_amounts (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL DEFAULT '*' CHECK (platform IN ('*', 'wup', 'ctr')),
				country TEXT,
				currency TEXT NOT NULL,
				amount INTEGER NOT NULL CHECK (amount > 0),
				enabled INTEGER NOT NULL DEFAULT 1,
				sort INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);

			-- Items an eCard type (ListECardItems ECardIdentifier, kind ECardTypeCode) can buy.
			CREATE TABLE cas_ecard_items (
				id INTEGER PRIMARY KEY,
				ecard_type TEXT NOT NULL,
				item_ref INTEGER NOT NULL REFERENCES cas_items(id) ON DELETE CASCADE,
				sort INTEGER NOT NULL DEFAULT 0,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (ecard_type, item_ref)
			);

			-- Price of an item when paid with an eCard type (ListECardItemPricings, and the Prices
			-- of ListECardItems). license_kind / limits NULL = the item's own.
			CREATE TABLE cas_ecard_item_pricings (
				id INTEGER PRIMARY KEY,
				ecard_type TEXT NOT NULL,
				item_ref INTEGER NOT NULL REFERENCES cas_items(id) ON DELETE CASCADE,
				price_amount TEXT NOT NULL DEFAULT '0',
				currency TEXT,
				license_kind TEXT
					CHECK (license_kind IS NULL OR license_kind IN ('PERMANENT', 'DEMO', 'TRIAL', 'RENTAL', 'SUBSCRIPT', 'SERVICE')),
				limits TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (ecard_type, item_ref)
			);

			-- GetCountryMigrateAttributes per country ('*' = every other country).
			-- attributes: JSON [{ Name, Value }] sent after the two flags (empty by default).
			CREATE TABLE cas_country_migrate_attributes (
				id INTEGER PRIMARY KEY,
				country TEXT NOT NULL UNIQUE,
				enable_migrate_title INTEGER NOT NULL DEFAULT 1,
				enable_migrate_account INTEGER NOT NULL DEFAULT 1,
				attributes TEXT,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
		`);
	}
};
