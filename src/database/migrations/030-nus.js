// NUS (NetUpdateSOAP) system update lists and title hashes.
//
// A console asks NUS for "the system titles for my console type and region".
// Lists are stored per platform, console variant and region; '*' rows apply to
// every variant / region of the platform and more specific rows override them
// (see services/nus.js for the merge rules).
//
//   variant: '*' | 'ctr' (Old 3DS) | 'ktr' (New 3DS) | 'wup' (Wii U) | 'vwii' (Wii U in vWii mode,
//            VirtualDeviceType 7). Codenames follow ihaveamac/nusserver.
//   region:  '*' | JPN | USA | EUR | KOR | TWN | CHN (the RegionId consoles send)
//   *_size:  NULL = computed from the files in titles/<platform>/system/<TITLEID>
//            (TMD, cetk / ticket library, content sizes); a number overrides it.

module.exports = {
	up(db) {
		db.exec(`
			CREATE TABLE nus_titles (
				id INTEGER PRIMARY KEY,
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				variant TEXT NOT NULL DEFAULT '*',
				region TEXT NOT NULL DEFAULT '*' CHECK (region IN ('*', 'JPN', 'USA', 'EUR', 'KOR', 'TWN', 'CHN')),
				title_id TEXT NOT NULL,
				version INTEGER NOT NULL CHECK (version BETWEEN 0 AND 65535),
				fs_size INTEGER CHECK (fs_size IS NULL OR fs_size >= 0),
				ticket_size INTEGER CHECK (ticket_size IS NULL OR ticket_size >= 0),
				tmd_size INTEGER CHECK (tmd_size IS NULL OR tmd_size >= 0),
				raw_size INTEGER CHECK (raw_size IS NULL OR raw_size >= 0),
				enabled INTEGER NOT NULL DEFAULT 1,
				notes TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				CHECK ((platform = 'ctr' AND variant IN ('*', 'ctr', 'ktr')) OR (platform = 'wup' AND variant IN ('*', 'wup', 'vwii'))),
				UNIQUE (platform, variant, region, title_id)
			);
			CREATE INDEX nus_titles_lookup ON nus_titles (platform, variant, region);
			CREATE INDEX nus_titles_title ON nus_titles (platform, title_id);

			-- TitleHash per console type and region (rows only exist once an admin changed something).
			-- mode auto: hash of the effective title list (+ salt, so "regenerate" can change it);
			-- mode manual: value is sent as-is.
			CREATE TABLE nus_title_hashes (
				platform TEXT NOT NULL CHECK (platform IN ('wup', 'ctr')),
				variant TEXT NOT NULL CHECK (variant IN ('ctr', 'ktr', 'wup', 'vwii')),
				region TEXT NOT NULL CHECK (region IN ('JPN', 'USA', 'EUR', 'KOR', 'TWN', 'CHN')),
				mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'manual')),
				value TEXT,
				salt TEXT,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (platform, variant, region)
			);
		`);
	}
};
