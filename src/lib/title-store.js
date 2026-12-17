// Access to the raw CDN directory ("titles/").
//
// Layout (compatible with earlier versions of this server):
//   titles/<platform>/<category>/<TITLEID>/
//     title.tmd       latest TMD            (served for "tmd" and, as a fallback, "tmd.<version>")
//     tmd.<version>   specific TMD versions (optional)
//     title.tik       ticket for the title  (imported into the ticket library by the web UI)
//     cetk            common ticket         (served for "cetk"; used by NUS system titles)
//     <id>.app        encrypted contents
//     <id>.h3         Wii U hash trees
// platform = wup | ctr, category = title | patch | aoc | demo | system.
// Title ID folder names are matched case-insensitively.

const fs = require('fs');
const path = require('path');
const { CATEGORIES, PLATFORM_IDS, normalizeTitleId, categoryForTitleId } = require('./platforms');
const { parseTmd } = require('./binary');

class PathError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.status = status;
	}
}

/** stat() that follows symlinks and treats dangling links / missing entries as absent. */
function isKind(target, kind) {
	try {
		const stats = fs.statSync(target);

		return kind === 'directory' ? stats.isDirectory() : stats.isFile();
	} catch {
		return false;
	}
}

class TitleStore {
	/**
	 * @param {string} root absolute path of the titles directory
	 */
	constructor(root) {
		this.root = path.resolve(root);
	}

	ensureLayout() {
		for (const platform of PLATFORM_IDS) {
			for (const category of CATEGORIES) {
				fs.mkdirSync(path.join(this.root, platform, category), { recursive: true });
			}
		}
	}

	/**
	 * Resolve a path relative to the titles root, refusing anything that escapes it
	 * (including via symlinks). Returns the absolute path.
	 */
	resolve(relativePath = '') {
		const cleaned = String(relativePath).replace(/\\/g, '/').replace(/^\/+/, '');

		if (cleaned.split('/').some(part => part === '..')) {
			throw new PathError('Path may not contain ".."');
		}

		if (cleaned.includes('\0')) {
			throw new PathError('Invalid path');
		}

		const absolute = path.resolve(this.root, cleaned);

		if (absolute !== this.root && !absolute.startsWith(this.root + path.sep)) {
			throw new PathError('Path is outside the titles directory');
		}

		// Follow symlinks for the part of the path that exists and re-check
		let existing = absolute;

		while (existing !== this.root && !fs.existsSync(existing)) {
			let link = null;

			try {
				link = fs.lstatSync(existing, { throwIfNoEntry: false });
			} catch {
				// ENOTDIR and friends: a parent is a file, so nothing here can be a link
			}

			if (link && link.isSymbolicLink()) {
				throw new PathError('Path contains a dangling symbolic link');
			}

			existing = path.dirname(existing);
		}

		if (fs.existsSync(existing) && fs.existsSync(this.root)) {
			const realRoot = fs.realpathSync(this.root);
			const realExisting = fs.realpathSync(existing);

			if (realExisting !== realRoot && !realExisting.startsWith(realRoot + path.sep)) {
				throw new PathError('Path is outside the titles directory');
			}
		}

		return absolute;
	}

	/** Path relative to the titles root, with forward slashes. */
	relative(absolutePath) {
		return path.relative(this.root, absolutePath).split(path.sep).join('/');
	}

	/** Find an entry in a directory by name, case-insensitively. Returns the real name or null. */
	findEntry(directory, name) {
		let entries;

		try {
			entries = fs.readdirSync(directory);
		} catch {
			return null;
		}

		if (entries.includes(name)) {
			return name;
		}

		const lower = name.toLowerCase();

		return entries.find(entry => entry.toLowerCase() === lower) || null;
	}

	/** Absolute folder for a title, or null if it does not exist. */
	findTitleDir(platform, titleId) {
		const id = normalizeTitleId(titleId);
		const category = categoryForTitleId(platform, id);

		if (!id || !category) {
			return null;
		}

		const categoryDir = path.join(this.root, platform, category);
		const entry = this.findEntry(categoryDir, id);

		if (!entry) {
			return null;
		}

		// The name comes from readdir and is a validated title ID, so no client input is
		// involved: follow symlinks here (operators link title folders to other disks).
		// The admin file manager keeps the strict resolve() for client-supplied paths.
		const dir = path.join(categoryDir, entry);

		return isKind(dir, 'directory') ? dir : null;
	}

	/** Absolute folder for a title, creating it when missing. */
	ensureTitleDir(platform, titleId) {
		const existing = this.findTitleDir(platform, titleId);

		if (existing) {
			return existing;
		}

		const id = normalizeTitleId(titleId);
		const category = categoryForTitleId(platform, id);

		if (!id || !category) {
			throw new PathError(`Invalid title ID ${titleId}`);
		}

		const dir = path.join(this.root, platform, category, id);
		fs.mkdirSync(dir, { recursive: true });

		return dir;
	}

	/** Absolute path of a file inside a title folder (case-insensitive), or null. */
	findTitleFile(platform, titleId, name) {
		const dir = this.findTitleDir(platform, titleId);

		if (!dir) {
			return null;
		}

		const entry = this.findEntry(dir, name);

		if (!entry) {
			return null;
		}

		const file = path.join(dir, entry);

		return isKind(file, 'file') ? file : null;
	}

	/**
	 * Map a CDN download request (/ccs/download/<titleId>/<file>) to a file on disk.
	 * Supported names: tmd, tmd.<version>, cetk, <8 hex digits>, <8 hex digits>.h3
	 * Returns { path, kind } or null.
	 */
	resolveCdnFile(platform, titleId, file) {
		if (!normalizeTitleId(titleId) || typeof file !== 'string') {
			return null;
		}

		const name = file.toLowerCase();
		let match;

		if (name === 'tmd' || (match = /^tmd\.(\d{1,5})$/.exec(name))) {
			const version = match ? Number(match[1]) : null;

			if (version !== null) {
				const versioned = this.findTitleFile(platform, titleId, `tmd.${version}`);

				if (versioned) {
					return { path: versioned, kind: 'tmd' };
				}
			}

			const latest = this.findTitleFile(platform, titleId, 'title.tmd') || this.findTitleFile(platform, titleId, 'tmd');

			return latest ? { path: latest, kind: 'tmd' } : null;
		}

		if (name === 'cetk') {
			const cetk = this.findTitleFile(platform, titleId, 'cetk');

			return cetk ? { path: cetk, kind: 'cetk' } : null;
		}

		if ((match = /^([0-9a-f]{8})\.h3$/.exec(name))) {
			const h3 = this.findTitleFile(platform, titleId, `${match[1]}.h3`);

			return h3 ? { path: h3, kind: 'h3' } : null;
		}

		if ((match = /^([0-9a-f]{8})(\.app)?$/.exec(name))) {
			const app = this.findTitleFile(platform, titleId, `${match[1]}.app`) || this.findTitleFile(platform, titleId, match[1]);

			return app ? { path: app, kind: 'app' } : null;
		}

		return null;
	}

	/** Parse a title's title.tmd, or return null if it is missing or invalid. */
	readTmd(platform, titleId, name = 'title.tmd') {
		const file = this.findTitleFile(platform, titleId, name);

		if (!file) {
			return null;
		}

		try {
			return parseTmd(fs.readFileSync(file), { platform });
		} catch {
			return null;
		}
	}

	/**
	 * Compare a title folder with its TMD.
	 * Returns { tmd, files: [{ name, expectedSize, actualSize, status }], extra: [...] }
	 * where status is "ok", "missing" or "size-mismatch".
	 */
	verifyTitle(platform, titleId) {
		const dir = this.findTitleDir(platform, titleId);

		if (!dir) {
			return { exists: false, tmd: null, files: [], extra: [] };
		}

		const tmd = this.readTmd(platform, titleId);
		const present = new Map(fs.readdirSync(dir).map(entry => [entry.toLowerCase(), entry]));
		const expected = new Set(['title.tmd', 'title.tik', 'cetk']);
		const files = [];

		const check = (name, expectedSize) => {
			expected.add(name);
			const entry = present.get(name);

			if (!entry) {
				files.push({ name, expectedSize, actualSize: null, status: 'missing' });
				return;
			}

			const actualSize = fs.statSync(path.join(dir, entry)).size;
			const status = expectedSize === null || actualSize === expectedSize ? 'ok' : 'size-mismatch';
			files.push({ name: entry, expectedSize, actualSize, status });
		};

		if (tmd) {
			for (const content of tmd.contents) {
				check(`${content.file}.app`, content.size);

				if (content.hasH3) {
					check(`${content.file}.h3`, null);
				}
			}
		}

		const extra = [...present.entries()]
			.filter(([lower]) => !expected.has(lower) && !/^tmd\.\d+$/.test(lower))
			.map(([, entry]) => entry);

		return {
			exists: true,
			directory: this.relative(dir),
			tmd: tmd ? { ...tmd, contents: undefined } : null,
			hasTicket: present.has('title.tik'),
			hasCetk: present.has('cetk'),
			files,
			extra
		};
	}

	/**
	 * Every title folder on disk.
	 * Returns [{ platform, category, titleId, directory }]
	 */
	listTitleDirs() {
		const found = [];

		for (const platform of PLATFORM_IDS) {
			for (const category of CATEGORIES) {
				const categoryDir = path.join(this.root, platform, category);
				let entries = [];

				try {
					entries = fs.readdirSync(categoryDir, { withFileTypes: true });
				} catch {
					continue;
				}

				for (const entry of entries) {
					const titleId = normalizeTitleId(entry.name);

					// Symlinked title folders (e.g. on another disk) count when they point at a directory
					if (titleId && (entry.isDirectory() || (entry.isSymbolicLink() && isKind(path.join(categoryDir, entry.name), 'directory')))) {
						found.push({
							platform,
							category,
							titleId,
							directory: this.relative(path.join(categoryDir, entry.name))
						});
					}
				}
			}
		}

		return found;
	}
}

module.exports = {
	TitleStore,
	PathError
};
