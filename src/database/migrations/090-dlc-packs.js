// DLC packs. A Wii U DLC title is one package; the ticket's content rights say which packs a console
// owns. pack_indexes is what the console has bought of the title so far: a JSON list of content
// indexes (NULL = the record was not made by buying packs).

module.exports = {
	up(db) {
		db.exec('ALTER TABLE purchases ADD COLUMN pack_indexes TEXT');
	}
};
