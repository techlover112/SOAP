// Pushmore automatic title delivery (Wii U): delivery-task lists, their published
// revisions, the consoles that poll them and the country -> list mapping.
//
// Wire contract (see src/pushmore/index.js and src/services/pushmore.js):
//   GET /pushmore/r/<token>                     24-byte revision record (device + country list pairs)
//   GET /pushmo/d/<token>/<deviceRevision>      device list XML (published snapshot)
//   GET /pushmo/c/<countryListId>/<revision>    country list XML (published snapshot)
//
// Conventions: list IDs and revisions are unsigned 32-bit integers (0xFFFFFFFF is the
// "not advertised" sentinel of the revision record, so a list can never use it);
// task IDs and account IDs are unsigned 64-bit values stored as decimal strings;
// title IDs are 16 upper-case hex digits (the XML carries them in decimal).

module.exports = {
	up(db) {
		db.exec(`
			-- One row per delivery-task list. kind 'device' lists are assigned to console tokens,
			-- kind 'country' lists to countries. list_id is the ID written in the revision record
			-- and in <taskList listId>. current_revision is the advertised revision (NULL until the
			-- first publish); the advertised pair always comes from pushmore_revisions.
			CREATE TABLE pushmore_lists (
				id INTEGER PRIMARY KEY,
				kind TEXT NOT NULL CHECK (kind IN ('device', 'country')),
				list_id INTEGER NOT NULL CHECK (list_id >= 0 AND list_id < 4294967295),
				name TEXT NOT NULL,
				notes TEXT,
				current_revision INTEGER CHECK (current_revision IS NULL OR (current_revision >= 0 AND current_revision <= 4294967295)),
				published_at INTEGER,
				enabled INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (kind, list_id)
			);

			-- The editable draft of a list (published revisions are immutable snapshots).
			--   add_on_indices  JSON array of unsigned 16-bit values (max 64), NULL = no <addOnContents>
			--   title_tag       CDATA text (< 1024 bytes UTF-8), NULL = no <titleTag>
			--   dummy_info      JSON object (see services/pushmore.js), NULL = no <dummyInfo>
			--   account_type    NULL = no <account>; otherwise none | network | device (+ account_id)
			CREATE TABLE pushmore_tasks (
				id INTEGER PRIMARY KEY,
				list_ref INTEGER NOT NULL REFERENCES pushmore_lists(id) ON DELETE CASCADE,
				task_id TEXT NOT NULL,
				title_id TEXT NOT NULL,
				title_version INTEGER NOT NULL DEFAULT 0,
				title_type INTEGER NOT NULL DEFAULT 0 CHECK (title_type BETWEEN 0 AND 255),
				task_type INTEGER NOT NULL DEFAULT 0 CHECK (task_type BETWEEN 0 AND 255),
				is_dummy INTEGER NOT NULL DEFAULT 0,
				account_type TEXT CHECK (account_type IS NULL OR account_type IN ('none', 'network', 'device')),
				account_id TEXT,
				add_on_indices TEXT,
				title_tag TEXT,
				dummy_info TEXT,
				sort_order INTEGER NOT NULL DEFAULT 0,
				enabled INTEGER NOT NULL DEFAULT 1,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (list_ref, task_id)
			);
			CREATE INDEX pushmore_tasks_list ON pushmore_tasks (list_ref, sort_order);
			CREATE INDEX pushmore_tasks_task_id ON pushmore_tasks (task_id);

			-- Immutable published snapshots: xml holds the exact bytes served for (list, revision).
			-- list_id is the ID written in this snapshot (a list's ID can change between publishes).
			-- source: draft (normal publish), trial (spec section 6 helpers), import.
			CREATE TABLE pushmore_revisions (
				id INTEGER PRIMARY KEY,
				list_ref INTEGER NOT NULL REFERENCES pushmore_lists(id) ON DELETE CASCADE,
				list_id INTEGER NOT NULL,
				revision INTEGER NOT NULL CHECK (revision >= 0 AND revision <= 4294967295),
				xml TEXT NOT NULL,
				sha256 TEXT NOT NULL,
				task_count INTEGER NOT NULL,
				source TEXT NOT NULL DEFAULT 'draft',
				note TEXT,
				published_at INTEGER NOT NULL,
				UNIQUE (list_ref, revision)
			);
			CREATE INDEX pushmore_revisions_lookup ON pushmore_revisions (list_id, revision);

			-- Console tokens (the 32 hex digits in /pushmore/r/<token>). Rows are created by the
			-- first revision poll (setting pushmore.recordUnknownConsoles) or by an admin.
			--   device_ref        linked devices row (auto-linked from ECS requests of the same IP, or set by an admin)
			--   link_mode         auto: the server may link it; manual: an admin chose (or cleared) the link
			--   device_list_ref   assigned device list (NULL = the default device list)
			--   country_list_ref  country list override (NULL = by country)
			--   country           country override (NULL = the linked device's / ECS country)
			--   last_*            what the last revision poll advertised (serves in-flight device GETs
			--                     when the assignment changes between the revision and list GETs)
			CREATE TABLE pushmore_consoles (
				id INTEGER PRIMARY KEY,
				token TEXT NOT NULL UNIQUE,
				label TEXT,
				device_ref INTEGER REFERENCES devices(id) ON DELETE SET NULL,
				link_mode TEXT NOT NULL DEFAULT 'auto' CHECK (link_mode IN ('auto', 'manual')),
				linked_at INTEGER,
				link_note TEXT,
				device_list_ref INTEGER REFERENCES pushmore_lists(id) ON DELETE SET NULL,
				country_list_ref INTEGER REFERENCES pushmore_lists(id) ON DELETE SET NULL,
				country TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				notes TEXT,
				created_by TEXT NOT NULL DEFAULT 'console' CHECK (created_by IN ('console', 'admin')),
				first_seen_at INTEGER,
				last_seen_at INTEGER,
				last_ip TEXT,
				last_user_agent TEXT,
				poll_count INTEGER NOT NULL DEFAULT 0,
				last_device_list_ref INTEGER REFERENCES pushmore_lists(id) ON DELETE SET NULL,
				last_device_list_id INTEGER,
				last_device_revision INTEGER,
				last_country_list_ref INTEGER REFERENCES pushmore_lists(id) ON DELETE SET NULL,
				last_country_list_id INTEGER,
				last_country_revision INTEGER,
				last_device_get_at INTEGER,
				last_device_get_revision INTEGER,
				last_device_get_status INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX pushmore_consoles_device ON pushmore_consoles (device_ref);

			-- Country (ISO 3166-1 alpha-2) -> country list. Many countries may share one list.
			CREATE TABLE pushmore_country_assignments (
				country TEXT PRIMARY KEY CHECK (length(country) = 2),
				list_ref INTEGER NOT NULL REFERENCES pushmore_lists(id) ON DELETE CASCADE,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX pushmore_country_assignments_list ON pushmore_country_assignments (list_ref);

			-- Every request to the three console routes (trimmed to pushmore.logRetention rows).
			-- route: revision | device | country, or other for unknown paths under /pushmore and /pushmo.
			CREATE TABLE pushmore_log (
				id INTEGER PRIMARY KEY,
				created_at INTEGER NOT NULL,
				route TEXT NOT NULL,
				method TEXT,
				path TEXT,
				token TEXT,
				list_id INTEGER,
				revision INTEGER,
				http_status INTEGER NOT NULL,
				bytes INTEGER NOT NULL DEFAULT 0,
				ip TEXT,
				user_agent TEXT,
				host TEXT,
				console_ref INTEGER,
				list_ref INTEGER,
				note TEXT
			);
			CREATE INDEX pushmore_log_created ON pushmore_log (created_at);
			CREATE INDEX pushmore_log_token ON pushmore_log (token, created_at);
			CREATE INDEX pushmore_log_ip ON pushmore_log (ip, created_at);
		`);
	}
};
