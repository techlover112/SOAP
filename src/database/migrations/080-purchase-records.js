// Purchase records per console instead of per ticket ID.
//
// A personal ticket belongs to one record, but a common ticket (console ID 0) can back any
// number of records, one per console. The old table had UNIQUE (ticket_id), which allowed one.
//
// Ticket IDs are not unique across titles (common tickets may all carry ID 0), so the owner index
// covers the title as well. purchase_counter is the last number given to a record when
// ecs.numberCommonTicketRecords is on.

const crypto = require('crypto');

module.exports = {
	up(db) {
		// Dropping the old table clears ecs_transactions.purchase_ref (ON DELETE SET NULL): put it back after
		const references = db.all('SELECT id, purchase_ref FROM ecs_transactions WHERE purchase_ref IS NOT NULL');

		// Without the index and with references left, the drop would scan the transactions once per record
		db.exec(`
			CREATE INDEX ecs_transactions_purchase ON ecs_transactions (purchase_ref);
			UPDATE ecs_transactions SET purchase_ref = NULL;
		`);

		db.exec(`
			CREATE TABLE purchases_new (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				ticket_id TEXT NOT NULL,
				-- 1: made from a common ticket with a server-given number instead of the ID in its file
				numbered INTEGER NOT NULL DEFAULT 0,
				tiv_version INTEGER NOT NULL DEFAULT 0,
				title_id TEXT NOT NULL,
				device_ref INTEGER REFERENCES devices(id) ON DELETE SET NULL,
				ticket_ref INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
				item_id INTEGER,
				transaction_id TEXT,
				price_amount TEXT,
				currency TEXT,
				license_kind TEXT NOT NULL DEFAULT 'PERMANENT',
				limits TEXT,
				status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'deleted')),
				purchased_at INTEGER NOT NULL,
				source TEXT,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			INSERT INTO purchases_new (id, platform, ticket_id, tiv_version, title_id, device_ref, ticket_ref, item_id, transaction_id,
					price_amount, currency, license_kind, limits, status, purchased_at, source, notes, created_at, updated_at)
				SELECT id, platform, ticket_id, tiv_version, title_id, device_ref, ticket_ref, item_id, transaction_id,
					price_amount, currency, license_kind, limits, status, purchased_at, source, notes, created_at, updated_at
				FROM purchases;
			DROP TABLE purchases;
			ALTER TABLE purchases_new RENAME TO purchases;

			CREATE INDEX purchases_device ON purchases (device_ref, status);
			CREATE INDEX purchases_title ON purchases (platform, title_id);
			CREATE INDEX purchases_ticket ON purchases (ticket_id, title_id);
			CREATE INDEX purchases_ticket_ref ON purchases (ticket_ref);
			CREATE UNIQUE INDEX purchases_owner ON purchases (device_ref, ticket_id, title_id) WHERE device_ref IS NOT NULL;

			CREATE TABLE purchase_counter (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL);
			INSERT INTO purchase_counter VALUES (1, 0);
			CREATE INDEX tickets_ticket_title ON tickets (ticket_id, title_id);
		`);

		for (const row of references) {
			db.run('UPDATE ecs_transactions SET purchase_ref = ? WHERE id = ?', [row.purchase_ref, row.id]);
		}

		// Personal tickets are only served through their record now; give the ones without a record theirs
		const orphans = db.all(`SELECT t.id, t.platform, t.ticket_id, t.title_id, t.console_id FROM tickets t
			WHERE t.kind = 'personal' AND NOT EXISTS (
				SELECT 1 FROM purchases p WHERE p.ticket_id = t.ticket_id AND p.title_id = t.title_id) ORDER BY t.id`);
		const seen = new Set();
		const now = Date.now();

		for (const ticket of orphans) {
			const key = `${ticket.ticket_id}/${ticket.title_id}`;

			if (seen.has(key)) {
				continue;
			}

			seen.add(key);
			const device = ticket.console_id
				? db.get('SELECT id FROM devices WHERE platform = ? AND console_id = ? ORDER BY id LIMIT 1', [ticket.platform, ticket.console_id])
				: null;

			db.run(`INSERT INTO purchases (platform, ticket_id, title_id, device_ref, ticket_ref, transaction_id, purchased_at, source, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, 'upgrade', ?, ?)`, [
				ticket.platform, ticket.ticket_id, ticket.title_id, device ? device.id : null, ticket.id,
				(crypto.randomBytes(8).readBigUInt64BE() & 0x7FFFFFFFFFFFFFFFn).toString(), now, now, now
			]);
		}
	}
};
