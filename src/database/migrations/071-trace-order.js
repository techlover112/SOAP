// Both request logs use millisecond timestamps. Record their shared insertion
// order so the console trace can break ties across the two tables.
module.exports = {
	up(db) {
		db.exec(`
			CREATE TABLE trace_counter (id INTEGER PRIMARY KEY CHECK (id = 1), value INTEGER NOT NULL);
			INSERT INTO trace_counter VALUES (1, 0);
		`);

		for (const table of ['soap_log', 'pushmore_log']) {
			db.exec(`
				ALTER TABLE ${table} ADD COLUMN trace_sequence INTEGER;
				CREATE TRIGGER ${table}_sequence AFTER INSERT ON ${table}
				BEGIN
					UPDATE trace_counter SET value = value + 1 WHERE id = 1;
					UPDATE ${table} SET trace_sequence = (SELECT value FROM trace_counter WHERE id = 1)
						WHERE id = NEW.id;
				END;
			`);
		}
	}
};
