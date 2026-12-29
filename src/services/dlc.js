// Per-pack ownership of DLC titles (0005000C).
//
// All packs of a game share one title, one TMD and one ticket. The ticket's content rights (section
// type 3, one bit per content index) decide which packs the game may use, so selling packs separately
// means giving each console a ticket whose rights match what it bought.
//
// A pack is a CAS item with content_indexes and title_included off. A title with at least one such
// item is a "pack title" and is sold by pack. Tickets are never created or edited here (that would
// break their signature): the library has to hold a ticket for each combination, and a purchase
// without a matching one is refused instead of handing out more packs than were bought.

const { signatureStatus } = require('../lib/ticket-signature');
const { parseTicket } = require('../lib/binary');
const { normalizeTitleId, categoryForTitleId } = require('../lib/platforms');

const MAX_COMBINATION_PACKS = 6;
const MAX_PACKS = 64;

function httpError(status, message) {
	const error = new Error(message);
	error.status = status;
	error.expose = true;

	return error;
}

const sorted = values => [...new Set(values)].sort((a, b) => a - b);
const covers = (owned, wanted) => wanted.every(index => owned.has(index));
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

function parseIndexes(text) {
	try {
		const value = JSON.parse(text);

		return Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

function create(app) {
	const { db } = app;

	const service = {
		/** The pack items of a title (hidden ones too: consoles may still own them). */
		packItems(platform, titleId) {
			return app.services.cas.findItemsForTitle(platform, titleId)
				.filter(item => !item.title_included && item.content_indexes.length > 0);
		},

		isPackTitle(platform, titleId) {
			return platform === 'wup' && categoryForTitleId(platform, titleId) === 'aoc' && service.packItems(platform, titleId).length > 0;
		},

		/** Every content index some pack sells. Indexes outside it (shared contents) never count. */
		soldIndexes(platform, titleId) {
			return sorted(service.packItems(platform, titleId).flatMap(item => item.content_indexes));
		},

		/** Content indexes a library ticket grants. */
		ticketIndexes(ticket) {
			try {
				return parseTicket(ticket.data).contentRights;
			} catch {
				return [];
			}
		},

		/** Content indexes a purchase record stands for. */
		recordIndexes(purchase) {
			const stored = purchase.pack_indexes ? parseIndexes(purchase.pack_indexes) : null;

			if (stored) {
				return stored;
			}

			const ticket = app.services.purchases.ticketForRecord(purchase);

			return ticket ? service.ticketIndexes(ticket) : [];
		},

		/** Does a ticket grant exactly these packs (ignoring contents no pack sells)? */
		ticketMatches(ticket, indexes, sold) {
			const relevant = new Set([...sold, ...indexes]);

			return same(sorted(service.ticketIndexes(ticket).filter(index => relevant.has(index))), sorted(indexes));
		},

		/** May this ticket stand in for a record whose own file is gone? Only if it grants the same packs. */
		recordAccepts(purchase, ticket) {
			const indexes = purchase.pack_indexes ? parseIndexes(purchase.pack_indexes) : null;

			return !indexes || service.ticketMatches(ticket, indexes, service.soldIndexes(purchase.platform, purchase.title_id));
		},

		/** The device's library ticket for exactly these packs: its own personal ticket first, then a common one. */
		findTicket(device, titleId, indexes) {
			const sold = service.soldIndexes(device.platform, titleId);

			return db.all(`SELECT * FROM tickets WHERE platform = ? AND title_id = ?
				AND (kind = 'common' OR (kind = 'personal' AND console_id = ?))
				ORDER BY kind = 'personal' DESC, COALESCE(title_version, 0) DESC, id DESC`, [device.platform, titleId, device.console_id || null])
				.find(ticket => {
					if (!service.ticketMatches(ticket, indexes, sold)) {
						return false;
					}

					const record = ticket.kind === 'personal' ? app.services.purchases.findForTicket(ticket, device.id) : null;

					return !record || (record.status !== 'revoked' && (!record.device_ref || record.device_ref === device.id));
				}) || null;
		},

		/**
		 * What buying an item of a pack title means for a device.
		 * Returns { error: 'revoked' | 'item' | 'no-ticket' } or
		 * { purchase, ticket, active, free, indexes }: active = it already has everything the item
		 * sells, free = it bought that before; indexes = all it owns afterwards; purchase = the record
		 * to update (null: create one).
		 */
		plan(device, titleId, item) {
			const { purchases } = app.services;
			const records = db.all(`SELECT * FROM purchases WHERE device_ref = ? AND platform = ? AND title_id = ?
				ORDER BY status = 'active' DESC, pack_indexes IS NULL, id`, [device.id, device.platform, titleId]);
			const active = records.filter(row => row.status === 'active');

			if (!active.length && records.some(row => row.status === 'revoked')) {
				return { error: 'revoked' };
			}

			const sold = service.soldIndexes(device.platform, titleId);

			// Without an item only a re-download makes sense: which pack to sell is unknown
			if (!item && !active.length) {
				return { error: 'item' };
			}

			const wanted = !item ? [] : (item.title_included || !item.content_indexes.length ? sold : item.content_indexes);
			const has = active.find(row => covers(new Set(service.recordIndexes(row)), wanted));

			if (has) {
				const ticket = purchases.ticketForRecord(has, device);

				return ticket ? { purchase: has, ticket, active: true } : { error: 'no-ticket', indexes: service.recordIndexes(has) };
			}

			const relevant = new Set([...sold, ...wanted]);
			const before = sorted(records.filter(row => row.status !== 'revoked').flatMap(service.recordIndexes)
				.filter(index => relevant.has(index)));
			const indexes = sorted([...before, ...wanted]);
			const ticket = service.findTicket(device, titleId, indexes);

			if (!ticket) {
				return { error: 'no-ticket', indexes };
			}

			const isCommon = row => {
				const file = purchases.ticketForRecord(row, device);

				return file ? file.kind === 'common' : Boolean(row.pack_indexes);
			};
			const purchase = ticket.kind === 'personal'
				? purchases.findForTicket(ticket, device.id) || null
				: records.find(row => row.status !== 'revoked' && isCommon(row)) || null;

			return { purchase, ticket, active: false, free: covers(new Set(before), wanted), indexes };
		},

		/**
		 * Point a record at the ticket for its packs. The TIV version goes up when the file changes, so
		 * the console fetches the ticket again.
		 */
		assign(purchase, ticket, indexes) {
			const changed = purchase.ticket_ref !== ticket.id;

			db.run('UPDATE purchases SET ticket_ref = ?, ticket_id = ?, tiv_version = ?, pack_indexes = ?, updated_at = ? WHERE id = ?', [
				ticket.id,
				purchase.numbered ? purchase.ticket_id : ticket.ticket_id,
				(purchase.tiv_version || 0) + (changed ? 1 : 0),
				JSON.stringify(sorted(indexes)),
				Date.now(),
				purchase.id
			]);

			return app.services.purchases.get(purchase.id);
		},

		/** System transfer: the record a console keeps also gets the packs of the one it replaces. */
		mergeRecords(own, from) {
			if ((!own.pack_indexes && !from.pack_indexes) || own.status === 'revoked' || from.status !== 'active') {
				return;
			}

			const device = db.get('SELECT * FROM devices WHERE id = ?', [own.device_ref]);
			// Packs of a deleted record come back with it, as when they are bought again
			const owned = service.recordIndexes(own);
			const sold = new Set([...service.soldIndexes(own.platform, own.title_id), ...parseIndexes(own.pack_indexes) || [], ...parseIndexes(from.pack_indexes) || []]);
			const indexes = sorted([...owned, ...service.recordIndexes(from)].filter(index => sold.has(index)));

			if (covers(new Set(owned), indexes)) {
				return;
			}

			const ticket = service.findTicket(device, own.title_id, indexes);

			if (!ticket || ticket.kind !== 'common') {
				app.logger.warn(`[DLC] Device ${device.device_id} keeps only its own packs of ${own.title_id} after a transfer: no common ticket grants content indexes ${indexes.join(', ')}`);
				return;
			}

			service.assign(own, ticket, indexes);
		},

		// ---- Admin -------------------------------------------------------------------------

		/** Contents, packs and tickets of a DLC title, and the pack combinations no ticket covers. */
		describe(platform, value) {
			const titleId = requireTitle(platform, value);
			const info = app.services.cas.readTmdInfo(platform, titleId);
			const packs = service.packItems(platform, titleId);
			const sold = service.soldIndexes(platform, titleId);
			const tickets = db.all('SELECT * FROM tickets WHERE platform = ? AND title_id = ? ORDER BY id', [platform, titleId]).map(ticket => {
				const rights = service.ticketIndexes(ticket);
				const owned = new Set(rights);

				return {
					id: ticket.id,
					kind: ticket.kind,
					nintendo_signature: signatureStatus(ticket.data, platform),
					ticket_id: ticket.ticket_id,
					console_id: ticket.console_id,
					indexes: rights.filter(index => !info || info.tmd.contents.some(content => content.index === index)),
					packs: packs.filter(pack => covers(owned, pack.content_indexes)).map(pack => pack.item_id),
					sold: rights.filter(index => sold.includes(index))
				};
			});
			const soldBy = index => packs.filter(pack => pack.content_indexes.includes(index)).map(pack => pack.item_id);
			const combinations = [];

			if (packs.length <= MAX_COMBINATION_PACKS) {
				const seen = new Set();

				for (let mask = 1; mask < 2 ** packs.length; mask++) {
					const chosen = packs.filter((_, i) => mask & (2 ** i));
					const indexes = sorted(chosen.flatMap(pack => pack.content_indexes));

					if (!seen.has(indexes.join())) {
						seen.add(indexes.join());
						const matching = tickets.filter(ticket => same(ticket.sold, indexes));

						combinations.push({
							items: packs.filter(pack => covers(new Set(indexes), pack.content_indexes)).map(pack => pack.item_id),
							content_indexes: indexes,
							common_ticket: (matching.find(ticket => ticket.kind === 'common') || {}).id || null,
							personal_tickets: matching.filter(ticket => ticket.kind === 'personal').length
						});
					}
				}
			}

			return {
				platform,
				title_id: titleId,
				title_version: info ? info.titleVersion : null,
				has_tmd: Boolean(info),
				contents: info ? info.tmd.contents.map(content => ({
					index: content.index,
					folder: content.index.toString(16).padStart(4, '0'),
					file: content.file,
					size: content.size,
					optional: content.optional,
					items: soldBy(content.index)
				})) : [],
				packs: packs.map(pack => ({
					id: pack.id,
					item_id: pack.item_id,
					name: pack.name,
					content_indexes: pack.content_indexes,
					price_amount: pack.price_amount,
					currency: pack.currency,
					visible: pack.visible,
					size: info ? info.tmd.contents.filter(content => pack.content_indexes.includes(content.index)).reduce((sum, content) => sum + content.size, 0) : null
				})),
				tickets,
				combinations
			};
		},

		/**
		 * Split a DLC title into packs: one CAS item and one content set for each, checked against the
		 * TMD on the server. packs: [{ name, content_indexes, price_amount, currency, item_id, item_code }].
		 */
		createPacks(platform, value, packs) {
			const titleId = requireTitle(platform, value);
			const info = app.services.cas.readTmdInfo(platform, titleId);

			if (!info) {
				throw httpError(400, `Put the TMD of ${titleId} in the titles folder first: packs are checked against it`);
			}

			if (!Array.isArray(packs) || !packs.length || packs.length > MAX_PACKS) {
				throw httpError(400, `packs must be a list of 1 to ${MAX_PACKS} packs`);
			}

			const contents = new Map(info.tmd.contents.map(content => [content.index, content]));

			return db.transaction(() => packs.map((pack, i) => {
				if (!pack || typeof pack !== 'object' || typeof pack.name !== 'string' || !pack.name.trim()) {
					throw httpError(400, `packs[${i}] needs a name`);
				}

				const { name, content_indexes, price_amount, currency, item_id, item_code } = pack;
				const item = app.services.cas.create('items', {
					platform, title_id: titleId, name, content_indexes, price_amount, currency, item_id, item_code, title_included: false
				});

				if (!item.content_indexes.length) {
					throw httpError(400, `${name}: content_indexes is empty`);
				}

				for (const index of item.content_indexes) {
					if (!contents.has(index)) {
						throw httpError(400, `${name}: content index ${index} is not in the TMD (version ${info.titleVersion})`);
					}

					if (!contents.get(index).optional) {
						throw httpError(400, `${name}: content index ${index} is required by the whole title and cannot belong to a pack`);
					}
				}

				app.services.cas.create('contentSets', {
					platform, title_id: titleId, name, content_indexes: item.content_indexes, title_included: false, item_ids: [item.item_id]
				});

				return item;
			}));
		}
	};

	function requireTitle(platform, value) {
		const titleId = normalizeTitleId(value);

		if (platform !== 'wup' || !titleId || categoryForTitleId(platform, titleId) !== 'aoc') {
			throw httpError(400, 'title_id must be a Wii U DLC title (0005000C...)');
		}

		return titleId;
	}

	return service;
}

module.exports = {
	create
};
