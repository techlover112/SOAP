// SQLite database (Node's built-in node:sqlite, no native modules needed).
//
// Each feature area owns a migration file in ./migrations, named
// "<number>-<area>.js" and exporting { up(db) }. Migrations run once, in
// file-name order, and are recorded in the schema_migrations table.

const fs = require('fs');
const path = require('path');

// node:sqlite prints an ExperimentalWarning on some Node versions. It is the
// only experimental API this server uses, so hide that one warning.
const originalEmitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
	const text = typeof warning === 'string' ? warning : warning && warning.message;
	const type = typeof args[0] === 'string' ? args[0] : args[0] && args[0].type;

	if (type === 'ExperimentalWarning' && /SQLite/i.test(text || '')) {
		return;
	}

	return originalEmitWarning.call(process, warning, ...args);
};

const { DatabaseSync } = require('node:sqlite');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

/** Convert JS values into something SQLite can bind. */
function bindValue(value) {
	if (value === undefined) {
		return null;
	}

	if (typeof value === 'boolean') {
		return value ? 1 : 0;
	}

	if (value instanceof Date) {
		return value.getTime();
	}

	return value;
}

function bindParams(params) {
	if (params === undefined || params === null) {
		return [];
	}

	if (Array.isArray(params)) {
		return params.map(bindValue);
	}

	if (typeof params === 'object' && !Buffer.isBuffer(params) && !(params instanceof Uint8Array)) {
		const out = {};

		for (const [key, value] of Object.entries(params)) {
			out[key] = bindValue(value);
		}

		return [out];
	}

	return [bindValue(params)];
}

/** Turn null-prototype rows into plain objects and Uint8Array blobs into Buffers. */
function normaliseRow(row) {
	if (!row) {
		return row;
	}

	const out = {};

	for (const [key, value] of Object.entries(row)) {
		out[key] = value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value;
	}

	return out;
}

class Database {
	/**
	 * @param {string} file database file path, or ':memory:'
	 */
	constructor(file) {
		if (file !== ':memory:') {
			fs.mkdirSync(path.dirname(file), { recursive: true });
		}

		this.file = file;
		this.db = new DatabaseSync(file);
		this.statements = new Map();
		this.transactionDepth = 0;

		this.db.exec('PRAGMA foreign_keys = ON;');
		this.db.exec('PRAGMA busy_timeout = 5000;');

		if (file !== ':memory:') {
			this.db.exec('PRAGMA journal_mode = WAL;');
		}
	}

	prepare(sql) {
		let statement = this.statements.get(sql);

		if (!statement) {
			statement = this.db.prepare(sql);
			this.statements.set(sql, statement);
		}

		return statement;
	}

	/** Run a statement and return every row. Params: array (positional) or object (named, no prefix). */
	all(sql, params) {
		return this.prepare(sql).all(...bindParams(params)).map(normaliseRow);
	}

	/** Run a statement and return the first row, or undefined. */
	get(sql, params) {
		return normaliseRow(this.prepare(sql).get(...bindParams(params)));
	}

	/** Run a statement and return { changes, lastInsertRowid }. */
	run(sql, params) {
		const result = this.prepare(sql).run(...bindParams(params));

		return {
			changes: Number(result.changes),
			lastInsertRowid: Number(result.lastInsertRowid)
		};
	}

	/** Execute one or more statements without parameters. */
	exec(sql) {
		this.db.exec(sql);
	}

	/**
	 * Run fn inside a transaction. Nested calls use savepoints.
	 * Returns fn's return value. fn must be synchronous.
	 */
	transaction(fn) {
		const depth = this.transactionDepth;
		const savepoint = `sp_${depth}`;

		this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
		this.transactionDepth++;

		try {
			const result = fn(this);

			if (result && typeof result.then === 'function') {
				throw new Error('Database.transaction callbacks must be synchronous');
			}

			this.transactionDepth--;
			this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`);

			return result;
		} catch (error) {
			this.transactionDepth--;
			this.db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
			throw error;
		}
	}

	/** Names of tables in the database. */
	tables() {
		return this.all('SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name').map(row => row.name);
	}

	/** Apply every migration in ./migrations that has not run yet. Returns the names applied. */
	migrate(dir = MIGRATIONS_DIR) {
		this.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
			name TEXT PRIMARY KEY,
			applied_at INTEGER NOT NULL
		)`);

		const applied = new Set(this.all('SELECT name FROM schema_migrations').map(row => row.name));
		const files = fs.readdirSync(dir)
			.filter(file => file.endsWith('.js'))
			.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
		const ran = [];

		for (const file of files) {
			const name = file.replace(/\.js$/, '');

			if (applied.has(name)) {
				continue;
			}

			const migration = require(path.join(dir, file));

			this.transaction(() => {
				migration.up(this);
				this.run('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)', [name, Date.now()]);
			});

			ran.push(name);
		}

		return ran;
	}

	close() {
		this.statements.clear();
		this.db.close();
	}
}

/**
 * Open (and migrate) the database.
 * @param {string} file path or ':memory:'
 */
function openDatabase(file) {
	const db = new Database(file);
	db.migrate();

	return db;
}

module.exports = {
	Database,
	openDatabase
};
