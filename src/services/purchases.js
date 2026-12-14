// Known tickets / purchase records.
//
// A purchase record says "ticket <TicketId> for title <TitleId> belongs to
// device <X>, and this library ticket is what we serve for it". ECS uses
// these records to build a console's TIV list (GetAccountStatus,
// AccountListETicketIds), to answer AccountGetETickets /
// AccountGetETicketDetails, and for purchase history.

const crypto = require('crypto');
const settingsModule = require('../database/settings');
const { normalizeTitleId, platformForTitleId } = require('../lib/platforms');

settingsModule.define('ecs.serveUnrecordedTickets', {
	group: 'ECS',
	default: true,
	description: 'Serve a ticket from the ticket library when a console asks for its TicketId even if no purchase record exists for it.'
});

settingsModule.define('ecs.serveOtherDevicesTickets', {
	group: 'ECS',
	default: false,
	description: 'Serve tickets whose purchase record belongs to a different device. Personal tickets only work on the console they were issued to, so this is rarely useful.'
});

settingsModule.define('ecs.autoCreatePurchases', {
	group: 'ECS',
	default: true,
	description: 'Create a purchase record automatically for each personal ticket added to the ticket library (and assign it to the device with the matching console ID).'
});

const STATUSES = ['active', 'revoked', 'deleted'];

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

		findByTicketId(ticketId) {
			const id = normalizeTicketId(ticketId);

			return id ? db.get('SELECT * FROM purchases WHERE ticket_id = ?', [id]) : undefined;
		},

		/** Active purchase records owned by a device, oldest first. */
		listForDevice(device, { includeInactive = false } = {}) {
			if (!device) {
				return [];
			}

			return db.all(`SELECT * FROM purchases WHERE device_ref = ? ${includeInactive ? '' : 'AND status = \'active\''}
				ORDER BY purchased_at, id`, [device.id]);
		},

		/** TIV strings for a device's active purchases. */
		tivsForDevice(device) {
			return service.listForDevice(device).map(tivOf);
		},

		/**
		 * Find the ticket bytes to serve for a ticket ID requested by a device.
		 * Returns { ticket, purchase, reason } where ticket is a tickets row (or null)
		 * and reason explains a refusal ('unknown', 'revoked', 'other-device', 'no-ticket-file').
		 */
		resolveTicket(device, ticketId) {
			const id = normalizeTicketId(ticketId);

			if (!id) {
				return { ticket: null, purchase: null, reason: 'unknown' };
			}

			const purchase = db.get('SELECT * FROM purchases WHERE ticket_id = ?', [id]);

			if (purchase) {
				if (purchase.status !== 'active') {
					return { ticket: null, purchase, reason: purchase.status };
				}

				if (device && purchase.device_ref && purchase.device_ref !== device.id && !settings.get('ecs.serveOtherDevicesTickets')) {
					return { ticket: null, purchase, reason: 'other-device' };
				}

				let ticket = purchase.ticket_ref ? app.services.tickets.get(purchase.ticket_ref) : null;

				if (!ticket) {
					[ticket] = app.services.tickets.findByTicketId(id);
				}

				if (!ticket) {
					return { ticket: null, purchase, reason: 'no-ticket-file' };
				}

				if (service.isForeignPersonalTicket(device, ticket)) {
					return { ticket: null, purchase, reason: 'other-device' };
				}

				return { ticket, purchase, reason: null };
			}

			if (settings.get('ecs.serveUnrecordedTickets')) {
				const [ticket] = app.services.tickets.findByTicketId(id);

				if (ticket && service.isForeignPersonalTicket(device, ticket)) {
					return { ticket: null, purchase: null, reason: 'other-device' };
				}

				if (ticket) {
					return { ticket, purchase: null, reason: null };
				}
			}

			return { ticket: null, purchase: null, reason: 'unknown' };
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
		 */
		create(values) {
			const ticketId = normalizeTicketId(values.ticket_id);
			const titleId = normalizeTitleId(values.title_id);

			if (!ticketId) {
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

			const now = Date.now();
			const limits = values.limits === undefined || values.limits === null ? null
				: (typeof values.limits === 'string' ? values.limits : JSON.stringify(values.limits));

			const id = db.run(`INSERT INTO purchases (platform, ticket_id, tiv_version, title_id, device_ref, ticket_ref, item_id,
				transaction_id, price_amount, currency, license_kind, limits, status, purchased_at, source, notes, created_at, updated_at)
				VALUES (:platform, :ticket_id, :tiv_version, :title_id, :device_ref, :ticket_ref, :item_id,
				:transaction_id, :price_amount, :currency, :license_kind, :limits, :status, :purchased_at, :source, :notes, :created_at, :updated_at)`, {
				platform,
				ticket_id: ticketId,
				tiv_version: Number(values.tiv_version) || 0,
				title_id: titleId,
				device_ref: values.device_ref || null,
				ticket_ref: values.ticket_ref || null,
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
		 * Personal tickets are assigned to the device whose console ID matches.
		 * Returns { purchase, created }.
		 */
		createFromTicket(ticket, { device_ref, source = 'ticket-import' } = {}) {
			const existing = db.get('SELECT * FROM purchases WHERE ticket_id = ?', [ticket.ticket_id]);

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
				platform: ticket.platform,
				ticket_id: ticket.ticket_id,
				title_id: ticket.title_id,
				device_ref: deviceRef,
				ticket_ref: ticket.id,
				source
			});

			return { purchase, created: true };
		},

		/** Called after a ticket is added to the library (respects ecs.autoCreatePurchases). */
		onTicketImported(ticket) {
			if (ticket.kind !== 'personal' || !settings.get('ecs.autoCreatePurchases')) {
				return null;
			}

			return service.createFromTicket(ticket).purchase;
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
	normalizeTicketId,
	tivOf
};
