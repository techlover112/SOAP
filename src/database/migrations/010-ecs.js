// ECS (ECommerceSOAP) tables: eCards and balance transactions.
//
// Amounts are integers in the smallest currency unit (cents for USD/EUR,
// yen for JPY), the same unit as devices.balance. Purchases of titles are
// recorded in the core purchases table; ecs_transactions records every
// change to an account balance (eCard redemptions, top-ups, charges for
// purchases, admin adjustments).

module.exports = {
	up(db) {
		db.exec(`
			-- Prepaid / download codes the operator hands out ("eCards").
			--   points: adds amount (in currency, or the account's own currency when NULL) to the balance
			--   title:  pays for title_id in AccountPurchaseTitle / DownloadExpressETicket
			--   item:   pays for CAS item item_id
			-- Redeeming never creates tickets: a title/item card only works when the ticket
			-- library already holds a personal ticket for that console.
			CREATE TABLE ecs_ecards (
				id INTEGER PRIMARY KEY,
				code TEXT NOT NULL UNIQUE,
				platform TEXT NOT NULL DEFAULT '*' CHECK (platform IN ('*', 'wup', 'ctr')),
				type TEXT NOT NULL DEFAULT 'points' CHECK (type IN ('points', 'title', 'item')),
				amount INTEGER,
				currency TEXT,
				title_id TEXT,
				item_id INTEGER,
				uses INTEGER NOT NULL DEFAULT 0,
				max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
				-- active: can be redeemed; used: every use consumed; disabled: blocked by an admin
				status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'used', 'disabled')),
				expires_at INTEGER,
				redeemed_by INTEGER REFERENCES devices(id) ON DELETE SET NULL,
				redeemed_at INTEGER,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX ecs_ecards_status ON ecs_ecards (status);

			-- Balance history. amount is the signed change; balance_after the balance once applied.
			-- type: ECARD, REPLENISH, PURCHGAME, ADJUST (admin) ... (sent to consoles as Transactions/Type)
			-- purchase_ref links a charge to the purchase record it paid for.
			CREATE TABLE ecs_transactions (
				id INTEGER PRIMARY KEY,
				transaction_id TEXT NOT NULL UNIQUE,
				device_ref INTEGER REFERENCES devices(id) ON DELETE SET NULL,
				type TEXT NOT NULL,
				amount INTEGER NOT NULL DEFAULT 0,
				currency TEXT,
				balance_after INTEGER,
				item_id INTEGER,
				title_id TEXT,
				ecard_ref INTEGER REFERENCES ecs_ecards(id) ON DELETE SET NULL,
				purchase_ref INTEGER REFERENCES purchases(id) ON DELETE SET NULL,
				-- 32 hex digits, sent as ReferenceId in AccountListPurchaseHistory
				reference TEXT,
				note TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX ecs_transactions_device ON ecs_transactions (device_ref, created_at);
		`);
	}
};
