// Key/value settings stored as JSON in the settings table.
//
// Feature modules declare their settings (key, default, description, group)
// with define(); the web UI lists every declared setting on the Settings page,
// grouped by "group". Values that have never been saved fall back to their default.

const definitions = new Map();

/**
 * Declare a setting.
 * @param {string} key unique dotted key, e.g. "ecs.standbyMode"
 * @param {object} definition
 * @param {*} definition.default default value (must be JSON-serialisable)
 * @param {string} definition.description shown in the web UI
 * @param {string} [definition.group] heading in the web UI ("General", "ECS"...)
 * @param {string} [definition.type] "boolean" | "number" | "string" | "json" (inferred from default if omitted)
 * @param {Array} [definition.options] allowed values (renders a select box)
 */
function define(key, definition) {
	const type = definition.type || inferType(definition.default);

	definitions.set(key, {
		key,
		group: definition.group || 'General',
		description: definition.description || '',
		default: definition.default,
		type,
		options: definition.options || null
	});
}

function inferType(value) {
	if (typeof value === 'boolean') {
		return 'boolean';
	}

	if (typeof value === 'number') {
		return 'number';
	}

	if (typeof value === 'string') {
		return 'string';
	}

	return 'json';
}

function clone(value) {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

class Settings {
	constructor(db) {
		this.db = db;
	}

	/** Read a setting. Falls back to the declared default, then to fallback. */
	get(key, fallback) {
		const row = this.db.get('SELECT value FROM settings WHERE key = ?', [key]);

		if (row) {
			try {
				return JSON.parse(row.value);
			} catch {
				return row.value;
			}
		}

		const definition = definitions.get(key);

		if (definition && definition.default !== undefined) {
			return clone(definition.default);
		}

		return fallback;
	}

	/** Write a setting. Validates against its definition when one exists. */
	set(key, value) {
		const definition = definitions.get(key);

		if (definition) {
			value = coerce(definition, value);
		}

		this.db.run(`INSERT INTO settings (key, value) VALUES (?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, JSON.stringify(value)]);

		return value;
	}

	/** Remove a stored value so the default applies again. */
	reset(key) {
		this.db.run('DELETE FROM settings WHERE key = ?', [key]);
	}

	/** Every declared setting with its current value, for the web UI. */
	list() {
		return [...definitions.values()]
			.sort((a, b) => a.group.localeCompare(b.group) || a.key.localeCompare(b.key))
			.map(definition => ({
				...clone(definition),
				value: this.get(definition.key)
			}));
	}
}

function coerce(definition, value) {
	switch (definition.type) {
		case 'boolean':
			if (typeof value === 'string') {
				value = value === 'true' || value === '1';
			}

			value = Boolean(value);
			break;

		case 'number':
			value = Number(value);

			if (!Number.isFinite(value)) {
				throw new Error(`Setting ${definition.key} must be a number`);
			}

			break;

		case 'string':
			value = value === null || value === undefined ? '' : String(value);
			break;

		case 'json':
			if (typeof value === 'string') {
				try {
					value = JSON.parse(value);
				} catch {
					throw new Error(`Setting ${definition.key} must be valid JSON`);
				}
			}

			break;
	}

	if (definition.options && !definition.options.includes(value)) {
		throw new Error(`Setting ${definition.key} must be one of: ${definition.options.join(', ')}`);
	}

	return value;
}

module.exports = {
	Settings,
	define,
	definitions
};
