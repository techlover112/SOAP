// Title database: metadata about titles (name, publisher, version, size...).
// The files themselves live in the raw CDN folder (app.titles); this service
// keeps the "titles" table in step with it.
//
//   app.services.titleDb.get(id)                    row by id
//   app.services.titleDb.get(platform, titleId)     row by platform + title ID
//   app.services.titleDb.list({ platform, category, q, enabled, limit, offset, sort, order })
//                                                    -> { items, total } (items carry on_disk/tickets/purchases/downloads)
//   app.services.titleDb.create(values) / update(id, values) / delete(id, { deleteFiles })
//   app.services.titleDb.upsertFromDisk(platform, titleId)   category/version/size from title.tmd
//   app.services.titleDb.scanDisk()                  upsert every title folder found on disk
//
// Rows keep SQLite's representation (enabled is 0/1). Errors carry an HTTP
// .status (400 invalid input, 404 unknown title, 409 duplicate).

const fs = require('fs');
const {
	PLATFORMS,
	CATEGORIES,
	isPlatform,
	normalizeTitleId,
	platformForTitleId,
	categoryForTitleId
} = require('../lib/platforms');

class TitleDbError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}

// Metadata columns an admin may set (category is always derived from the title ID)
const METADATA_COLUMNS = ['name', 'publisher', 'description', 'region', 'product_code', 'version', 'size', 'icon_url', 'enabled', 'notes'];

// Sortable columns for list() (fixed allowlist; never user text in SQL)
const SORTS = {
	title_id: ['t.title_id'],
	name: ['t.name IS NULL', 't.name COLLATE NOCASE'],
	publisher: ['t.publisher IS NULL', 't.publisher COLLATE NOCASE'],
	platform: ['t.platform'],
	category: ['t.category'],
	version: ['t.version'],
	size: ['t.size'],
	downloads: ['downloads'],
	tickets: ['tickets'],
	purchases: ['purchases'],
	created_at: ['t.created_at'],
	updated_at: ['t.updated_at']
};

// Per-title counters joined onto list/detail rows. Uses the (platform, title_id)
// indexes of tickets, purchases and cdn_stats.
const COUNTERS_SQL = `
	(SELECT COUNT(*) FROM tickets k WHERE k.platform = t.platform AND k.title_id = t.title_id) AS tickets,
	(SELECT COUNT(*) FROM purchases p WHERE p.platform = t.platform AND p.title_id = t.title_id AND p.status = 'active') AS purchases,
	(SELECT COALESCE(SUM(s.downloads), 0) FROM cdn_stats s WHERE s.platform = t.platform AND s.title_id = t.title_id) AS downloads`;

/** Escape LIKE wildcards in user text (used with ESCAPE '\'). */
function likePattern(text) {
	return `%${String(text).replace(/[\\%_]/g, character => `\\${character}`)}%`;
}

/**
 * Validate a title ID / platform pair.
 * platform may be omitted ('' / 'auto' / null) when the title ID tells it (0005... Wii U, 0004... 3DS).
 * Returns { titleId, platform, category }.
 */
function resolveIdentity(titleIdInput, platformInput) {
	const titleId = normalizeTitleId(titleIdInput);

	if (!titleId) {
		throw new TitleDbError('title_id must be 16 hexadecimal digits');
	}

	const detected = platformForTitleId(titleId);
	let platform = platformInput === undefined || platformInput === null || platformInput === '' || platformInput === 'auto' ? null : platformInput;

	if (platform !== null && !isPlatform(platform)) {
		throw new TitleDbError('platform must be wup or ctr');
	}

	if (!platform) {
		platform = detected;
	}

	if (!platform) {
		throw new TitleDbError(`Cannot tell the platform of title ${titleId}; choose Wii U or 3DS`);
	}

	// Title IDs starting 0005/0004 belong to one platform; anything else (vWii, DSiWare system
	// titles...) is accepted on the platform the admin picked and filed under "system".
	if (detected && detected !== platform) {
		throw new TitleDbError(`${titleId} is a ${PLATFORMS[detected].name} title ID, not ${PLATFORMS[platform].name}`);
	}

	return { titleId, platform, category: categoryForTitleId(platform, titleId) };
}

function create(app) {
	const { db } = app;

	/** Set of "<platform>/<TITLEID>" for every title folder the CDN would serve. */
	function foldersOnDisk() {
		const set = new Set();

		for (const entry of app.titles.listTitleDirs()) {
			// A folder in the wrong category is not served by the CDN, so it does not count
			if (entry.category === categoryForTitleId(entry.platform, entry.titleId)) {
				set.add(`${entry.platform}/${entry.titleId}`);
			}
		}

		return set;
	}

	function findRow(platform, titleId) {
		const id = normalizeTitleId(titleId);

		return id ? db.get('SELECT * FROM titles WHERE platform = ? AND title_id = ?', [platform, id]) : undefined;
	}

	function requireRow(id) {
		const row = service.get(id);

		if (!row) {
			throw new TitleDbError('Title not found', 404);
		}

		return row;
	}

	function assertUnique(platform, titleId, exceptId = null) {
		const existing = findRow(platform, titleId);

		if (existing && existing.id !== exceptId) {
			throw new TitleDbError(`Title ${titleId} (${PLATFORMS[platform].name}) is already in the title database`, 409);
		}
	}

	/** Only the known metadata columns, undefined meaning "leave unchanged". */
	function pickMetadata(values) {
		const out = {};

		for (const column of METADATA_COLUMNS) {
			if (values[column] !== undefined) {
				out[column] = column === 'enabled' ? (values[column] ? 1 : 0) : values[column];
			}
		}

		return out;
	}

	function insert(identity, metadata) {
		const now = Date.now();
		const row = {
			name: null,
			publisher: null,
			description: null,
			region: null,
			product_code: null,
			version: null,
			size: null,
			icon_url: null,
			enabled: 1,
			notes: null,
			...metadata,
			platform: identity.platform,
			title_id: identity.titleId,
			category: identity.category,
			created_at: now,
			updated_at: now
		};
		const columns = Object.keys(row);
		const id = db.run(`INSERT INTO titles (${columns.join(', ')}) VALUES (${columns.map(column => `:${column}`).join(', ')})`, row).lastInsertRowid;

		return service.get(id);
	}

	function updateColumns(id, values) {
		const entries = Object.entries(values).filter(([, value]) => value !== undefined);

		if (!entries.length) {
			return;
		}

		entries.push(['updated_at', Date.now()]);
		db.run(`UPDATE titles SET ${entries.map(([column]) => `${column} = :${column}`).join(', ')} WHERE id = :__id`, {
			...Object.fromEntries(entries),
			__id: id
		});
	}

	const service = {
		TitleDbError,
		resolveIdentity,
		CATEGORIES,
		SORTS: Object.keys(SORTS),

		/** get(id) or get(platform, titleId). Returns the row or undefined. */
		get(idOrPlatform, titleId) {
			if (titleId !== undefined) {
				return findRow(idOrPlatform, titleId);
			}

			const id = Number(idOrPlatform);

			return Number.isInteger(id) ? db.get('SELECT * FROM titles WHERE id = ?', [id]) : undefined;
		},

		/** Row by platform + title ID (alias of get(platform, titleId)). */
		find(platform, titleId) {
			return findRow(platform, titleId);
		},

		/** A row plus on_disk / tickets / purchases / downloads. */
		details(row, onDisk = null) {
			if (!row) {
				return row;
			}

			const counters = db.get(`SELECT ${COUNTERS_SQL} FROM titles t WHERE t.id = ?`, [row.id]) || { tickets: 0, purchases: 0, downloads: 0 };

			return {
				...row,
				on_disk: onDisk ? onDisk.has(`${row.platform}/${row.title_id}`) : Boolean(app.titles.findTitleDir(row.platform, row.title_id)),
				tickets: counters.tickets,
				purchases: counters.purchases,
				downloads: counters.downloads
			};
		},

		/**
		 * Search the title database.
		 * filters: { platform, category, q (title ID, name, publisher or product code), enabled (bool),
		 *            limit, offset, sort (see SORTS), order ('asc' | 'desc') }
		 * Returns { items, total }.
		 */
		list(filters = {}) {
			const where = [];
			const params = {};

			if (filters.platform) {
				where.push('t.platform = :platform');
				params.platform = filters.platform;
			}

			if (filters.category) {
				where.push('t.category = :category');
				params.category = filters.category;
			}

			if (filters.enabled !== undefined && filters.enabled !== null) {
				where.push('t.enabled = :enabled');
				params.enabled = filters.enabled ? 1 : 0;
			}

			if (filters.q) {
				where.push(`(t.title_id LIKE :q ESCAPE '\\' OR t.name LIKE :q ESCAPE '\\'
					OR t.publisher LIKE :q ESCAPE '\\' OR t.product_code LIKE :q ESCAPE '\\')`);
				params.q = likePattern(filters.q);
			}

			const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
			const direction = String(filters.order).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
			const order = (SORTS[filters.sort] || SORTS.title_id).map(expression => `${expression} ${direction}`).join(', ');
			const limit = Math.max(1, Math.min(Number(filters.limit) || 100, 1000));
			const offset = Math.max(0, Number(filters.offset) || 0);

			const total = db.get(`SELECT COUNT(*) AS count FROM titles t ${clause}`, params).count;
			const rows = db.all(`SELECT t.*, ${COUNTERS_SQL} FROM titles t ${clause}
				ORDER BY ${order}, t.platform, t.title_id LIMIT :limit OFFSET :offset`, { ...params, limit, offset });
			const onDisk = rows.length ? foldersOnDisk() : new Set();

			return {
				items: rows.map(row => ({ ...row, on_disk: onDisk.has(`${row.platform}/${row.title_id}`) })),
				total
			};
		},

		/** CDN download counters for a title, one row per file kind. */
		stats(platform, titleId) {
			return db.all('SELECT file, downloads, last_download_at FROM cdn_stats WHERE platform = ? AND title_id = ? ORDER BY file', [
				platform, normalizeTitleId(titleId)
			]);
		},

		/**
		 * Add a title. values: { title_id, platform?, name, publisher, description, region, product_code,
		 * version, size, icon_url, enabled, notes }. Version and size default to the title.tmd on disk.
		 */
		create(values = {}) {
			const identity = resolveIdentity(values.title_id, values.platform);
			assertUnique(identity.platform, identity.titleId);

			const metadata = pickMetadata(values);

			if (metadata.version === undefined || metadata.version === null || metadata.size === undefined || metadata.size === null) {
				const tmd = app.titles.readTmd(identity.platform, identity.titleId);

				if (tmd) {
					metadata.version = metadata.version === undefined || metadata.version === null ? tmd.titleVersion : metadata.version;
					metadata.size = metadata.size === undefined || metadata.size === null ? tmd.rawSize : metadata.size;
				}
			}

			return insert(identity, metadata);
		},

		/** Change a title's metadata (and optionally its title ID / platform). Returns the new row. */
		update(id, values = {}) {
			const row = requireRow(id);
			const changes = pickMetadata(values);

			const hasTitleId = values.title_id !== undefined && values.title_id !== null && values.title_id !== '';
			const hasPlatform = values.platform !== undefined && values.platform !== null && values.platform !== '' && values.platform !== 'auto';

			if (hasTitleId || hasPlatform) {
				const titleId = hasTitleId ? values.title_id : row.title_id;
				// A new title ID brings its own platform (0005 Wii U, 0004 3DS); otherwise keep the current one
				const platform = hasPlatform ? values.platform : (platformForTitleId(normalizeTitleId(titleId)) || row.platform);
				const identity = resolveIdentity(titleId, platform);
				assertUnique(identity.platform, identity.titleId, row.id);
				Object.assign(changes, { title_id: identity.titleId, platform: identity.platform, category: identity.category });
			}

			updateColumns(row.id, changes);

			return service.get(row.id);
		},

		/**
		 * Remove a title from the database. With deleteFiles, its folder in the raw CDN is deleted too.
		 * Returns { title, filesDeleted, directory }.
		 */
		delete(id, { deleteFiles = false } = {}) {
			const row = requireRow(id);
			let directory = null;
			let filesDeleted = false;

			if (deleteFiles) {
				const dir = app.titles.findTitleDir(row.platform, row.title_id);

				if (dir) {
					directory = app.titles.relative(dir);
					// Re-check through the path guard (refuses anything that escapes the titles root)
					fs.rmSync(app.titles.resolve(directory), { recursive: true, force: true });
					filesDeleted = true;
				}
			}

			db.run('DELETE FROM titles WHERE id = ?', [row.id]);

			return { title: row, filesDeleted, directory };
		},

		/**
		 * Create or refresh a title's row from its folder: category from the title ID,
		 * version (titleVersion) and size (sum of content sizes) from title.tmd.
		 * Existing metadata (name, publisher...) is kept.
		 * Returns { title, created, updated, tmd, warning }.
		 */
		upsertFromDisk(platform, titleId) {
			const identity = resolveIdentity(titleId, platform);
			const tmd = app.titles.readTmd(identity.platform, identity.titleId);
			const values = { category: identity.category };
			let warning;

			if (tmd) {
				values.version = tmd.titleVersion;
				values.size = tmd.rawSize;

				if (normalizeTitleId(tmd.titleId) !== identity.titleId) {
					warning = `title.tmd is for title ${tmd.titleId}, not ${identity.titleId}`;
				}
			} else if (app.titles.findTitleFile(identity.platform, identity.titleId, 'title.tmd')) {
				warning = 'title.tmd could not be parsed';
			}

			const existing = findRow(identity.platform, identity.titleId);

			if (!existing) {
				return { title: insert(identity, values), created: true, updated: false, tmd: Boolean(tmd), warning };
			}

			const changed = Object.fromEntries(Object.entries(values).filter(([column, value]) => existing[column] !== value));
			const updated = Object.keys(changed).length > 0;

			if (updated) {
				updateColumns(existing.id, changed);
			}

			return { title: updated ? service.get(existing.id) : existing, created: false, updated, tmd: Boolean(tmd), warning };
		},

		/**
		 * Upsert every title folder in the raw CDN.
		 * Returns { created, updated, unchanged, titles, misplaced: [{ directory, expected }], failed: [{ directory, error }] }.
		 */
		scanDisk() {
			const result = { created: 0, updated: 0, unchanged: 0, titles: [], misplaced: [], failed: [] };
			const seen = new Set();

			// One transaction: thousands of folders import in a fraction of a second
			db.transaction(() => {
				for (const entry of app.titles.listTitleDirs()) {
					const expected = categoryForTitleId(entry.platform, entry.titleId);

					if (entry.category !== expected) {
						result.misplaced.push({ directory: entry.directory, expected: `${entry.platform}/${expected}/${entry.titleId}` });
						continue;
					}

					const key = `${entry.platform}/${entry.titleId}`;

					// Folder names differing only in case are the same title
					if (seen.has(key)) {
						continue;
					}

					seen.add(key);

					try {
						const outcome = service.upsertFromDisk(entry.platform, entry.titleId);

						if (outcome.created) {
							result.created++;
						} else if (outcome.updated) {
							result.updated++;
						} else {
							result.unchanged++;
						}

						result.titles.push(outcome.title);
					} catch (error) {
						result.failed.push({ directory: entry.directory, error: error.message });
					}
				}
			});

			return result;
		}
	};

	return service;
}

module.exports = {
	create,
	resolveIdentity,
	TitleDbError,
	METADATA_COLUMNS
};
