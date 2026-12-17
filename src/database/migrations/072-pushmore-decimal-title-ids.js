// Pushmore tasks whose title ID was entered in its decimal form (e.g. 1407383743151361,
// copied from a delivery XML) were stored as if those 16 digits were hex. Real Wii U /
// 3DS title IDs start with 0005 / 0004 in hex, so a stored all-digit value that does not
// start with 0 and whose decimal value is a Wii U or 3DS title ID is converted back to hex.
// Published revisions are immutable snapshots and are left as they are: publish again.

module.exports = {
	up(db) {
		const rows = db.all('SELECT id, title_id FROM pushmore_tasks');

		for (const row of rows) {
			if (!/^[1-9][0-9]{15}$/.test(row.title_id || '')) {
				continue;
			}

			const value = BigInt(row.title_id);
			const high = value >> 48n;

			if (high !== 5n && high !== 4n) {
				continue;
			}

			const hex = value.toString(16).toUpperCase().padStart(16, '0');

			try {
				db.run('UPDATE pushmore_tasks SET title_id = ? WHERE id = ?', [hex, row.id]);
			} catch {
				// A task for the corrected title already exists in that list: keep both as they are
			}
		}
	}
};
