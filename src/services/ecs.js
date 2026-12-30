// ECS (ECommerceSOAP) domain logic shared by the SOAP handler and the web UI:
// account balances, eCards, purchase history, taxes and the purchase flow.
//
// Amounts are integers in the smallest currency unit (devices.balance unit).
// How they are written on the wire is the ecs.amountFormat setting.
//
// The purchase flow (AccountPurchaseTitle / DownloadExpressETicket) never
// creates tickets: it only hands out a ticket the operator already put in the
// ticket library, a personal ticket of that console or a common ticket.
//
// Cross-area contract (see the implementation brief):
//   checkECard(platform, ecardId, device) -> { found, usable, attributes: [{ Name, Value }], ecard }
//   adjustBalance(device, delta, { type, note, itemId, titleId }) -> new balance (records a transaction)

const crypto = require('crypto');
const settingsModule = require('../database/settings');
const { normalizeTitleId, isPlatform } = require('../lib/platforms');
const { makeTicket } = require('./tickets');

settingsModule.define('ecs.latestEulaVersion', {
	group: 'ECS',
	default: -1,
	description: 'LatestEulaVersion sent in GetAccountStatus (right after EulaVersion). -1 leaves the element out, like every known replacement server; 3DS NIM parses it when present.'
});

settingsModule.define('ecs.countryAttribits.wup', {
	group: 'ECS',
	default: 12,
	description: 'CountryAttribits value sent to Wii U consoles (GetAccountStatus, GetCountryAttributes). Every Wii U implementation sends 12; meaning unknown.'
});

settingsModule.define('ecs.countryAttribits.ctr', {
	group: 'ECS',
	default: 15,
	description: 'CountryAttribits value sent to 3DS consoles (GetAccountStatus, GetCountryAttributes). Every 3DS implementation sends 15; meaning unknown.'
});

// Format inferred: real Balance/Price captures are not public; the 3DS client parses Amount
// as an opaque string (cleaninty types.py AmountCurrencyPair). "decimal" is the default
// because it is the only form that states amounts below one currency unit (0.01) unambiguously.
settingsModule.define('ecs.amountFormat', {
	group: 'ECS',
	default: 'decimal',
	options: ['decimal', 'integer'],
	description: 'How money amounts are written for consoles. "decimal" (default) sends currency units with the currency\'s decimals, e.g. 0.01 or 25.00, so balances as small as one cent show correctly. "integer" sends the stored smallest-unit value as-is (e.g. 2500 for 25.00), like the known replacement servers that used points-style balances.'
});

settingsModule.define('ecs.chargeBalance', {
	group: 'ECS',
	default: true,
	description: 'Deduct the CAS item price from the account balance on AccountPurchaseTitle / DownloadExpressETicket (purchases fail when the balance is too low). When off, every purchase is free.'
});

settingsModule.define('ecs.allowFreeReplenishment', {
	group: 'ECS',
	default: false,
	description: 'Let consoles add funds with AccountReplenishment without an eCard (free top-ups of one of ecs.replenishAmounts).'
});

settingsModule.define('ecs.replenishAmounts', {
	group: 'ECS',
	type: 'json',
	default: [1000, 2000, 5000],
	description: 'Amounts (smallest currency unit) a free top-up may add. An empty list allows any positive amount.'
});

settingsModule.define('ecs.maxBalance', {
	group: 'ECS',
	default: 0,
	description: 'Highest balance (smallest currency unit) eCards and top-ups may bring an account to. 0 = no limit.'
});

settingsModule.define('ecs.honourTicketDeletion', {
	group: 'ECS',
	default: true,
	description: 'When a console calls AccountDeleteTitleETickets, mark its purchase records for those titles as deleted (they leave its TIV list until bought again). When off the request is only logged.'
});

settingsModule.define('ecs.taxRate', {
	group: 'ECS taxes',
	default: 0,
	description: 'Tax rate in percent used by GetTaxes / GetPurchaseInfo (0 = tax free).'
});

settingsModule.define('ecs.taxRatesByCountry', {
	group: 'ECS taxes',
	type: 'json',
	default: {},
	description: 'Per-country tax rates in percent overriding ecs.taxRate, e.g. { "DE": 19, "US": 0 }.'
});

settingsModule.define('ecs.taxIncluded', {
	group: 'ECS taxes',
	default: false,
	description: 'Prices already include tax (EU style). When off, tax is added on top (TaxExcluded = true).'
});

settingsModule.define('ecs.taxType', {
	group: 'ECS taxes',
	default: 'VAT',
	description: 'TaxType reported in GetTaxes.'
});

settingsModule.define('ecs.taxCategory', {
	group: 'ECS taxes',
	default: 'DD',
	description: 'TaxCategory reported per item in GetTaxes (shopdeck sends DD).'
});

settingsModule.define('ecs.taxLocationId', {
	group: 'ECS taxes',
	default: 71662,
	description: 'TaxLocationId reported by GetTaxes / GetTaxLocation (shopdeck sends 71662).'
});

settingsModule.define('ecs.autoGenerateTicket', {
	group: 'ECS',
	default: true,
	description: 'Make common ticket if none found'
});

// Error codes. 901/902/903 and 701 are documented (cleaninty, shopdeck, Cemu napi.h);
// messages for 901/902/903 are the official servers' (shopdeck templates, cleaninty ias.py).
// Codes 640-646 are NOT documented anywhere: inferred, chosen by this server. Admins can
// remap any response with a SOAP override.
const ERRORS = {
	NOT_REGISTERED: [901, 'IAS - Device Id is not registered'],
	BAD_ACCOUNT: [902, 'IAS - Account Id is not registered'],
	BAD_TOKEN: [903, 'IAS - Invalid device token'],
	// Cemu napi.h: 701 ECS_NO_PERMISSION, seen on AccountGetETickets (message inferred)
	NO_PERMISSION: [701, 'ECS - No permission'],
	INVALID_PARAMETER: [640, 'ECS - Invalid parameter'],
	ECARD_INVALID: [641, 'ECS - Invalid ECard'],
	ECARD_UNUSABLE: [642, 'ECS - ECard cannot be used'],
	ECARD_WRONG_TYPE: [643, 'ECS - ECard cannot be used for this purchase'],
	INSUFFICIENT_BALANCE: [644, 'ECS - Insufficient balance'],
	BALANCE_LIMIT: [645, 'ECS - Balance limit exceeded'],
	REPLENISH_UNAVAILABLE: [646, 'ECS - Replenishment is not available']
};

class EcsError extends Error {
	/**
	 * @param {string} key a key of ERRORS
	 * @param {string} [message] overrides the default message
	 * @param {object} [fields] extra SOAP response fields
	 */
	constructor(key, message, fields) {
		const [code, defaultMessage] = ERRORS[key];
		super(message || defaultMessage);
		this.key = key;
		this.code = code;
		this.fields = fields || null;
	}
}

const ECARD_TYPES = ['points', 'title', 'item'];
const ECARD_STATUSES = ['active', 'used', 'disabled'];
const ECARD_PLATFORMS = ['*', 'wup', 'ctr'];

// Transaction types written by this server (Transactions/Type is at most 16 characters, cleaninty ecs.py).
// PURCHGAME is the only value known from a real client (Wii Shop); the others are inferred.
const TRANSACTION_TYPES = ['PURCHGAME', 'ECARD', 'REPLENISH', 'ADJUST', 'REFUND'];

// Currencies without a minor unit (as shown in the eShops)
const ZERO_DECIMAL_CURRENCIES = new Set(['JPY', 'KRW', 'TWD', 'CLP', 'CREDIT', 'POINTS']);

const CODE_ALPHABETS = {
	digits: '0123456789',
	alphanumeric: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no 0/O/1/I to avoid typos
};

function minorDigits(currency) {
	return ZERO_DECIMAL_CURRENCIES.has(String(currency || '').toUpperCase()) ? 0 : 2;
}

/** eCard code as stored: upper case, without spaces or dashes. Returns null when invalid. */
function normalizeCode(code) {
	if (typeof code !== 'string' && typeof code !== 'number') {
		return null;
	}

	const text = String(code).toUpperCase().replace(/[\s-]/g, '');

	return /^[A-Z0-9]{4,64}$/.test(text) ? text : null;
}

/** A new random 32-hex-digit ReferenceId (AccountListPurchaseHistory requires exactly 32 hex characters). */
function newReference() {
	return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function randomCode(alphabet, length) {
	let code = '';

	for (let i = 0; i < length; i++) {
		code += alphabet[crypto.randomInt(alphabet.length)];
	}

	return code;
}

function parseJson(text, fallback) {
	if (!text) {
		return fallback;
	}

	try {
		return JSON.parse(text);
	} catch {
		return fallback;
	}
}

/** Given a device + title info, return the ticket to use.
 *  First look for an existing common or personal ticket that can serve.
 *  If none exists and auto-generation is enabled, generate a new common one.
 */
function getTicketForPurchase(device, titleId) {
	const id = normalizeTitleId(titleId);
	if (!device || !id) return null;
	// Look for any existing ticket that can be reused:
	//  - Personal tickets tied to this console (active or unassigned).
	//  - Common tickets on the same platform/title.
	const tickets = db.all(
		`SELECT * FROM tickets WHERE platform = ? AND title_id = ?
         AND (kind = 'common' OR (kind = 'personal' AND console_id = ?))
         ORDER BY kind = 'personal' DESC, COALESCE(title_version, 0) DESC, id DESC`,
		[device.platform, id, device.console_id || null]
	);
	for (const ticket of tickets) {
		const purchase = app.services.purchases.findForTicket(ticket, device.id) || null;
		// Skip if this is already assigned to another console.
		if (purchase && purchase.device_ref !== device.id) continue;
		// A revoked personal record means we shouldn't reuse it via a common ticket.
		if (purchase && purchase.status === 'revoked') continue;
		const file = (purchase && app.services.purchases.ticketForRecord(purchase, device)) || ticket;
		return { ticket: file, owned: Boolean(purchase && purchase.device_ref === device.id) };
	}
	// No suitable existing ticket → generate a new common one.
	if (settings.get('ecs.autoGenerateTicket') !== false) {
		app.logger.warn(`[ECS] Auto-generating ticket for ${titleId} on platform ${device.platform}`);
		return {
			ticket: makeTicket(device.platform, id, 0, [], 'common'),
			owned: false
		};
	}
	// No generation allowed and no existing ticket.
	return null;
}

function create(app) {
	const { db, settings } = app;

	function deviceRow(device) {
		if (device === null || device === undefined) {
			return null;
		}

		const id = typeof device === 'object' ? device.id : device;

		return app.services.devices.findById(id) || null;
	}

	function getTransaction(id) {
		return db.get('SELECT * FROM ecs_transactions WHERE id = ?', [id]);
	}

	/** findPurchasableTicket for DLC sold by pack: the ticket for what the console will own after buying the item. */
	function planPacks(device, titleId, itemId) {
		const item = itemId === null ? null : app.services.cas.getItem(device.platform, itemId);

		if (itemId !== null && (!item || item.title_id !== titleId)) {
			throw new EcsError('INVALID_PARAMETER', 'ECS - ItemId does not belong to TitleId');
		}

		const plan = app.services.dlc.plan(device, titleId, item);

		if (plan.error === 'item') {
			throw new EcsError('INVALID_PARAMETER', 'ECS - This DLC is sold by pack: ItemId is required');
		}

		if (plan.error === 'no-ticket') {
			app.logger.warn(`[ECS] No ticket of ${titleId} for device ${device.device_id} grants exactly content indexes ${plan.indexes.join(', ')}; add one to the ticket library`);

			throw new EcsError('NO_PERMISSION', 'ECS - No ticket for this combination of DLC packs is available');
		}

		return plan.error ? { ticket: null, reason: plan.error } : { ...plan, owned: plan.active };
	}

	const service = {
		ERRORS,
		EcsError,
		ECARD_TYPES,
		ECARD_STATUSES,
		ECARD_PLATFORMS,
		TRANSACTION_TYPES,
		CODE_ALPHABETS,
		normalizeCode,
		newReference,
		minorDigits,

		// ---- Money -----------------------------------------------------------------

		/** Currency of an account's balance: its own, else its country's (countries service). */
		currencyFor(device) {
			if (device && device.currency) {
				return device.currency;
			}

			const countries = app.services.countries;

			return countries ? countries.currencyFor(device && device.country, device && device.region) : 'USD';
		},

		/** Wire text for an amount in the smallest unit (ecs.amountFormat). */
		formatAmount(minor, currency) {
			const value = Math.trunc(Number(minor) || 0);

			if (settings.get('ecs.amountFormat') !== 'decimal') {
				return String(value);
			}

			const digits = minorDigits(currency);

			if (!digits) {
				return String(value);
			}

			const scale = 10 ** digits;
			const abs = Math.abs(value);

			return `${value < 0 ? '-' : ''}${Math.floor(abs / scale)}.${String(abs % scale).padStart(digits, '0')}`;
		},

		/**
		 * Parse a stored amount (e.g. a CAS price_amount) into the smallest unit:
		 * "1000" is already the smallest unit, "10.50" is major units. Returns null when invalid.
		 */
		parseAmount(text, currency) {
			if (text === undefined || text === null) {
				return null;
			}

			const value = String(text).trim();

			if (/^-?\d+$/.test(value)) {
				return Number(value);
			}

			if (/^-?\d+\.\d+$/.test(value)) {
				return Math.round(Number(value) * (10 ** minorDigits(currency)));
			}

			return null;
		},

		/**
		 * Parse an amount a console sent, written as ecs.amountFormat says: in "decimal" mode a
		 * plain integer is in major units ("10" = 10.00); otherwise as parseAmount.
		 */
		parseWireAmount(text, currency) {
			const value = text === undefined || text === null ? '' : String(text).trim();

			if (/^-?\d+$/.test(value) && settings.get('ecs.amountFormat') === 'decimal') {
				return Number(value) * (10 ** minorDigits(currency));
			}

			return service.parseAmount(value, currency);
		},

		/** Tax-style amount: shopdeck writes "<price>.00" in integer mode. */
		formatTaxAmount(minor, currency) {
			// Currencies without decimals (JPY, KRW, TWD...) are always whole numbers
			if (settings.get('ecs.amountFormat') === 'decimal' || !minorDigits(currency)) {
				return service.formatAmount(minor, currency);
			}

			return `${Math.trunc(Number(minor) || 0)}.00`;
		},

		/** { Amount, Currency } for an account (the Balance element). */
		balanceElement(device) {
			const currency = service.currencyFor(device);

			return {
				Amount: service.formatAmount(device ? device.balance : 0, currency),
				Currency: currency
			};
		},

		// ---- Balance and transactions --------------------------------------------

		/**
		 * Change a balance and record the transaction (atomic).
		 * options: { type = 'ADJUST', note, itemId, titleId, currency, ecardRef, purchaseRef,
		 *            transactionId, allowNegative = false, enforceMax = false }
		 * Returns { balance, transaction }. Throws EcsError INSUFFICIENT_BALANCE / BALANCE_LIMIT.
		 */
		applyBalanceChange(device, delta, options = {}) {
			const amount = Math.trunc(Number(delta));

			if (!Number.isFinite(amount)) {
				throw new EcsError('INVALID_PARAMETER', 'Balance change must be a number');
			}

			const type = String(options.type || 'ADJUST').toUpperCase().slice(0, 16);

			return db.transaction(() => {
				const row = deviceRow(device);

				if (!row) {
					throw new EcsError('INVALID_PARAMETER', 'Unknown device');
				}

				const balance = (Number(row.balance) || 0) + amount;

				if (balance < 0 && !options.allowNegative) {
					throw new EcsError('INSUFFICIENT_BALANCE');
				}

				const max = Number(settings.get('ecs.maxBalance')) || 0;

				if (options.enforceMax && max > 0 && amount > 0 && balance > max) {
					throw new EcsError('BALANCE_LIMIT');
				}

				const now = Date.now();
				const currency = options.currency || service.currencyFor(row);

				db.run('UPDATE devices SET balance = ?, updated_at = ? WHERE id = ?', [balance, now, row.id]);

				const id = db.run(`INSERT INTO ecs_transactions (transaction_id, device_ref, type, amount, currency, balance_after,
					item_id, title_id, ecard_ref, purchase_ref, reference, note, created_at)
					VALUES (:transaction_id, :device_ref, :type, :amount, :currency, :balance_after,
					:item_id, :title_id, :ecard_ref, :purchase_ref, :reference, :note, :created_at)`, {
					transaction_id: options.transactionId || app.services.purchases.newTransactionId(),
					device_ref: row.id,
					type,
					amount,
					currency,
					balance_after: balance,
					item_id: options.itemId === undefined || options.itemId === null ? null : Number(options.itemId),
					title_id: options.titleId ? normalizeTitleId(options.titleId) : null,
					ecard_ref: options.ecardRef || null,
					purchase_ref: options.purchaseRef || null,
					reference: newReference(),
					note: options.note ? String(options.note).slice(0, 1000) : null,
					created_at: now
				}).lastInsertRowid;

				return { balance, transaction: getTransaction(id) };
			});
		},

		/** Contract method: change a balance, record the transaction, return the new balance. */
		adjustBalance(device, delta, options = {}) {
			return service.applyBalanceChange(device, delta, options).balance;
		},

		getTransaction,

		/** Admin listing: { items, total }. filters: { deviceRef, type, limit, offset } */
		listTransactions({ deviceRef, type, limit = 100, offset = 0 } = {}) {
			const where = [];
			const params = {};

			if (deviceRef !== undefined && deviceRef !== null) {
				where.push('t.device_ref = :device');
				params.device = deviceRef;
			}

			if (type) {
				where.push('t.type = :type');
				params.type = String(type).toUpperCase();
			}

			const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
			const total = db.get(`SELECT COUNT(*) AS count FROM ecs_transactions t ${clause}`, params).count;
			const items = db.all(`SELECT t.*, d.device_id, d.platform, d.account_id, e.code AS ecard_code
				FROM ecs_transactions t
				LEFT JOIN devices d ON d.id = t.device_ref
				LEFT JOIN ecs_ecards e ON e.id = t.ecard_ref
				${clause} ORDER BY t.created_at DESC, t.id DESC LIMIT :limit OFFSET :offset`, { ...params, limit, offset });

			return { items, total };
		},

		/**
		 * Purchase history for AccountListPurchaseHistory: the device's purchase records plus the
		 * balance transactions that are not a purchase charge (eCards, top-ups). Admin
		 * adjustments are not shown to consoles. Newest first.
		 * Returns { total, rows } where each row has kind 'purchase' or 'transaction'.
		 */
		history(device, { begin, end, offset = 0, limit = 100 } = {}) {
			if (!device) {
				return { total: 0, rows: [] };
			}

			const params = { device: device.id };
			let purchaseDates = '';
			let transactionDates = '';

			if (begin !== undefined && begin !== null) {
				params.begin = Number(begin);
				purchaseDates += ' AND p.purchased_at >= :begin';
				transactionDates += ' AND t.created_at >= :begin';
			}

			if (end !== undefined && end !== null) {
				params.end = Number(end);
				purchaseDates += ' AND p.purchased_at <= :end';
				transactionDates += ' AND t.created_at <= :end';
			}

			const union = `
				SELECT 'purchase' AS kind, p.id AS ref, p.purchased_at AS date FROM purchases p
					WHERE p.device_ref = :device AND p.status != 'deleted'${purchaseDates}
				UNION ALL
				SELECT 'transaction' AS kind, t.id AS ref, t.created_at AS date FROM ecs_transactions t
					WHERE t.device_ref = :device AND t.purchase_ref IS NULL AND t.type != 'ADJUST'${transactionDates}`;

			const total = db.get(`SELECT COUNT(*) AS count FROM (${union})`, params).count;
			const refs = db.all(`SELECT * FROM (${union}) ORDER BY date DESC, kind, ref DESC LIMIT :limit OFFSET :offset`, {
				...params,
				limit: Math.max(0, Math.min(Number(limit) || 100, 1000)),
				offset: Math.max(0, Number(offset) || 0)
			});

			const rows = refs.map(entry => (entry.kind === 'purchase'
				? { kind: 'purchase', purchase: app.services.purchases.get(entry.ref) }
				: { kind: 'transaction', transaction: getTransaction(entry.ref) }));

			return { total, rows };
		},

		// ---- eCards ------------------------------------------------------------------

		getECard(id) {
			return db.get('SELECT * FROM ecs_ecards WHERE id = ?', [id]);
		},

		findECard(code) {
			const normalized = normalizeCode(code);

			return normalized ? db.get('SELECT * FROM ecs_ecards WHERE code = ?', [normalized]) : undefined;
		},

		/**
		 * Whether an eCard can be redeemed now by a device on a platform.
		 * Returns { usable, state, reason } with state ACTIVE | USED | DISABLED | EXPIRED | WRONG_PLATFORM | WRONG_CURRENCY.
		 */
		ecardState(ecard, { platform, device } = {}) {
			if (ecard.status === 'disabled') {
				return { usable: false, state: 'DISABLED', reason: 'This eCard has been disabled' };
			}

			if (ecard.status === 'used' || ecard.uses >= ecard.max_uses) {
				return { usable: false, state: 'USED', reason: 'This eCard has already been used' };
			}

			if (ecard.expires_at && ecard.expires_at < Date.now()) {
				return { usable: false, state: 'EXPIRED', reason: 'This eCard has expired' };
			}

			if (platform && ecard.platform !== '*' && ecard.platform !== platform) {
				return { usable: false, state: 'WRONG_PLATFORM', reason: 'This eCard is for another platform' };
			}

			if (device && ecard.type === 'points' && ecard.currency && ecard.currency !== service.currencyFor(device)) {
				return { usable: false, state: 'WRONG_CURRENCY', reason: 'This eCard is in another currency' };
			}

			return { usable: true, state: 'ACTIVE', reason: null };
		},

		/**
		 * ECardAttributes Name/Value pairs describing a card.
		 * Format inferred: the attribute names are not documented anywhere; these are this server's.
		 * requested: names the console asked for (CheckECard ECardAttributes); empty = all.
		 */
		ecardAttributes(ecard, state, requested = [], device = null) {
			const currency = ecard.currency || service.currencyFor(device);
			const all = [
				{ Name: 'ECardType', Value: ecard.type.toUpperCase() },
				{ Name: 'Status', Value: state.state },
				{ Name: 'Usable', Value: state.usable ? 'true' : 'false' },
				ecard.type === 'points' ? { Name: 'Amount', Value: service.formatAmount(ecard.amount, currency) } : null,
				ecard.type === 'points' ? { Name: 'Currency', Value: currency } : null,
				ecard.title_id ? { Name: 'TitleId', Value: ecard.title_id } : null,
				ecard.item_id !== null && ecard.item_id !== undefined ? { Name: 'ItemId', Value: String(ecard.item_id) } : null,
				{ Name: 'RemainingUses', Value: String(Math.max(0, ecard.max_uses - ecard.uses)) },
				ecard.expires_at ? { Name: 'ExpirationDate', Value: String(ecard.expires_at) } : null
			].filter(Boolean);

			const wanted = (requested || []).filter(Boolean);

			if (!wanted.length) {
				return all;
			}

			return wanted.map(name => all.find(attribute => attribute.Name === name)).filter(Boolean);
		},

		/** Contract method (also used by CAS/IAS): look up an eCard for a console. */
		checkECard(platform, ecardId, device, requested = []) {
			const ecard = service.findECard(ecardId);

			if (!ecard) {
				return { found: false, usable: false, state: 'INVALID', reason: 'Unknown eCard', attributes: [], ecard: null };
			}

			const state = service.ecardState(ecard, { platform, device });

			return {
				found: true,
				usable: state.usable,
				state: state.state,
				reason: state.reason,
				attributes: service.ecardAttributes(ecard, state, requested, device),
				ecard
			};
		},

		/**
		 * Consume one use of an eCard (call inside a transaction after checking it).
		 * Throws EcsError ECARD_UNUSABLE if it was used up in the meantime.
		 */
		consumeECard(ecard, device, platform) {
			return db.transaction(() => {
				const row = service.getECard(ecard.id);
				const state = row ? service.ecardState(row, { platform, device }) : { usable: false, reason: 'Unknown eCard' };

				if (!state.usable) {
					throw new EcsError('ECARD_UNUSABLE', `ECS - ${state.reason}`);
				}

				const uses = row.uses + 1;
				const now = Date.now();

				db.run('UPDATE ecs_ecards SET uses = ?, status = ?, redeemed_by = ?, redeemed_at = ?, updated_at = ? WHERE id = ?', [
					uses, uses >= row.max_uses ? 'used' : 'active', device ? device.id : null, now, now, row.id
				]);

				return service.getECard(row.id);
			});
		},

		/**
		 * Redeem a points eCard onto an account balance (AccountReplenishment).
		 * Returns { balance, transaction, ecard }.
		 */
		redeemPointsECard(code, device, platform) {
			const check = service.checkECard(platform, code, device);

			if (!check.found) {
				throw new EcsError('ECARD_INVALID');
			}

			if (!check.usable) {
				throw new EcsError('ECARD_UNUSABLE', `ECS - ${check.reason}`, { ECardAttributes: check.attributes });
			}

			if (check.ecard.type !== 'points') {
				throw new EcsError('ECARD_WRONG_TYPE', 'ECS - This eCard is a download code, not a points card');
			}

			return db.transaction(() => {
				const ecard = service.consumeECard(check.ecard, device, platform);
				const result = service.applyBalanceChange(device, ecard.amount, {
					type: 'ECARD',
					ecardRef: ecard.id,
					note: `eCard ${ecard.code}`,
					enforceMax: true
				});

				return { ...result, ecard };
			});
		},

		/**
		 * Create one eCard. values: { code, platform, type, amount, currency, title_id, item_id,
		 * max_uses, expires_at, notes, status }. Throws Error with a readable message on bad input.
		 */
		createECard(values) {
			const clean = service.validateECard(values, { partial: false });
			const now = Date.now();

			if (!clean.code) {
				clean.code = service.uniqueCode({});
			}

			if (service.findECard(clean.code)) {
				throw new Error(`An eCard with code ${clean.code} already exists`);
			}

			const id = db.run(`INSERT INTO ecs_ecards (code, platform, type, amount, currency, title_id, item_id, uses, max_uses,
				status, expires_at, notes, created_at, updated_at)
				VALUES (:code, :platform, :type, :amount, :currency, :title_id, :item_id, 0, :max_uses,
				:status, :expires_at, :notes, :created_at, :updated_at)`, {
				code: clean.code,
				platform: clean.platform || '*',
				type: clean.type,
				amount: clean.amount === undefined ? null : clean.amount,
				currency: clean.currency || null,
				title_id: clean.title_id || null,
				item_id: clean.item_id === undefined ? null : clean.item_id,
				max_uses: clean.max_uses || 1,
				status: clean.status || 'active',
				expires_at: clean.expires_at || null,
				notes: clean.notes || null,
				created_at: now,
				updated_at: now
			}).lastInsertRowid;

			return service.getECard(id);
		},

		/**
		 * Validate eCard fields. With partial = true only the given keys are checked
		 * (and the merged result must still be consistent).
		 */
		validateECard(values, { partial = false, existing = null } = {}) {
			const out = {};
			const has = key => values[key] !== undefined;

			if (has('code') && values.code !== null && values.code !== '') {
				out.code = normalizeCode(values.code);

				if (!out.code) {
					throw new Error('code must be 4-64 letters or digits (spaces and dashes are ignored)');
				}
			}

			if (has('platform') || !partial) {
				out.platform = values.platform || '*';

				if (!ECARD_PLATFORMS.includes(out.platform)) {
					throw new Error('platform must be *, wup or ctr');
				}
			}

			if (has('type') || !partial) {
				out.type = values.type || 'points';

				if (!ECARD_TYPES.includes(out.type)) {
					throw new Error(`type must be one of ${ECARD_TYPES.join(', ')}`);
				}
			}

			if (has('amount')) {
				out.amount = values.amount === null || values.amount === '' ? null : Number(values.amount);

				if (out.amount !== null && (!Number.isInteger(out.amount) || out.amount <= 0 || out.amount > 1e9)) {
					throw new Error('amount must be a positive whole number (smallest currency unit)');
				}
			}

			if (has('currency')) {
				out.currency = values.currency ? String(values.currency).trim().toUpperCase() : null;

				if (out.currency && !/^[A-Z]{3,10}$/.test(out.currency)) {
					throw new Error('currency must be a currency code like USD');
				}
			}

			if (has('title_id')) {
				out.title_id = values.title_id ? normalizeTitleId(values.title_id) : null;

				if (values.title_id && !out.title_id) {
					throw new Error('title_id must be 16 hex digits');
				}
			}

			if (has('item_id')) {
				out.item_id = values.item_id === null || values.item_id === '' ? null : Number(values.item_id);

				if (out.item_id !== null && (!Number.isInteger(out.item_id) || out.item_id < 0 || out.item_id > 0x7FFFFFFF)) {
					throw new Error('item_id must be a whole number');
				}
			}

			if (has('max_uses')) {
				out.max_uses = values.max_uses === null || values.max_uses === '' ? 1 : Number(values.max_uses);

				if (!Number.isInteger(out.max_uses) || out.max_uses < 1 || out.max_uses > 1e6) {
					throw new Error('max_uses must be at least 1');
				}
			}

			if (has('expires_at')) {
				out.expires_at = values.expires_at === null || values.expires_at === '' ? null : Number(values.expires_at);

				if (out.expires_at !== null && (!Number.isInteger(out.expires_at) || out.expires_at <= 0)) {
					throw new Error('expires_at must be a timestamp in milliseconds');
				}
			}

			if (has('status')) {
				out.status = values.status;

				if (!ECARD_STATUSES.includes(out.status)) {
					throw new Error(`status must be one of ${ECARD_STATUSES.join(', ')}`);
				}
			}

			if (has('notes')) {
				out.notes = values.notes === null || values.notes === '' ? null : String(values.notes).slice(0, 2000);
			}

			// The merged card must carry what its type needs
			const merged = { ...(existing || {}), ...out };

			if (merged.type === 'points' && !(merged.amount > 0)) {
				throw new Error('Points eCards need an amount');
			}

			if (merged.type === 'title' && !merged.title_id) {
				throw new Error('Title eCards need a title_id');
			}

			if (merged.type === 'item' && (merged.item_id === null || merged.item_id === undefined)) {
				throw new Error('Item eCards need an item_id');
			}

			return out;
		},

		updateECard(id, values) {
			const existing = service.getECard(id);

			if (!existing) {
				return null;
			}

			const clean = service.validateECard(values, { partial: true, existing });

			if (clean.code && clean.code !== existing.code && service.findECard(clean.code)) {
				throw new Error(`An eCard with code ${clean.code} already exists`);
			}

			const entries = Object.entries(clean).filter(([, value]) => value !== undefined);

			if (entries.length) {
				const assignments = entries.map(([key]) => `${key} = :${key}`).join(', ');

				db.run(`UPDATE ecs_ecards SET ${assignments}, updated_at = :updated_at WHERE id = :id`, {
					...Object.fromEntries(entries),
					updated_at: Date.now(),
					id
				});
			}

			return service.getECard(id);
		},

		deleteECard(id) {
			return db.run('DELETE FROM ecs_ecards WHERE id = ?', [id]).changes;
		},

		/** A code that is not in use yet: prefix + random characters. */
		uniqueCode({ prefix = '', length = 16, alphabet = 'digits' } = {}) {
			const characters = CODE_ALPHABETS[alphabet] || CODE_ALPHABETS.digits;
			const cleanPrefix = String(prefix || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

			for (let attempt = 0; attempt < 100; attempt++) {
				const code = cleanPrefix + randomCode(characters, Math.max(4, length - cleanPrefix.length));

				if (!service.findECard(code)) {
					return code;
				}
			}

			throw new Error('Could not generate a unique code; use a longer code length');
		},

		/**
		 * Generate count eCards with the same settings.
		 * options: { count, prefix, length, alphabet, ...createECard values except code }
		 */
		generateECards(options = {}) {
			const count = Number(options.count);

			if (!Number.isInteger(count) || count < 1 || count > 1000) {
				throw new Error('count must be between 1 and 1000');
			}

			const length = options.length === undefined || options.length === null || options.length === '' ? 16 : Number(options.length);

			if (!Number.isInteger(length) || length < 8 || length > 32) {
				throw new Error('length must be between 8 and 32');
			}

			if (options.prefix && !/^[A-Za-z0-9-]{0,12}$/.test(String(options.prefix))) {
				throw new Error('prefix may only contain up to 12 letters, digits and dashes');
			}

			const prefix = options.prefix ? String(options.prefix).toUpperCase().replace(/-/g, '') : '';

			if (prefix.length >= length - 3) {
				throw new Error('prefix is too long for the code length');
			}

			const alphabet = options.alphabet && CODE_ALPHABETS[options.alphabet] ? options.alphabet : 'digits';
			const values = { ...options };

			for (const key of ['count', 'prefix', 'length', 'alphabet', 'code']) {
				delete values[key];
			}

			// Validate once before creating anything
			service.validateECard(values, { partial: false });

			return db.transaction(() => {
				const created = [];

				for (let i = 0; i < count; i++) {
					created.push(service.createECard({ ...values, code: service.uniqueCode({ prefix, length, alphabet }) }));
				}

				return created;
			});
		},

		// ---- Taxes -------------------------------------------------------------------

		/** Tax rate in percent for a country. */
		taxRateFor(country) {
			const byCountry = settings.get('ecs.taxRatesByCountry');
			const code = String(country || '').toUpperCase();

			if (byCountry && typeof byCountry === 'object' && Object.prototype.hasOwnProperty.call(byCountry, code)) {
				const rate = Number(byCountry[code]);

				if (Number.isFinite(rate) && rate >= 0) {
					return rate;
				}
			}

			const rate = Number(settings.get('ecs.taxRate'));

			return Number.isFinite(rate) && rate >= 0 ? rate : 0;
		},

		/**
		 * Compute taxes for items. lines: [{ itemId, amount }] (amount = price in the smallest unit).
		 * Returns { taxLocationId, country, currency, rate, included, lines: [{ itemId, pre, tax, after }], totals }.
		 */
		computeTaxes(country, lines, currency) {
			const rate = service.taxRateFor(country);
			const included = Boolean(settings.get('ecs.taxIncluded'));
			const computed = lines.map(line => {
				const price = Math.max(0, Math.trunc(Number(line.amount) || 0));
				let tax;
				let pre;
				let after;

				if (included) {
					pre = Math.round(price / (1 + rate / 100));
					tax = price - pre;
					after = price;
				} else {
					tax = Math.round(price * rate / 100);
					pre = price;
					after = price + tax;
				}

				return { itemId: line.itemId, pre, tax, after };
			});

			const sum = key => computed.reduce((total, line) => total + line[key], 0);

			return {
				taxLocationId: settings.get('ecs.taxLocationId'),
				country: String(country || '').toUpperCase(),
				currency,
				rate,
				included,
				type: settings.get('ecs.taxType'),
				category: settings.get('ecs.taxCategory'),
				lines: computed,
				totals: { pre: sum('pre'), tax: sum('tax'), after: sum('after') }
			};
		},

		// ---- Purchases -----------------------------------------------------------------

		/**
		 * Price of a title/item from the CAS catalogue (CAS area service; optional).
		 * Returns { item, amount, currency } (amount 0 when unknown). Throws EcsError
		 * INVALID_PARAMETER when the item belongs to another title.
		 */
		priceFor(platform, { itemId, titleId, device } = {}) {
			const cas = app.services.cas;
			let item = null;

			if (cas && typeof cas.getItem === 'function' && itemId !== undefined && itemId !== null) {
				item = cas.getItem(platform, itemId) || null;
			}

			if (!item && titleId && cas && typeof cas.findItemsForTitle === 'function') {
				const items = cas.findItemsForTitle(platform, titleId) || [];
				item = items[0] || null;
			}

			if (item && titleId && item.title_id && normalizeTitleId(item.title_id) !== normalizeTitleId(titleId)) {
				throw new EcsError('INVALID_PARAMETER', 'ECS - ItemId does not belong to TitleId');
			}

			const currency = service.currencyFor(device);
			const amount = item ? service.parseAmount(item.price_amount, item.currency || currency) : 0;

			return { item, amount: amount && amount > 0 ? amount : 0, currency };
		},

		/**
		 * The library ticket a device may receive for a title: a personal ticket whose console ID is
		 * the device's, whose purchase record is unassigned or already the device's; else a common
		 * ticket of the title, which serves as the template for a new record of this device.
		 * purchase is the record to reuse (null: create one).
		 * Returns { ticket, purchase, owned } or { ticket: null, reason }.
		 */
		findPurchasableTicket(device, titleId) {
			const id = normalizeTitleId(titleId);

			if (!device || !id) {
				return { ticket: null, reason: 'no-ticket' };
			}

			const tickets = db.all(`SELECT * FROM tickets WHERE platform = ? AND title_id = ?
				AND (kind = 'common' OR (kind = 'personal' AND console_id = ?))
				ORDER BY kind = 'personal' DESC, COALESCE(title_version, 0) DESC, id DESC`, [device.platform, id, device.console_id || null]);
			const candidates = [];
			let reason = 'no-ticket';

			for (const ticket of tickets) {
				const purchase = app.services.purchases.findForTicket(ticket, device.id) || null;

				if (purchase && purchase.device_ref && purchase.device_ref !== device.id) {
					reason = 'other-device';
					continue;
				}

				if (purchase && purchase.status === 'revoked') {
					reason = 'revoked';
					continue;
				}

				// Preference: owned and active > owned but deleted > unassigned record > no record > common ticket as template
				const owned = Boolean(purchase && purchase.device_ref === device.id);
				const rank = owned ? (purchase.status === 'active' ? 0 : 1) : (ticket.kind === 'common' ? 4 : (purchase ? 2 : 3));
				// An existing record decides the file, so the ticket sent is the one its ID names
				const file = (purchase && app.services.purchases.ticketForRecord(purchase, device)) || ticket;
				candidates.push({ ticket: file, purchase, owned, rank });
			}

			candidates.sort((a, b) => a.rank - b.rank);

			// A revoked record means this console may not have the title: do not hand it out through another common ticket
			if (!candidates.length || (reason === 'revoked' && candidates[0].rank === 4)) {
				return { ticket: null, reason };
			}

			return candidates[0];
		},

		/**
		 * Give a device a title it buys (AccountPurchaseTitle) or downloads (DownloadExpressETicket).
		 * options: { titleId, itemId, limits: [{ Limits, LimitKind }], ecardCode, source, note }
		 * Returns { purchase, ticket, transactionId, date, price, currency, charged, alreadyOwned, balance, ecard }.
		 * Throws EcsError (NO_PERMISSION when no ticket exists for this console, INSUFFICIENT_BALANCE, ECARD_*...).
		 */
		grantTitle(deviceInput, options = {}) {
			const device = deviceRow(deviceInput);
			const titleId = normalizeTitleId(options.titleId);

			if (!device) {
				throw new EcsError('NOT_REGISTERED');
			}

			if (!titleId) {
				throw new EcsError('INVALID_PARAMETER', 'ECS - TitleId is missing or invalid');
			}

			const platform = device.platform;
			const itemId = options.itemId === undefined || options.itemId === null || options.itemId === '' ? null : Number(options.itemId);
			const packs = app.services.dlc.isPackTitle(platform, titleId);
			let found;

			if (packs) {
				// Pack purchase: try planPacks first.
				const plan = planPacks(device, titleId, itemId);
				if (!plan.ticket) {
					// No ticket for this pack combo → generate a common one (autoGen is checked inside getTicketForPurchase).
					found = getTicketForPurchase(device, titleId);
				} else {
					found = { ...plan, owned: plan.active };
				}
			} else {
				// Non‑pack title: just ask for the ticket.
				// findPurchasableTicket already handles personal vs common; if it returns null, getTicketForPurchase
				// will either generate or return null (if autoGen is off).
				found = getTicketForPurchase(device, titleId);
			}

			// At this point, a valid ticket should exist unless both: no existing and auto‑gen disabled.
			if (!found.ticket) {
				const reasons = {
					'other-device': 'ECS - The ticket for this title belongs to another console',
					'revoked': 'ECS - The ticket for this title has been revoked'
				};

				throw new EcsError('NO_PERMISSION', reasons[found.reason] || 'ECS - No ticket for this combination of DLC packs is available');
			}


			const { item, amount, currency } = service.priceFor(platform, { itemId, titleId, device });
			const limits = Array.isArray(options.limits) && options.limits.length ? options.limits : (item && Array.isArray(item.limits) ? item.limits : null);

			// Already bought and still active: hand the ticket out again without charging
			if (found.owned && found.purchase.status === 'active') {
				return {
					purchase: found.purchase,
					ticket: found.ticket,
					transactionId: found.purchase.transaction_id,
					date: found.purchase.purchased_at,
					price: 0,
					currency,
					charged: false,
					alreadyOwned: true,
					balance: device.balance,
					ecard: null
				};
			}

			// A card given as payment must be checked before anything changes
			let ecardCheck = null;

			if (options.ecardCode) {
				ecardCheck = service.checkECard(platform, options.ecardCode, device);

				if (!ecardCheck.found) {
					throw new EcsError('ECARD_INVALID');
				}

				if (!ecardCheck.usable) {
					throw new EcsError('ECARD_UNUSABLE', `ECS - ${ecardCheck.reason}`, { ECardAttributes: ecardCheck.attributes });
				}

				const card = ecardCheck.ecard;

				if (card.type === 'title' && card.title_id !== titleId) {
					throw new EcsError('ECARD_WRONG_TYPE', 'ECS - This eCard is for another title');
				}

				if (card.type === 'item' && card.item_id !== itemId && !(item && Number(item.item_id) === card.item_id)) {
					throw new EcsError('ECARD_WRONG_TYPE', 'ECS - This eCard is for another item');
				}
			}

			// Re-activating a title the device owned before (deleted tickets) is free
			const previouslyOwned = packs ? found.free : found.owned;
			const coveredByCard = Boolean(ecardCheck && ecardCheck.ecard.type !== 'points');
			const price = previouslyOwned || coveredByCard ? 0 : amount;
			const charge = price > 0 && Boolean(settings.get('ecs.chargeBalance'));
			const transactionId = app.services.purchases.newTransactionId();
			const now = Date.now();

			return db.transaction(() => {
				let ecard = null;

				if (ecardCheck) {
					ecard = service.consumeECard(ecardCheck.ecard, device, platform);

					if (ecard.type === 'points') {
						service.applyBalanceChange(device, ecard.amount, {
							type: 'ECARD',
							ecardRef: ecard.id,
							note: `eCard ${ecard.code} (purchase of ${titleId})`
						});
					}
				}

				let purchase;
				const limitsJson = limits ? JSON.stringify(limits) : null;
				const licenseKind = item && item.license_kind ? String(item.license_kind) : 'PERMANENT';

				if (found.purchase) {
					db.run(`UPDATE purchases SET device_ref = ?, ticket_ref = COALESCE(ticket_ref, ?), status = 'active',
						item_id = COALESCE(?, item_id), transaction_id = ?, price_amount = ?, currency = ?,
						license_kind = ?, limits = COALESCE(?, limits), purchased_at = ?, updated_at = ? WHERE id = ?`, [
						device.id, found.ticket.id, itemId, transactionId, String(charge ? price : 0), currency,
						licenseKind, limitsJson, now, now, found.purchase.id
					]);
					purchase = app.services.purchases.get(found.purchase.id);
				} else {
					purchase = app.services.purchases.create({
						platform,
						ticket_id: found.ticket.ticket_id,
						title_id: titleId,
						device_ref: device.id,
						ticket_ref: found.ticket.id,
						item_id: itemId,
						transaction_id: transactionId,
						price_amount: String(charge ? price : 0),
						currency,
						license_kind: licenseKind,
						limits: limitsJson,
						purchased_at: now,
						source: options.source || 'ecs',
						notes: options.note || null
					});
				}

				if (packs) {
					purchase = app.services.dlc.assign(purchase, found.ticket, found.indexes);
				}

				if (charge) {
					service.applyBalanceChange(device, -price, {
						type: 'PURCHGAME',
						transactionId,
						purchaseRef: purchase.id,
						itemId,
						titleId,
						note: options.note || null
					});
				}

				return {
					purchase,
					ticket: found.ticket,
					transactionId,
					date: now,
					price: charge ? price : 0,
					currency,
					charged: charge,
					alreadyOwned: false,
					balance: deviceRow(device).balance,
					ecard
				};
			});
		},

		/** Parsed limits of a purchase record ([{ Limits, LimitKind }]). */
		purchaseLimits(purchase) {
			const value = parseJson(purchase && purchase.limits, []);

			return Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') : [];
		},

		/** Mark a device's purchases of titles as deleted (AccountDeleteTitleETickets). Returns the count. */
		deleteTitlePurchases(device, titleIds) {
			let changed = 0;

			for (const titleId of titleIds) {
				const id = normalizeTitleId(titleId);

				if (!id) {
					continue;
				}

				changed += db.run(`UPDATE purchases SET status = 'deleted', updated_at = ?
					WHERE device_ref = ? AND platform = ? AND title_id = ? AND status = 'active'`, [Date.now(), device.id, device.platform, id]).changes;
			}

			return changed;
		},

		// ---- Overview (web UI) ---------------------------------------------------------

		counts() {
			const ecards = db.get(`SELECT COUNT(*) AS total,
				SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
				SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END) AS used,
				SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) AS disabled
				FROM ecs_ecards`);
			const transactions = db.get('SELECT COUNT(*) AS count FROM ecs_transactions').count;
			const devices = db.get(`SELECT COUNT(*) AS registered,
				SUM(CASE WHEN balance > 0 THEN 1 ELSE 0 END) AS with_balance
				FROM devices WHERE status != 'U'`);

			return {
				ecards: { total: ecards.total || 0, active: ecards.active || 0, used: ecards.used || 0, disabled: ecards.disabled || 0 },
				transactions,
				registeredDevices: devices.registered || 0,
				devicesWithBalance: devices.with_balance || 0
			};
		},

		countryAttribits(platform) {
			const value = Number(settings.get(`ecs.countryAttribits.${isPlatform(platform) ? platform : 'wup'}`));

			return Number.isFinite(value) ? value : 0;
		}
	};

	return service;
}

module.exports = {
	create,
	ERRORS,
	EcsError,
	normalizeCode,
	minorDigits
};
