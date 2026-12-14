// Core schema shared by every feature area.
//
// Conventions: timestamps are milliseconds since the epoch (INTEGER);
// title IDs are 16 upper-case hex digits; ticket IDs are 64-bit values stored
// as decimal strings (the form consoles use in TIVs); platform is 'wup' or 'ctr'.

module.exports = {
	up(db) {
		db.exec(`
			CREATE TABLE settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);

			-- Web UI administrators
			CREATE TABLE admin_users (
				id INTEGER PRIMARY KEY,
				username TEXT NOT NULL UNIQUE COLLATE NOCASE,
				password_hash TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				last_login_at INTEGER
			);

			CREATE TABLE admin_sessions (
				token_hash TEXT PRIMARY KEY,
				user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
				csrf_token TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				ip TEXT,
				user_agent TEXT
			);

			-- Every SOAP request (trimmed to soap.logRetention rows)
			CREATE TABLE soap_log (
				id INTEGER PRIMARY KEY,
				created_at INTEGER NOT NULL,
				platform TEXT,
				service TEXT NOT NULL,
				action TEXT,
				device_id TEXT,
				account_id TEXT,
				error_code INTEGER,
				error_message TEXT,
				http_status INTEGER NOT NULL,
				duration_ms INTEGER,
				ip TEXT,
				user_agent TEXT,
				host TEXT,
				handled INTEGER NOT NULL DEFAULT 1,
				request_xml TEXT,
				response_xml TEXT
			);
			CREATE INDEX soap_log_created ON soap_log (created_at);
			CREATE INDEX soap_log_action ON soap_log (service, action);
			CREATE INDEX soap_log_device ON soap_log (device_id);

			-- Admin-defined response tweaks per action (append XML, replace the body, or force an error)
			CREATE TABLE soap_overrides (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL DEFAULT '*' CHECK (platform IN ('*', 'wup', 'ctr')),
				service TEXT NOT NULL CHECK (service IN ('nus', 'ias', 'ecs', 'cas')),
				action TEXT NOT NULL,
				mode TEXT NOT NULL DEFAULT 'append' CHECK (mode IN ('append', 'replace')),
				xml TEXT NOT NULL DEFAULT '',
				error_code INTEGER,
				error_message TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX soap_overrides_lookup ON soap_overrides (service, action, platform);

			-- Title database (metadata about titles; the files themselves live in titles/)
			CREATE TABLE titles (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				title_id TEXT NOT NULL,
				category TEXT NOT NULL CHECK (category IN ('title', 'patch', 'aoc', 'demo', 'system')),
				name TEXT,
				publisher TEXT,
				description TEXT,
				region TEXT,
				product_code TEXT,
				version INTEGER,
				size INTEGER,
				icon_url TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (platform, title_id)
			);

			-- Consoles known to IAS/ECS (one row per DeviceId). account_id is assigned on registration.
			CREATE TABLE devices (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				device_id TEXT NOT NULL UNIQUE,
				console_id TEXT,
				account_id TEXT UNIQUE,
				-- Raw token handed out by IAS; consoles send it back as "ST-<token>" or "WT-<md5(token)>"
				device_token TEXT,
				device_token_md5 TEXT,
				device_token_expired INTEGER NOT NULL DEFAULT 0,
				-- U unregistered, R registered, T registered by account transfer, P transfer pending
				status TEXT NOT NULL DEFAULT 'U' CHECK (status IN ('R', 'U', 'T', 'P')),
				serial_no TEXT,
				region TEXT,
				country TEXT,
				language TEXT,
				balance INTEGER NOT NULL DEFAULT 0,
				currency TEXT,
				eula_version INTEGER,
				ivs_data TEXT,
				ivs_sync_flag INTEGER NOT NULL DEFAULT 0,
				ivs_updated_at INTEGER,
				device_cert TEXT,
				challenge TEXT,
				challenge_expires_at INTEGER,
				account_attributes TEXT,
				external_accounts TEXT,
				-- System transfer (IAS MoveAccount / AccountTransfer)
				transfer_from_ref INTEGER REFERENCES devices(id) ON DELETE SET NULL,
				move_account_times INTEGER NOT NULL DEFAULT 0,
				last_moved_at INTEGER,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				registered_at INTEGER,
				last_seen_at INTEGER
			);
			CREATE INDEX devices_console ON devices (platform, console_id);
			CREATE INDEX devices_token ON devices (device_token);
			CREATE INDEX devices_token_md5 ON devices (device_token_md5);

			-- Ticket library: the actual ticket files (personal tickets and common tickets/cetk)
			CREATE TABLE tickets (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				ticket_id TEXT NOT NULL,
				title_id TEXT NOT NULL,
				title_version INTEGER,
				console_id TEXT,
				account_id TEXT,
				kind TEXT NOT NULL CHECK (kind IN ('personal', 'common')),
				format_version INTEGER,
				size INTEGER NOT NULL,
				sha256 TEXT NOT NULL UNIQUE,
				data BLOB NOT NULL,
				source TEXT,
				notes TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX tickets_ticket_id ON tickets (ticket_id);
			CREATE INDEX tickets_title ON tickets (platform, title_id);

			-- Known tickets / purchase records. A record ties a ticket ID (the "TIV" a console
			-- syncs) to a title, an owning device and the ticket file that is served for it.
			CREATE TABLE purchases (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				ticket_id TEXT NOT NULL UNIQUE,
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
			CREATE INDEX purchases_device ON purchases (device_ref, status);
			CREATE INDEX purchases_title ON purchases (platform, title_id);

			-- Ticket IDs consoles asked for that the server does not know (shown in the web UI)
			CREATE TABLE unknown_ticket_requests (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL,
				ticket_id TEXT NOT NULL,
				device_id TEXT NOT NULL DEFAULT '',
				action TEXT,
				request_count INTEGER NOT NULL DEFAULT 1,
				first_seen_at INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL,
				UNIQUE (platform, ticket_id, device_id)
			);

			-- Download counters for the CDN
			CREATE TABLE cdn_stats (
				platform TEXT NOT NULL,
				title_id TEXT NOT NULL,
				file TEXT NOT NULL,
				downloads INTEGER NOT NULL DEFAULT 0,
				last_download_at INTEGER,
				PRIMARY KEY (platform, title_id, file)
			);
		`);
	}
};
