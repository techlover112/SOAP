// Known tickets / purchase records.
//
// A purchase record says "ticket <TicketId> for title <TitleId> belongs to
// device <X>, and this library ticket is what we serve for it". ECS uses
// these records to build a console's TIV list (GetAccountStatus,
// AccountListETicketIds), to answer AccountGetETickets /
// AccountGetETicketDetails, and for purchase history.
//
// Personal ticket: exactly one record with the ticket's own ID, and it is only
// served through it.
// Common ticket (console ID 0): a template for any number of records, one per
// console and title, all serving the same unchanged file. A record carries the ID
// inside the file, so the TIV list and the ticket a console installs agree (NIM
// compares them). Ticket files are never edited: changing one breaks its signature.
//
// ecs.sequentialTicketIds (off by default) instead gives every new record its own
// number (1, 2, 3...) as its TIV, unique across the database, whatever the file's
// own ID is. The file is still served unchanged, so the advertised ID and the ID
// inside the installed ticket deliberately differ (NIM may reconcile them). The
// 'numbered' column marks such a record; ticketForRecord serves its linked file.
//
// Ticket IDs are not unique across titles, so files are looked up by ID and title.

const crypto = require('crypto');
const settingsModule = require('../database/settings');
const { normalizeTitleId, platformForTitleId } = require('../lib/platforms');

settingsModule.define('ecs.serveUnrecordedTickets', {
	group: 'ECS',
	default: true,
	description: 'Serve a common ticket from the ticket library when a console asks for its TicketId even if the console has no purchase record for it. Personal tickets always need their purchase record.'
});

settingsModule.define('ecs.serveOtherDevicesTickets', {
	group: 'ECS',
	default: false,
	description: 'Serve tickets whose purchase record belongs to a different device. Personal tickets only work on the console they were issued to, so this is rarely useful.'
});

settingsModule.define('ecs.autoCreatePurchases', {
	group: 'ECS',
	default: true,
	description: 'Create the purchase record automatically for each personal ticket added to the ticket library (and assign it to the device with the matching console ID). Personal tickets are not served without their record.'
});

settingsModule.define('ecs.sequentialTicketIds', {
	group: 'ECS',
	default: true,
	description: 'Give every new purchase record the next number (1, 2, 3...) as its ticket ID / TIV, unique across the database, instead of the ID inside the ticket file. The file is still sent unchanged, so the console is told a ticket ID that differs from the one inside the ticket it installs, and depending on how it reconciles its ticket list it may re-request or drop the ticket. Existing records keep their IDs. Leave off to advertise the real ID in each file (so the two always match).'
});

const STATUSES = ['active', 'revoked', 'deleted'];

/** A record that breaks the ownership rules; purchase is the record in the way. */
class PurchaseConflictError extends Error {
	constructor(message, purchase) {
		super(message);
		this.purchase = purchase;
	}
}

/** A 64-bit decimal ticket ID string, or null. */
function normalizeTicketId(value) {
	if (value === undefined || value === null) {
		return null;
	}

	const text = String(value).trim();

	if (/^\d{1,20}$/.test(text)) {
		const number = BigInt(text);

		return number <= 0xFFFFFFFFFFFFFFFFn ? number.toString() : null;
	}

	if (/^(0x)?[0-9a-fA-F]{16}$/.test(text)) {
		return BigInt(`0x${text.replace(/^0x/i, '')}`).toString();
	}

	return null;
}

/** TIV string "<ticketId>.<version>" for a purchase row. */
function tivOf(purchase) {
	return `${purchase.ticket_id}.${purchase.tiv_version || 0}`;
}

function newTransactionId() {
	// 63-bit positive decimal, like the official servers' s64 transaction IDs
	return (crypto.randomBytes(8).readBigUInt64BE() & 0x7FFFFFFFFFFFFFFFn).toString();
}

function create(app) {
	const { db, settings } = app;

	const service = {
		STATUSES,
		normalizeTicketId,
		tivOf,
		newTransactionId,

		get(id) {
			return db.get('SELECT * FROM purchases WHERE id = ?', [id]);
		},

		/** Every record with this ticket ID (optionally for one title), oldest first. */
		listByTicketId(ticketId, titleId = null) {
			const id = normalizeTicketId(ticketId);

			if (!id) {
				return [];
			}

			return titleId
				? db.all('SELECT * FROM purchases WHERE ticket_id = ? AND title_id = ? ORDER BY id', [id, titleId])
				: db.all('SELECT * FROM purchases WHERE ticket_id = ? ORDER BY id', [id]);
		},

		/** The oldest record with this ticket ID. Common tickets can have many: see listByTicketId / findForTicket. */
		findByTicketId(ticketId) {
			const id = normalizeTicketId(ticketId);

			return id ? db.get('SELECT * FROM purchases WHERE ticket_id = ? ORDER BY id LIMIT 1', [id]) : undefined;
		},

		/**
		 * The record of a library ticket. Personal: its only record. Common: the record of the
		 * given device (or, without a device, an unassigned one).
		 */
		findForTicket(ticket, deviceRef = null) {
			if (ticket.kind === 'personal') {
				return db.get('SELECT * FROM purchases WHERE ticket_ref = ? ORDER BY id LIMIT 1', [ticket.id])
					|| service.listByTicketId(ticket.ticket_id, ticket.title_id).find(row => !row.ticket_ref);
			}

			return db.all('SELECT * FROM purchases WHERE platform = ? AND title_id = ? AND device_ref IS ? ORDER BY status = \'active\' DESC, id', [
				ticket.platform, ticket.title_id, deviceRef || null
			]).find(row => {
				const file = service.ticketForRecord(row);

				return file && file.kind === 'common';
			});
		},

		/**
		 * The library file served for a record: the linked file, else the one with the record's ticket
		 * ID and title (this device's personal ticket, then common, then any personal ticket). Another
		 * ticket of the title is never substituted. A numbered record (its TIV is a server-assigned
		 * number, not the file's ID) always serves its own linked file, of whatever kind.
		 */
		ticketForRecord(purchase, device = null) {
			const { tickets } = app.services;
			const linked = purchase.ticket_ref ? tickets.get(purchase.ticket_ref) : null;

			if (linked && linked.title_id === purchase.title_id
				&& (purchase.numbered || linked.ticket_id === purchase.ticket_id)) {
				return linked;
			}

			// A record of DLC packs: only a ticket for the same packs can replace its file
			if (purchase.pack_indexes) {
				return db.all('SELECT * FROM tickets WHERE platform = ? AND title_id = ? AND (kind = \'common\' OR ticket_id = ?) ORDER BY kind = \'common\' DESC, id', [
					purchase.platform, purchase.title_id, purchase.ticket_id
				]).find(ticket => (purchase.numbered || ticket.ticket_id === purchase.ticket_id) && app.services.dlc.recordAccepts(purchase, ticket)) || null;
			}

			if (purchase.numbered) {
				return tickets.findCommon(purchase.platform, purchase.title_id) || null;
			}

			const consoleId = device && device.console_id;
			const rank = ticket => (ticket.kind === 'common' ? 1 : (consoleId && ticket.console_id === consoleId ? 0 : 2));

			return tickets.findByTicketId(purchase.ticket_id, purchase.title_id).sort((a, b) => rank(a) - rank(b) || a.id - b.id)[0] || null;
		},

		/** The next sequential ticket number, never reused and never equal to a ticket file's own ID. */
		nextTicketNumber() {
			let { value } = db.get('SELECT value FROM purchase_counter WHERE id = 1');

			do {
				value++;
			} while (db.get('SELECT 1 AS found FROM purchases WHERE ticket_id = ? UNION SELECT 1 FROM tickets WHERE ticket_id = ?', [String(value), String(value)]));

			db.run('UPDATE purchase_counter SET value = ? WHERE id = 1', [value]);

			return String(value);
		},

		/**
		 * The record that stops this ticket + device combination from being recorded, or null.
		 *  - a personal ticket has exactly one record;
		 *  - a common ticket: one record per device and title;
		 *  - without a ticket file the kind is unknown: only records of different devices can coexist
		 *    (that is only possible for a common ticket).
		 */
		conflictFor({ ticket_id: ticketId, title_id: titleId, device_ref: deviceRef, ticket = null }, excludeId = null) {
			const other = row => row && row.id !== excludeId;

			if (ticket && ticket.kind === 'personal') {
				return other(service.findForTicket(ticket, deviceRef));
			}

			if (ticket && ticket.kind === 'common') {
				const numbered = ticketId && ticketId !== ticket.ticket_id ? other(service.listByTicketId(ticketId).find(other)) : null;

				return numbered || other(deviceRef ? service.findForTicket(ticket, deviceRef) : null);
			}

			return service.listByTicketId(ticketId, titleId).find(row => other(row)
				&& (ticket || !deviceRef || !row.device_ref || row.device_ref === deviceRef)) || null;
		},

		conflictMessage(purchase, ticket = null) {
			const subject = ticket && ticket.kind === 'personal'
				? `Personal ticket ${purchase.ticket_id} already has its purchase record`
				: `A purchase record for ticket ${purchase.ticket_id} already exists`;

			return ticket && ticket.kind === 'common' && purchase.title_id === ticket.title_id
				? `A purchase record for title ${purchase.title_id} already exists on this device (#${purchase.id}, ticket ${purchase.ticket_id})`
				: `${subject} (#${purchase.id})`;
		},

		/** Active purchase records owned by a device, oldest first. */
		listForDevice(device, { includeInactive = false } = {}) {
			if (!device) {
				return [];
			}

			return db.all(`SELECT * FROM purchases WHERE device_ref = ? ${includeInactive ? '' : 'AND status = \'active\''}
				ORDER BY purchased_at, id`, [device.id]);
		},

		/**
		 * Active records of a device, one per ticket ID, in purchase order. A console holds one ticket
		 * per ID; when titles share an ID the newest record is used.
		 */
		inventoryForDevice(device) {
			const byTicketId = new Map();

			for (const row of service.listForDevice(device)) {
				byTicketId.delete(row.ticket_id);
				byTicketId.set(row.ticket_id, row);
			}

			return [...byTicketId.values()];
		},

		/** TIV strings for a device's active purchases. */
		tivsForDevice(device) {
			return service.inventoryForDevice(device).map(tivOf);
		},

		/** Active records of the same device with the same ticket ID but another title (only one can be delivered). */
		sharedTicketIdRecords(purchase) {
			return purchase && purchase.device_ref && purchase.status === 'active'
				? db.all('SELECT * FROM purchases WHERE device_ref = ? AND ticket_id = ? AND title_id <> ? AND status = \'active\' ORDER BY id', [
					purchase.device_ref, purchase.ticket_id, purchase.title_id
				])
				: [];
		},

		/**
		 * Find the ticket bytes to serve for a ticket ID requested by a device.
		 * Returns { ticket, purchase, reason } where ticket is a tickets row (or null) and reason
		 * explains a refusal: 'unknown', 'revoked', 'deleted', 'other-device', 'no-ticket-file',
		 * 'no-record' (a personal ticket without a purchase record) or 'ambiguous' (several titles
		 * share the ID and no record says which one the console owns).
		 */
		resolveTicket(device, ticketId) {
			const id = normalizeTicketId(ticketId);
			const refuse = (reason, purchase = null) => ({ ticket: null, purchase, reason });

			if (!id) {
				return refuse('unknown');
			}

			const serve = purchase => {
				const ticket = service.ticketForRecord(purchase, device);

				if (!ticket) {
					return refuse('no-ticket-file', purchase);
				}

				return service.isForeignPersonalTicket(device, ticket) ? refuse('other-device', purchase) : { ticket, purchase, reason: null };
			};

			// 1. The device's own records decide. The same record the TIV list advertises: the newest active one.
			if (device) {
				const own = db.get(`SELECT * FROM purchases WHERE device_ref = ? AND ticket_id = ? AND status = 'active'
					ORDER BY purchased_at DESC, id DESC LIMIT 1`, [device.id, id]);

				if (own) {
					return serve(own);
				}

				const inactive = db.get('SELECT * FROM purchases WHERE device_ref = ? AND ticket_id = ? ORDER BY purchased_at DESC, id DESC LIMIT 1', [device.id, id]);

				if (inactive) {
					return refuse(inactive.status, inactive);
				}
			}

			// 2. Records without an owner (and, for lookups without a device, any record)
			const open = device
				? db.all('SELECT * FROM purchases WHERE ticket_id = ? AND platform = ? AND device_ref IS NULL ORDER BY id', [id, device.platform])
				: service.listByTicketId(id);
			const active = open.filter(row => row.status === 'active');

			if (device && new Set(active.map(row => row.title_id)).size > 1) {
				return refuse('ambiguous');
			}

			if (active.length) {
				return serve(active[0]);
			}

			const isCommon = row => {
				const ticket = service.ticketForRecord(row, device);

				return Boolean(ticket && ticket.kind === 'common');
			};
			// An inactive record blocks its own personal ticket, but not a common ticket other consoles may have
			const blocked = open.find(row => !isCommon(row));

			if (blocked) {
				return refuse(blocked.status, blocked);
			}

			// 3. Records of other devices. A common ticket is not tied to them.
			const foreign = device
				? db.all(`SELECT p.* FROM purchases p WHERE p.ticket_id = ? AND p.platform = ? AND p.device_ref <> ? AND p.numbered = 0
					AND NOT EXISTS (SELECT 1 FROM tickets t WHERE t.ticket_id = p.ticket_id AND t.title_id = p.title_id AND t.kind = 'common')
					ORDER BY p.status = 'active' DESC, p.id LIMIT 1`, [id, device.platform, device.id])
				: [];

			if (foreign.length) {
				const usable = settings.get('ecs.serveOtherDevicesTickets') && foreign.find(row => row.status === 'active');

				return usable ? serve(usable) : refuse(settings.get('ecs.serveOtherDevicesTickets') ? foreign[0].status : 'other-device', foreign[0]);
			}

			// 4. No record: only common tickets
			const library = db.all('SELECT id, title_id, platform, kind FROM tickets WHERE ticket_id = ? ORDER BY id', [id])
				.filter(ticket => !device || ticket.platform === device.platform);
			const common = library.filter(ticket => ticket.kind === 'common');

			if (common.length && settings.get('ecs.serveUnrecordedTickets')) {
				if (new Set(common.map(ticket => ticket.title_id)).size > 1) {
					return refuse('ambiguous');
				}

				// The device's record of this title can have another ID (a numbered record): its status still counts
				const own = device ? service.findForTicket(common[0], device.id) : null;

				// DLC sold by pack: a common ticket says which packs a console owns, so it needs a record
				if (app.services.dlc.isPackTitle(common[0].platform, common[0].title_id)) {
					return own ? (own.status === 'active' ? serve(own) : refuse(own.status, own)) : refuse('no-record');
				}

				return own && own.status !== 'active'
					? refuse(own.status, own)
					: { ticket: app.services.tickets.get(common[0].id), purchase: own || null, reason: null };
			}

			return refuse(library.some(ticket => ticket.kind === 'personal') ? 'no-record' : 'unknown');
		},

		/**
		 * True when a personal ticket was issued to a different console than the requesting
		 * device (personal tickets only decrypt on their own console). Allowed anyway when
		 * ecs.serveOtherDevicesTickets is on, or when the device's console ID is unknown.
		 */
		isForeignPersonalTicket(device, ticket) {
			if (!device || !ticket || ticket.kind !== 'personal' || settings.get('ecs.serveOtherDevicesTickets')) {
				return false;
			}

			return Boolean(device.console_id && ticket.console_id && device.console_id !== ticket.console_id);
		},

		/** Remember a ticket ID a console asked for that the server could not serve. */
		recordUnknown(platform, ticketId, deviceId, action) {
			const now = Date.now();

			db.run(`INSERT INTO unknown_ticket_requests (platform, ticket_id, device_id, action, request_count, first_seen_at, last_seen_at)
				VALUES (?, ?, ?, ?, 1, ?, ?)
				ON CONFLICT(platform, ticket_id, device_id) DO UPDATE SET
					request_count = request_count + 1, last_seen_at = excluded.last_seen_at, action = excluded.action`, [
				platform, String(ticketId), String(deviceId || ''), action || null, now, now
			]);
		},

		/**
		 * Create a purchase record.
		 * values: { platform, ticket_id, title_id, tiv_version, device_ref, ticket_ref, item_id, transaction_id,
		 *           price_amount, currency, license_kind, limits, status, purchased_at, source, notes }
		 * For a title with a library ticket, ticket_id may be left out: the record gets
		 * the ID inside the file (or the next number, see ecs.sequentialTicketIds).
		 */
		create(values) {
			let ticketId = normalizeTicketId(values.ticket_id);
			let numbered = Boolean(values.numbered);
			const titleId = normalizeTitleId(values.title_id);
			const linked = values.ticket_ref ? app.services.tickets.get(values.ticket_ref) : null;
			const known = linked || (titleId ? (ticketId
				? service.ticketForRecord({ ticket_id: ticketId, title_id: titleId, platform: values.platform || platformForTitleId(titleId), numbered: values.numbered })
				: app.services.tickets.findCommon(values.platform || platformForTitleId(titleId), titleId)) : null);
			const fromCommon = Boolean(known && known.kind === 'common');

			if (!ticketId && !(fromCommon && !values.ticket_id)) {
				throw new Error('ticket_id must be a 64-bit decimal or 16-digit hex number');
			}

			if (!titleId) {
				throw new Error('title_id must be 16 hex digits');
			}

			const platform = values.platform || platformForTitleId(titleId);

			if (!platform) {
				throw new Error('platform is required for this title ID');
			}

			const status = values.status || 'active';

			if (!STATUSES.includes(status)) {
				throw new Error(`status must be one of ${STATUSES.join(', ')}`);
			}

			if (linked && (linked.title_id !== titleId || (ticketId && linked.ticket_id !== ticketId && !(fromCommon && values.numbered)))) {
				throw new Error(`Ticket file #${linked.id} is ticket ${linked.ticket_id} for title ${linked.title_id}, not ticket ${ticketId} for title ${titleId}`);
			}

			if (!ticketId && known) {
				ticketId = known.ticket_id;
			}

			const clash = service.conflictFor({ ticket_id: ticketId, title_id: titleId, device_ref: values.device_ref || null, ticket: known });

			if (clash) {
				throw new PurchaseConflictError(service.conflictMessage(clash, known), clash);
			}

			// Every new record gets its own number when the setting is on, unless a specific different ID was asked for
			if (known && settings.get('ecs.sequentialTicketIds') && (!ticketId || ticketId === known.ticket_id)) {
				ticketId = service.nextTicketNumber();
				numbered = true;
			}

			const now = Date.now();
			const limits = values.limits === undefined || values.limits === null ? null
				: (typeof values.limits === 'string' ? values.limits : JSON.stringify(values.limits));

			const id = db.run(`INSERT INTO purchases (platform, ticket_id, numbered, tiv_version, title_id, device_ref, ticket_ref, item_id,
				transaction_id, price_amount, currency, license_kind, limits, status, purchased_at, source, notes, created_at, updated_at)
				VALUES (:platform, :ticket_id, :numbered, :tiv_version, :title_id, :device_ref, :ticket_ref, :item_id,
				:transaction_id, :price_amount, :currency, :license_kind, :limits, :status, :purchased_at, :source, :notes, :created_at, :updated_at)`, {
				platform,
				ticket_id: ticketId,
				numbered: numbered ? 1 : 0,
				tiv_version: Number(values.tiv_version) || 0,
				title_id: titleId,
				device_ref: values.device_ref || null,
				ticket_ref: values.ticket_ref || ((fromCommon || numbered) && known ? known.id : null),
				item_id: values.item_id === undefined ? null : values.item_id,
				transaction_id: values.transaction_id || newTransactionId(),
				price_amount: values.price_amount === undefined || values.price_amount === null ? null : String(values.price_amount),
				currency: values.currency || null,
				license_kind: values.license_kind || 'PERMANENT',
				limits,
				status,
				purchased_at: values.purchased_at || now,
				source: values.source || 'manual',
				notes: values.notes || null,
				created_at: now,
				updated_at: now
			}).lastInsertRowid;

			return service.get(id);
		},

		/**
		 * Create (or link) the purchase record for a library ticket.
		 * Personal: the ticket's only record, assigned to the device whose console ID matches.
		 * Common: a new record for device_ref, with the ticket as its template.
		 * Returns { purchase, created }.
		 */
		createFromTicket(ticket, { device_ref, source = 'ticket-import', ...values } = {}) {
			const existing = service.findForTicket(ticket, device_ref);

			if (existing) {
				if (!existing.ticket_ref) {
					db.run('UPDATE purchases SET ticket_ref = ?, updated_at = ? WHERE id = ?', [ticket.id, Date.now(), existing.id]);
				}

				return { purchase: service.get(existing.id), created: false };
			}

			let deviceRef = device_ref || null;

			if (!deviceRef && ticket.kind === 'personal' && ticket.console_id) {
				const device = app.services.devices.findByConsoleId(ticket.platform, ticket.console_id);
				deviceRef = device ? device.id : null;
			}

			const purchase = service.create({
				...values,
				platform: ticket.platform,
				ticket_id: ticket.kind === 'common' ? null : ticket.ticket_id,
				title_id: ticket.title_id,
				device_ref: deviceRef,
				ticket_ref: ticket.id,
				source
			});

			return { purchase, created: true };
		},

		/**
		 * Give devices their own record of a common ticket. A device that already has one keeps it
		 * (a revoked or deleted one becomes active again).
		 * Returns { created, reactivated, existing, skipped, records: [rows] }: skipped are devices of
		 * the other platform.
		 */
		issue(ticket, devices, { source = 'issued', notes } = {}) {
			if (ticket.kind !== 'common') {
				throw new Error(`Ticket ${ticket.ticket_id} is a personal ticket: it has one record and cannot be issued to other consoles`);
			}

			return db.transaction(() => {
				const result = { created: 0, reactivated: 0, existing: 0, skipped: 0, records: [] };

				for (const device of devices) {
					if (device.platform !== ticket.platform) {
						result.skipped++;
						continue;
					}

					const outcome = service.createFromTicket(ticket, { device_ref: device.id, source, notes });
					let { purchase } = outcome;

					if (outcome.created) {
						result.created++;
					} else if (purchase.status !== 'active') {
						db.run('UPDATE purchases SET status = \'active\', updated_at = ? WHERE id = ?', [Date.now(), purchase.id]);
						purchase = service.get(purchase.id);
						result.reactivated++;
					} else {
						result.existing++;
					}

					result.records.push(purchase);
				}

				return result;
			});
		},

		/**
		 * Move every record of one device to another (system transfer). Where the target already has a
		 * record of the same ticket, it keeps its own and the source's is retired.
		 * Returns the number of records the target gained.
		 */
		transferRecords(fromRef, toRef) {
			return db.transaction(() => {
				const now = Date.now();
				let moved = 0;

				for (const row of db.all('SELECT * FROM purchases WHERE device_ref = ? ORDER BY id', [fromRef])) {
					const file = service.ticketForRecord(row);
					const own = file && file.kind === 'common'
						? service.findForTicket(file, toRef)
						: db.get('SELECT * FROM purchases WHERE device_ref = ? AND ticket_id = ? AND title_id = ?', [toRef, row.ticket_id, row.title_id]);

					if (!own) {
						db.run('UPDATE purchases SET device_ref = ?, updated_at = ? WHERE id = ?', [toRef, now, row.id]);
						moved++;
						continue;
					}

					app.services.dlc.mergeRecords(own, row);

					if (row.status === 'active' && own.status === 'deleted') {
						db.run('UPDATE purchases SET status = \'active\', updated_at = ? WHERE id = ?', [now, own.id]);
						moved++;
					}

					db.run('UPDATE purchases SET device_ref = NULL, status = \'deleted\', updated_at = ? WHERE id = ?', [now, row.id]);
				}

				return moved;
			});
		},

		/** Link records without a file to a common ticket that was just added (again) to the library. */
		relinkCommonTicket(ticket) {
			return db.run(`UPDATE purchases SET ticket_ref = ?, updated_at = ? WHERE ticket_ref IS NULL AND pack_indexes IS NULL AND platform = ? AND title_id = ?
				AND (numbered = 1 OR ticket_id = ?)`, [ticket.id, Date.now(), ticket.platform, ticket.title_id, ticket.ticket_id]).changes;
		},

		/**
		 * The record of a ticket that was just added to the library: { purchase, created }, or null when
		 * it gets none (common tickets, or ecs.autoCreatePurchases is off).
		 */
		recordImportedTicket(ticket) {
			if (ticket.kind !== 'personal' || !settings.get('ecs.autoCreatePurchases')) {
				return null;
			}

			return service.createFromTicket(ticket);
		},

		/** Called after a ticket is added to the library. Returns its purchase record or null. */
		onTicketImported(ticket) {
			const outcome = service.recordImportedTicket(ticket);

			return outcome && outcome.purchase;
		},

		/**
		 * Purchase history for a device (AccountListPurchaseHistory).
		 * Returns { total, rows }.
		 */
		history(device, { begin, end, offset = 0, limit = 100 } = {}) {
			if (!device) {
				return { total: 0, rows: [] };
			}

			const where = ['device_ref = :device', 'status != \'deleted\''];
			const params = { device: device.id };

			if (begin) {
				where.push('purchased_at >= :begin');
				params.begin = Number(begin);
			}

			if (end) {
				where.push('purchased_at <= :end');
				params.end = Number(end);
			}

			const clause = where.join(' AND ');
			const total = db.get(`SELECT COUNT(*) AS count FROM purchases WHERE ${clause}`, params).count;
			const rows = db.all(`SELECT * FROM purchases WHERE ${clause} ORDER BY purchased_at DESC, id DESC LIMIT :limit OFFSET :offset`, {
				...params,
				limit: Math.max(0, Math.min(Number(limit) || 100, 1000)),
				offset: Math.max(0, Number(offset) || 0)
			});

			return { total, rows };
		}
	};

	return service;
}

module.exports = {
	create,
	PurchaseConflictError,
	normalizeTicketId,
	tivOf
};
