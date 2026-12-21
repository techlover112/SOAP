// NUS (NetUpdateSOAP): system update title lists, TitleHash values, size
// computation and the response bodies of the three NUS methods.
//
// Lists live in nus_titles (migration 030-nus.js), one row per title and
// scope. A scope is (platform, variant, region):
//   platform  wup | ctr
//   variant   '*' | ctr (Old 3DS) | ktr (New 3DS) | wup (Wii U) | vwii (Wii U in vWii mode)
//   region    '*' | JPN | USA | EUR | KOR | TWN | CHN
// A console gets the "effective list" of its concrete (platform, variant, region):
// every enabled row whose variant is '*' or its variant and whose region is
// '*' or its region; when several rows name the same title, the most specific
// wins (exact > region-specific > variant-specific > '*'/'*'). Region beats
// variant because versions differ per region, while New 3DS-only titles have
// their own title IDs. Disabled rows are ignored.
//
// Sources: kinnay NintendoClients wiki NUS-Server.md (response tags per device
// type), yifanlu's 3DS system updater post (real 3DS NUS captures),
// ihaveamac/nusserver (Fiddler-based replacement server for 3DS/Wii U/vWii),
// yellows8/ninupdates (PHP client of the real NUS), cleaninty (real 3DS client
// built from NIM) and Cemu (real Wii U client).

const fs = require('fs');
const crypto = require('crypto');
const settingsModule = require('../database/settings');
const { PLATFORMS, PLATFORM_IDS, normalizeTitleId, deviceTypeFromDeviceId, consoleIdFromDeviceId } = require('../lib/platforms');
const { SIGNATURE_TYPES, parseTmd, parseTicket, extractTicket, parseCertificates, ticketCertificates } = require('../lib/binary');

settingsModule.define('nus.uploadAuditData', {
	group: 'NUS',
	default: 1,
	description: 'UploadAuditData value sent in GetSystemUpdate (the official servers always send 1).'
});

settingsModule.define('nus.strictVersion', {
	group: 'NUS',
	default: true,
	description: 'Answer requests whose Version is not 1.0 with ErrorCode 1301, as the official NUS does (Cemu: NUS_SOAP_INVALID_VERSION).'
});

settingsModule.define('nus.defaultRegion', {
	group: 'NUS',
	default: 'USA',
	options: ['JPN', 'USA', 'EUR', 'KOR', 'TWN', 'CHN'],
	description: 'Region used when a NUS request has neither a known RegionId nor a known CountryCode.'
});

settingsModule.define('nus.vwiiCerts', {
	group: 'NUS',
	type: 'json',
	default: [],
	description: 'vWii certificate chain (array of base64 certificates: CA00000001, XS00000003) sent with vWii common tickets. When empty, the certificates appended to the titles\' cetk files are used.'
});

const REGIONS = ['JPN', 'USA', 'EUR', 'KOR', 'TWN', 'CHN'];

// Regions shown in the overview per platform (the API accepts all six on both).
// The Wii U was only sold in Japan, the Americas and Europe/Australia.
const PLATFORM_REGIONS = {
	ctr: REGIONS,
	wup: ['JPN', 'USA', 'EUR']
};

// Console variants per platform. Codenames follow ihaveamac/nusserver (nuscommon.py), except
// vWii which nusserver calls "wupv".
const PLATFORM_VARIANTS = {
	ctr: [
		{ variant: 'ctr', label: 'Old 3DS', codename: 'ctr' },
		{ variant: 'ktr', label: 'New 3DS', codename: 'ktr' }
	],
	wup: [
		{ variant: 'wup', label: 'Wii U', codename: 'wup' },
		{ variant: 'vwii', label: 'vWii (Wii mode)', codename: 'wupv' }
	]
};

const VARIANT_LABELS = { '*': 'All consoles', ctr: 'Old 3DS', ktr: 'New 3DS', wup: 'Wii U', vwii: 'vWii (Wii mode)' };

// TitleVersion children per platform, in wire order (kinnay NUS-Server.md: FsSize for device
// types 1/3/4, TicketSize and TMDSize for 4/5/7, RawSize for 5/7; 7 = vWii). The order follows
// the kinnay table and the real 3DS capture (yifanlu: TitleId, Version, FsSize, TicketSize, TMDSize).
const SIZE_FIELDS = {
	ctr: ['FsSize', 'TicketSize', 'TMDSize'],
	wup: ['TicketSize', 'TMDSize', 'RawSize']
};

const SIZE_COLUMNS = {
	FsSize: 'fs_size',
	TicketSize: 'ticket_size',
	TMDSize: 'tmd_size',
	RawSize: 'raw_size'
};

// Ticket sizes without certificates: version 1 tickets (3DS / Wii U) are 0x350 = 848 bytes,
// the size every real 3DS response reports (yifanlu capture) and nusserver/Pretendo hard-code;
// version 0 (Wii / vWii) tickets are 0x2A4 bytes (nusserver get-certs.py reads vWii certs from 0x2A4).
const TICKET_SIZE_V1 = 0x350;
const TICKET_SIZE_V0 = 0x2A4;

// Format inferred: FsSize = raw content size rounded up to 16 KiB blocks. nusserver's commented-out
// code computes roundup(size, 0x4000) and every FsSize in the real 3DS capture is a multiple of 0x4000.
const FS_BLOCK = 0x4000;

// Error codes. 1301 is documented (Cemu napi.h NUS_SOAP_INVALID_VERSION, "seen when accidentally
// passing wrong SOAP version to GetSystemCommonETicket"; message inferred). 1340/1341 are NOT
// documented anywhere: inferred, chosen by this server in NUS's 13xx range. Admins can remap
// any response with a SOAP override.
const ERRORS = {
	INVALID_VERSION: [1301, 'NUS - Invalid version'],
	INVALID_PARAMETER: [1340, 'NUS - Invalid parameter'],
	TICKET_NOT_FOUND: [1341, 'NUS - Common ETicket not found']
};

class NusError extends Error {
	/**
	 * @param {string} key one of ERRORS (gives the SOAP ErrorCode)
	 * @param {string} [message] defaults to the ERRORS message
	 * @param {number} [status] HTTP status when raised by the admin API (default 400)
	 */
	constructor(key, message, status = 400) {
		const [code, defaultMessage] = ERRORS[key] || ERRORS.INVALID_PARAMETER;
		super(message || defaultMessage);
		this.key = key;
		this.code = code;
		this.status = status;
	}
}

const invalid = message => new NusError('INVALID_PARAMETER', message);

function roundUp(value, block) {
	return Math.ceil(value / block) * block;
}

// ---- Binary helpers -------------------------------------------------------------------

/** Size of a signature block (type + signature + padding), or null for unknown types. */
function signatureHeaderSize(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
		return null;
	}

	const signature = SIGNATURE_TYPES[buffer.readUInt32BE(0)];

	return signature ? 4 + signature.size + signature.padding : null;
}

/**
 * Parse a TMD of either format: version 1 (3DS / Wii U) through lib/binary's parseTmd, or
 * version 0 (Wii / vWii), whose header ends at 0xA4 and whose content records are 0x24 bytes
 * (Wii TMD layout; the title ID, version and content count sit at the same offsets as in v1).
 * Returns { formatVersion, titleId, titleVersion, contents: [{ id, file, size, hasH3 }], rawSize, size, hasCertificates }.
 */
function parseAnyTmd(buffer, platform) {
	const o = signatureHeaderSize(buffer);

	if (o === null || buffer.length < o + 0xA4) {
		throw new Error('Not a TMD');
	}

	const formatVersion = buffer.readUInt8(o + 0x40);

	if (formatVersion !== 0) {
		return parseTmd(buffer, { platform });
	}

	const contentCount = buffer.readUInt16BE(o + 0x9E);
	const recordsStart = o + 0xA4;
	const size = recordsStart + contentCount * 0x24;

	if (buffer.length < size) {
		throw new Error('TMD content records are truncated');
	}

	const contents = [];

	for (let i = 0; i < contentCount; i++) {
		const r = recordsStart + i * 0x24;
		const id = buffer.readUInt32BE(r);

		contents.push({
			id,
			file: id.toString(16).padStart(8, '0'),
			index: buffer.readUInt16BE(r + 4),
			type: buffer.readUInt16BE(r + 6),
			size: Number(buffer.readBigUInt64BE(r + 8)),
			hasH3: false
		});
	}

	return {
		formatVersion,
		titleId: buffer.subarray(o + 0x4C, o + 0x54).toString('hex').toUpperCase(),
		titleVersion: buffer.readUInt16BE(o + 0x9C),
		contentCount,
		contents,
		rawSize: contents.reduce((total, content) => total + content.size, 0),
		size,
		hasCertificates: buffer.length > size
	};
}

/** Certificates in a base64 list, parsed: [{ name, issuer, data }] (unparseable entries are skipped). */
function parseBase64Certs(list) {
	const out = [];

	for (const base64 of Array.isArray(list) ? list : []) {
		if (typeof base64 !== 'string' || !base64) {
			continue;
		}

		const buffer = Buffer.from(base64, 'base64');

		for (const cert of parseCertificates(buffer)) {
			out.push({ name: cert.name, issuer: cert.issuer, data: Buffer.from(cert.data) });
		}
	}

	return out;
}

// ---- CSV ------------------------------------------------------------------------------

/**
 * Parse a title list. Accepted forms:
 *   - nusserver tidlist: "TITLEID,VERSION" per line (ihaveamac/nusserver tidlist/<codename>-<region>.csv)
 *   - ninupdates CSV export: header "TitleID,Region,Title versions,Update versions"; the version
 *     column holds "v1 v2 ..." (the last one is used) and rows can be filtered by region
 *     (same logic as nusserver tools/gen-tidlist-from-ninupdates.py)
 * Blank lines and lines starting with # are ignored. Title IDs may carry 0x; versions may carry v.
 * Returns { entries: [{ titleId, version, line }], errors: [{ line, error }] }.
 */
function parseTitleCsv(text, { region } = {}) {
	const entries = [];
	const errors = [];
	let columns = null;
	let sawData = false;

	String(text || '').split(/\r?\n/).forEach((rawLine, index) => {
		const lineNumber = index + 1;
		const line = rawLine.trim();

		if (!line || line.startsWith('#')) {
			return;
		}

		const cells = line.split(/[,;\t]/).map(cell => cell.trim().replace(/^"|"$/g, ''));

		if (!sawData && !columns && !normalizeTitleId(cells[0])) {
			// Header row: find the columns by name
			const names = cells.map(cell => cell.toLowerCase().replace(/[^a-z]/g, ''));
			const find = (...candidates) => names.findIndex(name => candidates.includes(name));
			const titleColumn = find('titleid', 'tid', 'title');
			const versionColumn = find('titleversions', 'version', 'versions', 'titleversion', 'ver');

			columns = {
				titleId: titleColumn >= 0 ? titleColumn : 0,
				version: versionColumn >= 0 ? versionColumn : 1,
				region: find('region', 'regionid')
			};

			return;
		}

		sawData = true;

		const map = columns || { titleId: 0, version: 1, region: -1 };
		const titleId = normalizeTitleId(cells[map.titleId]);

		if (!titleId) {
			errors.push({ line: lineNumber, error: `Invalid title ID "${cells[map.titleId] || ''}"` });
			return;
		}

		if (map.region >= 0 && region && region !== '*') {
			const rowRegion = String(cells[map.region] || '').toUpperCase();

			if (rowRegion && rowRegion !== region) {
				return;
			}
		}

		const versionText = String(cells[map.version] || '').trim().split(/\s+/).pop().replace(/^v/i, '');

		if (!/^\d{1,5}$/.test(versionText) || Number(versionText) > 65535) {
			errors.push({ line: lineNumber, error: `Invalid version "${cells[map.version] || ''}" for ${titleId}` });
			return;
		}

		entries.push({ titleId, version: Number(versionText), line: lineNumber });
	});

	return { entries, errors };
}

// ---- Service --------------------------------------------------------------------------

function create(app) {
	const { db } = app;

	const service = {
		REGIONS,
		PLATFORM_REGIONS,
		PLATFORM_VARIANTS,
		VARIANT_LABELS,
		SIZE_FIELDS,
		ERRORS,
		NusError,
		parseTitleCsv,
		parseAnyTmd,

		// ---- Scopes -------------------------------------------------------------------

		/** Variants valid for a platform (without '*'). */
		variantsFor(platform) {
			return (PLATFORM_VARIANTS[platform] || []).map(entry => entry.variant);
		},

		/**
		 * Validate and normalise a scope. With { concrete: true } '*' is refused.
		 * Throws NusError (status 400) on invalid input.
		 */
		normalizeScope(input = {}, { concrete = false } = {}) {
			const platform = String(input.platform || '').toLowerCase();

			if (!PLATFORMS[platform]) {
				throw invalid('platform must be wup or ctr');
			}

			const variants = service.variantsFor(platform);
			let variant = input.variant === undefined || input.variant === null || input.variant === '' ? '*' : String(input.variant).toLowerCase();
			let region = input.region === undefined || input.region === null || input.region === '' ? '*' : String(input.region).toUpperCase();

			if (variant === 'all') {
				variant = '*';
			}

			if (region === 'ALL') {
				region = '*';
			}

			if (variant !== '*' && !variants.includes(variant)) {
				throw invalid(`variant must be ${concrete ? '' : '*, '}${variants.join(' or ')} for ${PLATFORMS[platform].name}`);
			}

			if (region !== '*' && !REGIONS.includes(region)) {
				throw invalid(`region must be ${concrete ? '' : '*, '}${REGIONS.join(', ')}`);
			}

			if (concrete && (variant === '*' || region === '*')) {
				throw invalid('Choose a console type and a region (not "all")');
			}

			return { platform, variant, region };
		},

		/**
		 * Console variant from a request:
		 *   3DS: New 3DS consoles have bit 0x80000000 set in the 32-bit device ID. nusserver tests
		 *   (DeviceId >> 28) & 0xF8 == 0x48 (nuscommon.py), ninupdates builds New 3DS DeviceIds as
		 *   (platform << 32) | (1 << 31) | random (ninsoap.php), cleaninty simpledevice.py:490.
		 *   Wii U: VirtualDeviceType 7 means vWii (nusserver nusserver.py:123-127; kinnay
		 *   SOAP-Services.md: it overrides the device type in the DeviceId, type 7 = vWii).
		 */
		variantFor(platform, deviceId, virtualDeviceType) {
			if (platform === 'ctr') {
				const consoleId = consoleIdFromDeviceId(deviceId);

				return consoleId !== null && (consoleId & 0x80000000) !== 0 ? 'ktr' : 'ctr';
			}

			const virtual = Number(virtualDeviceType);

			return virtual === 7 || deviceTypeFromDeviceId(deviceId) === 7 ? 'vwii' : 'wup';
		},

		/**
		 * Region from RegionId (JPN/USA/EUR/KOR/TWN/CHN; AUS maps to EUR like cleaninty's NUS stub,
		 * nus.py:42-43), else from CountryCode, else the nus.defaultRegion setting.
		 */
		regionFor(regionId, countryCode) {
			const region = String(regionId || '').trim().toUpperCase();

			if (REGIONS.includes(region)) {
				return region;
			}

			if (region === 'AUS') {
				return 'EUR';
			}

			const countries = app.services.countries;

			if (countryCode && countries && countries.get) {
				const country = countries.get(String(countryCode).trim());

				if (country && REGIONS.includes(country.region)) {
					return country.region;
				}
			}

			const fallback = app.settings.get('nus.defaultRegion');

			return REGIONS.includes(fallback) ? fallback : 'USA';
		},

		/** { platform, variant, region } a SOAP request is for. */
		targetFromRequest(ctx) {
			const platform = PLATFORMS[ctx.platform] ? ctx.platform : 'wup';

			return {
				platform,
				variant: service.variantFor(platform, ctx.deviceId, ctx.get('VirtualDeviceType')),
				region: service.regionFor(ctx.get('RegionId'), ctx.get('CountryCode'))
			};
		},

		// ---- Rows ---------------------------------------------------------------------

		getRow(id) {
			return db.get('SELECT * FROM nus_titles WHERE id = ?', [id]) || null;
		},

		/** Rows stored in exactly this scope ('*' means the '*' rows, not "every row"). */
		listRows(scope) {
			const { platform, variant, region } = service.normalizeScope(scope);

			return db.all(`SELECT * FROM nus_titles WHERE platform = ? AND variant = ? AND region = ?
				ORDER BY title_id`, [platform, variant, region]);
		},

		/** What a console of this concrete scope receives (see the top of this file). */
		effectiveRows(scope) {
			const { platform, variant, region } = service.normalizeScope(scope, { concrete: true });
			const rows = db.all(`SELECT * FROM nus_titles
				WHERE platform = ? AND enabled = 1 AND variant IN ('*', ?) AND region IN ('*', ?)`, [platform, variant, region]);
			const rank = row => (row.region !== '*' ? 2 : 0) + (row.variant !== '*' ? 1 : 0);
			const best = new Map();

			for (const row of rows) {
				const current = best.get(row.title_id);

				if (!current || rank(row) > rank(current) || (rank(row) === rank(current) && row.id > current.id)) {
					best.set(row.title_id, row);
				}
			}

			return [...best.values()].sort((a, b) => a.title_id.localeCompare(b.title_id));
		},

		/** Validate a title ID for a platform (3DS lists hold 0004xxxx titles; Wii U lists anything else). */
		validateTitleId(platform, value) {
			const titleId = normalizeTitleId(value);

			if (!titleId) {
				throw invalid('title_id must be 16 hex digits');
			}

			if (platform === 'ctr' && !titleId.startsWith('0004')) {
				throw invalid(`${titleId} is not a 3DS title ID (0004xxxxxxxxxxxx)`);
			}

			if (platform === 'wup' && titleId.startsWith('0004')) {
				throw invalid(`${titleId} is a 3DS title ID`);
			}

			return titleId;
		},

		validateVersion(value) {
			const version = Number(value);

			if (!Number.isInteger(version) || version < 0 || version > 65535) {
				throw invalid('version must be an integer between 0 and 65535');
			}

			return version;
		},

		validateSize(value, name) {
			if (value === undefined) {
				return undefined;
			}

			if (value === null || value === '') {
				return null;
			}

			const size = Number(value);

			if (!Number.isSafeInteger(size) || size < 0) {
				throw invalid(`${name} must be a whole number of bytes (empty = computed)`);
			}

			return size;
		},

		/**
		 * Add a title to a scope. version may be omitted: the highest TMD version found in the
		 * title's folder is used. Returns the row.
		 */
		createRow(input = {}) {
			const scope = service.normalizeScope(input);
			const titleId = service.validateTitleId(scope.platform, input.title_id);
			let version;

			if (input.version === undefined || input.version === null || input.version === '') {
				version = service.diskVersion(scope.platform, titleId);

				if (version === null) {
					throw invalid(`No TMD found for ${titleId}; enter the version`);
				}
			} else {
				version = service.validateVersion(input.version);
			}

			const existing = db.get('SELECT id FROM nus_titles WHERE platform = ? AND variant = ? AND region = ? AND title_id = ?',
				[scope.platform, scope.variant, scope.region, titleId]);

			if (existing) {
				throw new NusError('INVALID_PARAMETER', `${titleId} is already in this list`, 409);
			}

			const now = Date.now();
			const id = db.run(`INSERT INTO nus_titles (platform, variant, region, title_id, version, fs_size, ticket_size, tmd_size,
				raw_size, enabled, notes, created_at, updated_at)
				VALUES (:platform, :variant, :region, :title_id, :version, :fs_size, :ticket_size, :tmd_size, :raw_size, :enabled,
				:notes, :now, :now)`, {
				...scope,
				title_id: titleId,
				version,
				fs_size: service.validateSize(input.fs_size, 'fs_size') ?? null,
				ticket_size: service.validateSize(input.ticket_size, 'ticket_size') ?? null,
				tmd_size: service.validateSize(input.tmd_size, 'tmd_size') ?? null,
				raw_size: service.validateSize(input.raw_size, 'raw_size') ?? null,
				enabled: input.enabled === undefined ? 1 : (input.enabled ? 1 : 0),
				notes: input.notes ? String(input.notes) : null,
				now
			}).lastInsertRowid;

			return service.getRow(id);
		},

		/**
		 * Change a row. Keys left undefined are kept; sizes set to null go back to "computed".
		 * variant/region may be changed (moves the row to another scope of the same platform).
		 */
		updateRow(id, input = {}) {
			const row = service.getRow(id);

			if (!row) {
				throw new NusError('INVALID_PARAMETER', 'NUS title not found', 404);
			}

			const scope = service.normalizeScope({
				platform: row.platform,
				variant: input.variant === undefined ? row.variant : input.variant,
				region: input.region === undefined ? row.region : input.region
			});
			const values = {
				variant: scope.variant,
				region: scope.region,
				version: input.version === undefined ? row.version : service.validateVersion(input.version),
				fs_size: input.fs_size === undefined ? row.fs_size : service.validateSize(input.fs_size, 'fs_size'),
				ticket_size: input.ticket_size === undefined ? row.ticket_size : service.validateSize(input.ticket_size, 'ticket_size'),
				tmd_size: input.tmd_size === undefined ? row.tmd_size : service.validateSize(input.tmd_size, 'tmd_size'),
				raw_size: input.raw_size === undefined ? row.raw_size : service.validateSize(input.raw_size, 'raw_size'),
				enabled: input.enabled === undefined ? row.enabled : (input.enabled ? 1 : 0),
				notes: input.notes === undefined ? row.notes : (input.notes ? String(input.notes) : null)
			};

			if (values.variant !== row.variant || values.region !== row.region) {
				const clash = db.get('SELECT id FROM nus_titles WHERE platform = ? AND variant = ? AND region = ? AND title_id = ? AND id != ?',
					[row.platform, values.variant, values.region, row.title_id, row.id]);

				if (clash) {
					throw new NusError('INVALID_PARAMETER', `${row.title_id} is already in that list`, 409);
				}
			}

			db.run(`UPDATE nus_titles SET variant = :variant, region = :region, version = :version, fs_size = :fs_size,
				ticket_size = :ticket_size, tmd_size = :tmd_size, raw_size = :raw_size, enabled = :enabled, notes = :notes,
				updated_at = :now WHERE id = :id`, { ...values, now: Date.now(), id: row.id });

			return service.getRow(row.id);
		},

		deleteRow(id) {
			return db.run('DELETE FROM nus_titles WHERE id = ?', [id]).changes;
		},

		/** Remove every row of a scope. Returns the number removed. */
		clearScope(scope) {
			const { platform, variant, region } = service.normalizeScope(scope);

			return db.run('DELETE FROM nus_titles WHERE platform = ? AND variant = ? AND region = ?', [platform, variant, region]).changes;
		},

		/**
		 * Insert or update many (titleId, version) entries in one scope.
		 * mode: merge (add new, update versions), replace (clear the scope first), update (only
		 * titles already in the scope). Returns { added, updated, unchanged, removed, skipped }.
		 */
		applyEntries(scope, entries, { mode = 'merge' } = {}) {
			const target = service.normalizeScope(scope);

			if (!['merge', 'replace', 'update'].includes(mode)) {
				throw invalid('mode must be merge, replace or update');
			}

			const result = { added: 0, updated: 0, unchanged: 0, removed: 0, skipped: [] };

			db.transaction(() => {
				if (mode === 'replace') {
					result.removed = service.clearScope(target);
				}

				const now = Date.now();

				for (const entry of entries) {
					let titleId;

					try {
						titleId = service.validateTitleId(target.platform, entry.titleId);
					} catch (error) {
						result.skipped.push({ titleId: entry.titleId, reason: error.message });
						continue;
					}

					const existing = db.get('SELECT * FROM nus_titles WHERE platform = ? AND variant = ? AND region = ? AND title_id = ?',
						[target.platform, target.variant, target.region, titleId]);

					if (existing) {
						if (existing.version === entry.version) {
							result.unchanged++;
						} else {
							db.run('UPDATE nus_titles SET version = ?, updated_at = ? WHERE id = ?', [entry.version, now, existing.id]);
							result.updated++;
						}

						continue;
					}

					if (mode === 'update') {
						result.skipped.push({ titleId, reason: 'not in this list' });
						continue;
					}

					db.run(`INSERT INTO nus_titles (platform, variant, region, title_id, version, enabled, created_at, updated_at)
						VALUES (?, ?, ?, ?, ?, 1, ?, ?)`, [target.platform, target.variant, target.region, titleId, entry.version, now, now]);
					result.added++;
				}
			});

			return result;
		},

		// ---- Files on disk ------------------------------------------------------------

		/** Parse a TMD file (any format) or return null. */
		readTmdFile(file, platform) {
			try {
				return parseAnyTmd(fs.readFileSync(file), platform);
			} catch {
				return null;
			}
		},

		/** Highest TMD version in a title's folder (title.tmd, tmd, tmd.<n>), or null. */
		diskVersion(platform, titleId) {
			const dir = app.titles.findTitleDir(platform, titleId);

			if (!dir) {
				return null;
			}

			let best = null;

			for (const entry of fs.readdirSync(dir)) {
				const lower = entry.toLowerCase();
				let version = null;
				const match = /^tmd\.(\d{1,5})$/.exec(lower);

				if (match) {
					version = Number(match[1]);
				} else if (lower === 'title.tmd' || lower === 'tmd') {
					const tmd = service.readTmdFile(`${dir}/${entry}`, platform);
					version = tmd ? tmd.titleVersion : null;
				}

				if (version !== null && version <= 65535 && (best === null || version > best)) {
					best = version;
				}
			}

			return best;
		},

		/**
		 * The common ticket for a title: the ticket library first (tickets.findCommon), then the
		 * cetk file in the title's folder. Only common (console ID 0) tickets for that exact title
		 * are used, and the bytes are served as stored (a cetk loses only its appended certificates).
		 * Returns { source: 'library'|'disk', data: Buffer, size, issuer, cetkPath } or null.
		 */
		findCommonTicket(platform, titleId) {
			const tickets = app.services.tickets;
			const row = tickets && tickets.findCommon ? tickets.findCommon(platform, titleId) : null;

			if (row && row.data) {
				let issuer = null;

				try {
					issuer = parseTicket(row.data).issuer;
				} catch {}

				return { source: 'library', data: Buffer.from(row.data), size: row.data.length, issuer, ticketRef: row.id };
			}

			const cetkPath = app.titles.findTitleFile(platform, titleId, 'cetk');

			if (!cetkPath) {
				return null;
			}

			try {
				const buffer = fs.readFileSync(cetkPath);
				const info = parseTicket(buffer);

				if (info.kind !== 'common' || info.titleId !== titleId) {
					return null;
				}

				const data = extractTicket(buffer);

				return { source: 'disk', data: Buffer.from(data), size: data.length, issuer: info.issuer, cetkPath };
			} catch {
				return null;
			}
		},

		/**
		 * What is on disk for one title at one version, and the sizes computed from it:
		 *   tmd: { status: ok | missing | invalid | version-mismatch, file, version, size }
		 *   contents (with { contents: true }): { total, present, missing, mismatched }
		 *   ticket: { source: library | disk | null, size }
		 *   computed: { FsSize, TicketSize, TMDSize, RawSize } (null when unknown)
		 */
		diskInfo(platform, titleId, version, { contents: checkContents = true } = {}) {
			const titles = app.titles;
			const dir = titles.findTitleDir(platform, titleId);
			const info = {
				directory: dir ? titles.relative(dir) : null,
				tmd: { status: 'missing', file: null, version: null, size: null },
				contents: null,
				ticket: { source: null, size: null },
				computed: { FsSize: null, TicketSize: null, TMDSize: null, RawSize: null }
			};

			if (dir) {
				// Consoles download "tmd.<version>" (yifanlu capture); the CDN falls back to title.tmd
				const found = titles.resolveCdnFile(platform, titleId, version === null || version === undefined ? 'tmd' : `tmd.${version}`);

				if (found) {
					const size = fs.statSync(found.path).size;
					const tmd = service.readTmdFile(found.path, platform);

					info.tmd = {
						status: !tmd ? 'invalid' : (version !== null && version !== undefined && tmd.titleVersion !== version ? 'version-mismatch' : 'ok'),
						file: titles.relative(found.path),
						version: tmd ? tmd.titleVersion : null,
						size
					};

					if (tmd) {
						// Format inferred: TMDSize is the size of the tmd file the CDN serves. In the real 3DS
						// capture (yifanlu) TMDSize = 0xB04 + 0x30 per content + 0x700, i.e. the CDN file
						// including its certificate chain, which is what an untouched CDN dump contains.
						info.computed.TMDSize = size;
						info.computed.RawSize = tmd.rawSize;
						info.computed.FsSize = roundUp(tmd.rawSize, FS_BLOCK);

						if (checkContents) {
							const summary = { total: tmd.contents.length, present: 0, missing: [], mismatched: [] };

							for (const content of tmd.contents) {
								const file = titles.resolveCdnFile(platform, titleId, content.file);

								if (!file) {
									summary.missing.push(content.file);
									continue;
								}

								if (fs.statSync(file.path).size !== content.size) {
									summary.mismatched.push(content.file);
								}

								if (content.hasH3 && !titles.resolveCdnFile(platform, titleId, `${content.file}.h3`)) {
									summary.missing.push(`${content.file}.h3`);
									continue;
								}

								summary.present++;
							}

							info.contents = summary;
						}
					}
				}
			}

			const ticket = service.findCommonTicket(platform, titleId);

			if (ticket) {
				info.ticket = { source: ticket.source, size: ticket.size };
				info.computed.TicketSize = ticket.size;
			}

			return info;
		},

		/** Ticket size to report when no ticket is available (see TICKET_SIZE_V1 / V0). */
		defaultTicketSize(platform, titleId) {
			return platform === 'wup' && !titleId.startsWith('0005') ? TICKET_SIZE_V0 : TICKET_SIZE_V1;
		},

		/**
		 * The size elements of one row: stored override, else computed from disk, else a default
		 * (0, which nusserver found the 3DS accepts for FsSize/TMDSize, or the standard ticket size).
		 * Returns { values: { FsSize: n, ... }, sources: { FsSize: 'override'|'computed'|'default' } }.
		 */
		sizesFor(row, disk) {
			const values = {};
			const sources = {};

			for (const field of SIZE_FIELDS[row.platform]) {
				const stored = row[SIZE_COLUMNS[field]];

				if (stored !== null && stored !== undefined) {
					values[field] = stored;
					sources[field] = 'override';
				} else if (disk && disk.computed[field] !== null && disk.computed[field] !== undefined) {
					values[field] = disk.computed[field];
					sources[field] = 'computed';
				} else {
					values[field] = field === 'TicketSize' ? service.defaultTicketSize(row.platform, row.title_id) : 0;
					sources[field] = 'default';
				}
			}

			return { values, sources };
		},

		/** A row for the admin API: the row plus its sizes and what is on disk. */
		describeRow(row, { contents = true } = {}) {
			const disk = service.diskInfo(row.platform, row.title_id, row.version, { contents });
			const sizes = service.sizesFor(row, disk);

			return {
				...row,
				enabled: Boolean(row.enabled),
				sizes: sizes.values,
				size_sources: sizes.sources,
				disk
			};
		},

		// ---- TitleHash ----------------------------------------------------------------

		getHashRow(scope) {
			const { platform, variant, region } = service.normalizeScope(scope, { concrete: true });

			return db.get('SELECT * FROM nus_title_hashes WHERE platform = ? AND variant = ? AND region = ?', [platform, variant, region]) || null;
		},

		/**
		 * Auto TitleHash: MD5 (32 upper-case hex digits, the length consoles require: cleaninty
		 * nus.py:219-221, kinnay NUS-Server.md) of the effective list as "TITLEID,VERSION" lines,
		 * plus the stored salt. It changes whenever a title, version or enabled flag changes, and
		 * stays the same between requests (the 3DS asks again after downloading and fails the
		 * update when the hash changed: nusserver README "Note about titlehashes").
		 */
		autoHash(scope, salt = null) {
			const rows = service.effectiveRows(scope);
			const text = rows.map(row => `${row.title_id},${row.version}\n`).join('') + (salt ? `#${salt}` : '');

			return crypto.createHash('md5').update(text).digest('hex').toUpperCase();
		},

		/** Everything about a scope's hash: { mode, value (what consoles get), autoValue, storedValue, salted, updatedAt }. */
		describeHash(scope) {
			const target = service.normalizeScope(scope, { concrete: true });
			const row = service.getHashRow(target);
			const mode = row ? row.mode : 'auto';
			const autoValue = service.autoHash(target, row ? row.salt : null);
			const storedValue = row && row.value ? row.value : null;

			return {
				...target,
				mode,
				value: mode === 'manual' && storedValue ? storedValue : autoValue,
				autoValue,
				storedValue,
				salted: Boolean(row && row.salt),
				updatedAt: row ? row.updated_at : null
			};
		},

		/** The TitleHash a console of this scope receives. */
		titleHash(scope) {
			return service.describeHash(scope).value;
		},

		/** Set the hash mode (auto | manual) and, for manual, the 32-hex-digit value. */
		setHash(scope, { mode, value } = {}) {
			const target = service.normalizeScope(scope, { concrete: true });
			const row = service.getHashRow(target);
			const newMode = mode === undefined ? (row ? row.mode : 'auto') : String(mode);

			if (!['auto', 'manual'].includes(newMode)) {
				throw invalid('mode must be auto or manual');
			}

			let newValue = row ? row.value : null;

			if (value !== undefined && value !== null && value !== '') {
				if (!/^[0-9A-Fa-f]{32}$/.test(String(value).trim())) {
					throw invalid('A TitleHash is 32 hex digits');
				}

				newValue = String(value).trim().toUpperCase();
			}

			if (newMode === 'manual' && !newValue) {
				// Start from what consoles currently receive, so switching modes changes nothing yet
				newValue = service.autoHash(target, row ? row.salt : null);
			}

			db.run(`INSERT INTO nus_title_hashes (platform, variant, region, mode, value, salt, updated_at)
				VALUES (:platform, :variant, :region, :mode, :value, :salt, :now)
				ON CONFLICT (platform, variant, region) DO UPDATE SET mode = excluded.mode, value = excluded.value, updated_at = excluded.updated_at`, {
				...target,
				mode: newMode,
				value: newValue,
				salt: row ? row.salt : null,
				now: Date.now()
			});

			return service.describeHash(target);
		},

		/**
		 * Give a scope a new hash so consoles check for updates again: auto mode gets a new
		 * random salt, manual mode a new random value (nusserver /resethash does the same).
		 */
		regenerateHash(scope) {
			const target = service.normalizeScope(scope, { concrete: true });
			const row = service.getHashRow(target);
			const mode = row ? row.mode : 'auto';
			const random = crypto.randomBytes(16).toString('hex').toUpperCase();

			db.run(`INSERT INTO nus_title_hashes (platform, variant, region, mode, value, salt, updated_at)
				VALUES (:platform, :variant, :region, :mode, :value, :salt, :now)
				ON CONFLICT (platform, variant, region) DO UPDATE SET value = excluded.value, salt = excluded.salt, updated_at = excluded.updated_at`, {
				...target,
				mode,
				value: mode === 'manual' ? random : (row ? row.value : null),
				salt: mode === 'auto' ? crypto.randomBytes(8).toString('hex') : (row ? row.salt : null),
				now: Date.now()
			});

			return service.describeHash(target);
		},

		// ---- SOAP response bodies -----------------------------------------------------

		/**
		 * GetSystemUpdate body, in wire order (nusserver.py:178-201, Pretendo 2018 and the real 3DS
		 * capture): ContentPrefixURL, UncachedContentPrefixURL, TitleVersion*, UploadAuditData, TitleHash.
		 * Every title of the console's list is returned whatever the console reports as installed
		 * (yifanlu: "the versions and metadata of all the titles corresponding to the device type and region").
		 */
		systemUpdateBody(scope, requestHost = null) {
			const target = service.normalizeScope(scope, { concrete: true });
			const domains = app.services.domains;
			const rows = service.effectiveRows(target);
			const titleVersions = rows.map(row => {
				const sizes = service.sizesFor(row, service.diskInfo(row.platform, row.title_id, row.version, { contents: false })).values;
				const element = { TitleId: row.title_id, Version: row.version };

				for (const field of SIZE_FIELDS[target.platform]) {
					element[field] = sizes[field];
				}

				return element;
			});
			const audit = Number(app.settings.get('nus.uploadAuditData'));

			return {
				// The official NUS sends the Wii CDN (nus.cdn.shop.wii.com) to device type 7 (kinnay
				// NUS-Server.md); this server keeps vWii titles in the Wii U system folder, so vWii
				// consoles get the Wii U NUS CDN hostnames like every other Wii U request.
				ContentPrefixURL: domains.url(target.platform, 'nusCdn', '/ccs/download', requestHost),
				UncachedContentPrefixURL: domains.url(target.platform, 'ccs', '/ccs/download', requestHost),
				TitleVersion: titleVersions,
				UploadAuditData: Number.isFinite(audit) ? audit : 1,
				TitleHash: service.titleHash(target)
			};
		},

		/**
		 * Certificates sent with common tickets. The chain each ticket needs is read from its
		 * issuer ("Root-CA00000003-XS0000000c" -> XS0000000c signed by CA00000003, CA00000003 signed
		 * by Root) and looked up in the configured chain (tickets.getCerts, or nus.vwiiCerts for
		 * vWii) and then in the certificates appended to the titles' cetk files.
		 * Format inferred: order XS then CA for 3DS / Wii U and CA then XS for vWii, as nusserver
		 * sends them (get-certs.py, built from captures). If a chain cannot be completed, the
		 * configured list is sent unchanged.
		 */
		certsFor(platform, variant, tickets, titleIds = []) {
			const ticketService = app.services.tickets;
			const configuredList = variant === 'vwii' ? app.settings.get('nus.vwiiCerts') : (ticketService ? ticketService.getCerts(platform) : []);
			const configured = parseBase64Certs(configuredList);
			const pool = [...configured];

			for (const titleId of titleIds) {
				const cetk = app.titles.findTitleFile(platform, titleId, 'cetk');

				if (!cetk) {
					continue;
				}

				try {
					for (const cert of ticketCertificates(fs.readFileSync(cetk))) {
						pool.push({ name: cert.name, issuer: cert.issuer, data: Buffer.from(cert.data) });
					}
				} catch {}
			}

			const find = (name, issuer) => pool.find(cert => cert.name === name && cert.issuer === issuer);
			const chosen = [];
			let complete = true;

			for (const issuer of [...new Set(tickets.map(ticket => ticket.issuer).filter(Boolean))]) {
				const parts = issuer.split('-');

				if (parts.length < 3) {
					complete = false;
					break;
				}

				const signer = find(parts[parts.length - 1], parts.slice(0, -1).join('-'));
				const ca = find(parts[parts.length - 2], parts.slice(0, -2).join('-'));

				if (!signer || !ca) {
					complete = false;
					break;
				}

				for (const cert of variant === 'vwii' ? [ca, signer] : [signer, ca]) {
					if (!chosen.includes(cert)) {
						chosen.push(cert);
					}
				}
			}

			if (complete && chosen.length) {
				return chosen.map(cert => cert.data.toString('base64'));
			}

			if (configured.length) {
				return configured.map(cert => cert.data.toString('base64'));
			}

			// Nothing configured (vWii): whatever the cetk files carried, without duplicates
			const unique = [];

			for (const cert of pool) {
				if (!unique.some(other => other.data.equals(cert.data))) {
					unique.push(cert);
				}
			}

			return unique.map(cert => cert.data.toString('base64'));
		},

		/**
		 * GetSystemCommonETicket body: CommonETicket repeated in request order (one per TitleId;
		 * cleaninty nus.py:316-321 expects as many as requested), then Certs repeated
		 * (nusserver.py:168-175, yifanlu capture). Throws NusError TICKET_NOT_FOUND when any
		 * requested title has no common ticket (the response would otherwise be misaligned).
		 */
		commonTicketBody(platform, variant, rawTitleIds) {
			if (!rawTitleIds.length) {
				throw invalid('NUS - TitleId is missing');
			}

			const titleIds = rawTitleIds.map(raw => {
				const titleId = normalizeTitleId(raw);

				if (!titleId) {
					throw invalid(`NUS - Invalid TitleId ${String(raw).slice(0, 32)}`);
				}

				return titleId;
			});
			const tickets = [];
			const missing = [];

			for (const titleId of titleIds) {
				const ticket = service.findCommonTicket(platform, titleId);

				if (ticket) {
					tickets.push(ticket);
				} else {
					missing.push(titleId);
				}
			}

			if (missing.length) {
				const error = new NusError('TICKET_NOT_FOUND', `NUS - No common ETicket for ${missing.join(', ')}`);
				error.missing = missing;
				throw error;
			}

			return {
				CommonETicket: tickets.map(ticket => ticket.data),
				Certs: service.certsFor(platform, variant, tickets, titleIds)
			};
		},

		// ---- Import / export ----------------------------------------------------------

		/**
		 * Which system-folder titles belong to a variant's list.
		 * 3DS: New 3DS-only titles have bit 0x20000000 set in the low word of the title ID and
		 * replace the Old 3DS title with that bit clear (checked against the real NUS lists in
		 * cleaninty ctr/_sys_titles.py: Old 3DS lists never contain such titles, New 3DS lists
		 * contain them instead of their Old 3DS counterparts). '*' gets the titles both share.
		 * Wii U: Wii U titles are 0005xxxx, every other title ID is a Wii (vWii) title.
		 */
		titleBelongsTo(platform, variant, titleId, allTitleIds) {
			if (platform === 'wup') {
				return variant === 'vwii' ? !titleId.startsWith('0005') : titleId.startsWith('0005');
			}

			if (!titleId.startsWith('0004')) {
				return false;
			}

			const low = parseInt(titleId.slice(8), 16);
			const isNew3ds = (low & 0x20000000) !== 0;
			const counterpart = titleId.slice(0, 8) + ((low | 0x20000000) >>> 0).toString(16).toUpperCase().padStart(8, '0');
			const replacedOnNew3ds = !isNew3ds && allTitleIds.has(counterpart);

			if (variant === 'ctr') {
				return !isNew3ds;
			}

			if (variant === 'ktr') {
				return isNew3ds || !replacedOnNew3ds;
			}

			return !isNew3ds && !replacedOnNew3ds;
		},

		/**
		 * Fill a scope from the TMDs in titles/<platform>/system: every title folder with a TMD,
		 * at the highest version found (title.tmd, tmd, tmd.<n>), filtered by titleBelongsTo.
		 * The folder holds every region's titles, so region-specific lists may need pruning.
		 * options.mode: merge (default) | replace | update (see applyEntries).
		 * Returns applyEntries' result plus { found, noTmd: [titleIds], excluded: [titleIds] }.
		 */
		importFromSystemFolder(platform, variant, region, { mode = 'merge' } = {}) {
			const scope = service.normalizeScope({ platform, variant, region });

			if (scope.platform === 'wup' && scope.variant === '*') {
				throw invalid('Wii U and vWii titles differ: import into the Wii U or the vWii list');
			}

			const dirs = app.titles.listTitleDirs().filter(entry => entry.platform === scope.platform && entry.category === 'system');
			const all = new Set(dirs.map(entry => entry.titleId));
			const entries = [];
			const noTmd = [];
			const excluded = [];

			for (const entry of dirs) {
				if (!service.titleBelongsTo(scope.platform, scope.variant, entry.titleId, all)) {
					excluded.push(entry.titleId);
					continue;
				}

				const version = service.diskVersion(scope.platform, entry.titleId);

				if (version === null) {
					noTmd.push(entry.titleId);
					continue;
				}

				entries.push({ titleId: entry.titleId, version });
			}

			entries.sort((a, b) => a.titleId.localeCompare(b.titleId));

			return { ...service.applyEntries(scope, entries, { mode }), found: entries.length, noTmd, excluded };
		},

		/** Import a CSV title list into a scope (see parseTitleCsv). Returns applyEntries' result plus { errors }. */
		importCsv(scope, text, { mode = 'merge' } = {}) {
			const target = service.normalizeScope(scope);
			const { entries, errors } = parseTitleCsv(text, { region: target.region });

			if (!entries.length && errors.length) {
				throw invalid(`No valid lines (line ${errors[0].line}: ${errors[0].error})`);
			}

			// The same title twice (e.g. a ninupdates export imported into the '*' region): keep the highest version
			const byTitle = new Map();

			for (const entry of entries) {
				const current = byTitle.get(entry.titleId);

				if (!current || entry.version > current.version) {
					byTitle.set(entry.titleId, entry);
				}
			}

			return { ...service.applyEntries(target, [...byTitle.values()], { mode }), errors };
		},

		/**
		 * "TITLEID,VERSION" lines (the nusserver tidlist format). With { effective: true } the
		 * scope must be concrete and the export is what consoles receive.
		 */
		exportCsv(scope, { effective = false } = {}) {
			const rows = effective ? service.effectiveRows(scope) : service.listRows(scope).filter(row => row.enabled);

			return rows.map(row => `${row.title_id},${row.version}\n`).join('');
		},

		/** nusserver-style file name: <codename>-<region>.csv (ctr-usa.csv, wupv-eur.csv...). */
		csvFileName(scope) {
			const { platform, variant, region } = service.normalizeScope(scope);
			const entry = (PLATFORM_VARIANTS[platform] || []).find(item => item.variant === variant);
			const codename = entry ? entry.codename : `${platform}-all`;

			return `${codename}-${region === '*' ? 'all' : region.toLowerCase()}.csv`;
		},

		// ---- Overview -----------------------------------------------------------------

		/**
		 * Platforms, variants and regions with counts and hashes:
		 *   { platforms: [{ platform, name, variants, regions }],
		 *     scopes: [{ platform, variant, region, rows, enabled }]   (stored rows per scope)
		 *     lists: [{ platform, variant, region, titles, hash, mode }] (every concrete list) }
		 */
		overview() {
			const scopes = db.all(`SELECT platform, variant, region, COUNT(*) AS rows, SUM(enabled) AS enabled
				FROM nus_titles GROUP BY platform, variant, region ORDER BY platform, variant, region`)
				.map(row => ({ ...row, enabled: row.enabled || 0 }));
			const lists = [];

			for (const platform of PLATFORM_IDS) {
				for (const { variant } of PLATFORM_VARIANTS[platform]) {
					for (const region of PLATFORM_REGIONS[platform]) {
						const hash = service.describeHash({ platform, variant, region });

						lists.push({
							platform,
							variant,
							region,
							titles: service.effectiveRows({ platform, variant, region }).length,
							hash: hash.value,
							mode: hash.mode
						});
					}
				}
			}

			return {
				platforms: PLATFORM_IDS.map(platform => ({
					platform,
					name: PLATFORMS[platform].name,
					variants: PLATFORM_VARIANTS[platform].map(entry => ({ variant: entry.variant, label: entry.label, codename: entry.codename })),
					regions: PLATFORM_REGIONS[platform],
					sizeFields: SIZE_FIELDS[platform]
				})),
				regions: REGIONS,
				scopes,
				lists,
				errors: Object.entries(ERRORS).map(([key, [code, message]]) => ({ key, code, message }))
			};
		}
	};

	return service;
}

module.exports = {
	create,
	NusError,
	ERRORS,
	REGIONS,
	PLATFORM_VARIANTS,
	SIZE_FIELDS,
	parseTitleCsv,
	parseAnyTmd
};
