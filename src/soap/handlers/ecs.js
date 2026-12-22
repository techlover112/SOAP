// ECS: ECommerceSOAP (urn:ecs.wsapi.broadon.com), all 19 methods, Wii U and 3DS.
//
// Sources (see the research notes): cleaninty = real 3DS client (NIM request
// builders and response parsers), Cemu = real Wii U client, shopdeck /
// Pretendo SOAP = replacement servers known to work on consoles, yifanlu gist
// = a real 3DS GetAccountStatus response.
//
// The endpoint writes the common header (Version, DeviceId, MessageId,
// TimeStamp, ErrorCode, [ErrorMessage], ServiceStandbyMode); handlers return
// the method elements in wire order. Every ECS response must carry
// ServiceStandbyMode (cleaninty soapenvelopebase.py:400), so standbyField is on.
//
// Where no client or server documents a method's format, the code says
// "Format inferred" with the reason. Admins can patch any response with a
// SOAP override.

const crypto = require('crypto');
const { parseTicket } = require('../../lib/binary');
const { normalizeTitleId } = require('../../lib/platforms');
const { textOf } = require('../request');
const { SoapError } = require('../errors');
const { EcsError } = require('../../services/ecs');

// Refusals worth showing under "Unknown ticket requests": the operator can fix them
const UNSERVED_REASONS = ['unknown', 'no-ticket-file', 'no-record', 'ambiguous'];

// ---- Request helpers -------------------------------------------------------------

/** Text of a nested request value: child(obj, 'Payment', 'ECardPayment', 'ECardNumber'). */
function child(value, ...path) {
	let current = value;

	for (const key of path) {
		if (Array.isArray(current)) {
			current = current[0];
		}

		if (!current || typeof current !== 'object') {
			return undefined;
		}

		current = current[key];
	}

	if (Array.isArray(current)) {
		current = current[0];
	}

	const text = textOf(current);

	return text === undefined || text === '' ? undefined : text;
}

/**
 * eCard code from a request. CheckECard sends ECardId (cleaninty ecs.py:409).
 * Format inferred for AccountReplenishment / AccountPurchaseTitle (no client documents them):
 * accept ECardId / ECardNumber at the top level or inside Payment/ECardPayment (the Wii EC
 * library's ECECardPayment shape), so any of these layouts works.
 */
function ecardCodeFromRequest(ctx) {
	const direct = ctx.get('ECardId') || ctx.get('ECardNumber') || ctx.get('ECardCode');

	if (direct) {
		return direct;
	}

	for (const payment of ctx.getObjects('Payment')) {
		const code = child(payment, 'ECardPayment', 'ECardNumber') || child(payment, 'ECardPayment', 'ECardId')
			|| child(payment, 'ECardNumber') || child(payment, 'ECardId');

		if (code) {
			return code;
		}
	}

	for (const payment of ctx.getObjects('ECardPayment')) {
		const code = child(payment, 'ECardNumber') || child(payment, 'ECardId');

		if (code) {
			return code;
		}
	}

	return undefined;
}

/**
 * Limits from a request: repeated <Limits><Limits>u32</Limits><LimitKind>PR</LimitKind></Limits>
 * (cleaninty DownloadExpressETicket builder, ecs.py:525-540). LimitKind is at most 4 characters.
 */
function limitsFromRequest(ctx) {
	return ctx.getObjects('Limits')
		.map(entry => ({ Limits: child(entry, 'Limits'), LimitKind: child(entry, 'LimitKind') }))
		.filter(entry => entry.Limits !== undefined && /^\d{1,10}$/.test(entry.Limits) && entry.LimitKind && entry.LimitKind.length <= 4)
		.map(entry => ({ Limits: Number(entry.Limits), LimitKind: entry.LimitKind }));
}

/**
 * Items a tax/price request is about. shopdeck reads ecs:Items as a scalar item ID (GetTaxes);
 * Format inferred: also accept <Items><ItemId/><Price><Amount/></Price></Items> and repeated ItemId.
 * Returns [{ itemId, amountText }].
 */
function itemsFromRequest(ctx) {
	const items = [];

	for (const entry of ctx.getObjects('Items')) {
		const itemId = child(entry, 'ItemId') || textOf(entry);

		if (itemId && /^\d{1,10}$/.test(itemId)) {
			items.push({ itemId: Number(itemId), amountText: child(entry, 'Price', 'Amount') || child(entry, 'Amount') });
		}
	}

	for (const itemId of ctx.getAll('ItemId')) {
		if (/^\d{1,10}$/.test(itemId)) {
			items.push({ itemId: Number(itemId), amountText: child(ctx.getObjects('Price')[0], 'Amount') });
		}
	}

	return items;
}

// ---- Shared response pieces ----------------------------------------------------

/** Authenticate an account call; throws 901 / 902 / 903 like the official servers. */
function requireAccount(ctx) {
	const { device, status } = ctx.services.devices.authenticate(ctx);

	switch (status) {
		case 'ok':
			return device;
		case 'unregistered':
			throw new EcsError('NOT_REGISTERED');
		case 'bad-account':
			throw new EcsError('BAD_ACCOUNT');
		default:
			throw new EcsError('BAD_TOKEN');
	}
}

function countryOf(ctx, device) {
	return (device && device.country) || ctx.get('Country') || '';
}

function regionOf(ctx, device, country) {
	if (device && device.region) {
		return device.region;
	}

	return ctx.get('Region') || ctx.services.countries.regionFor(country, 'USA');
}

/** LOYALTY_LOGIN_NAME first (the only attribute NIM keeps, cleaninty ecs.py:117-136), then the device's own. */
function accountAttributes(ctx, device) {
	const stored = ctx.services.devices.accountAttributes(device).filter(entry => entry && typeof entry.Name === 'string' && entry.Name);
	const loyalty = stored.find(entry => entry.Name === 'LOYALTY_LOGIN_NAME');
	const value = entry => (entry.Value === null || entry.Value === undefined ? '' : String(entry.Value));

	return [
		{ Name: 'LOYALTY_LOGIN_NAME', Value: loyalty ? value(loyalty) : '' },
		...stored.filter(entry => entry.Name !== 'LOYALTY_LOGIN_NAME').map(entry => ({ Name: entry.Name, Value: value(entry) }))
	];
}

/** TaxRate text: shopdeck sends "0.0". */
function rateText(rate) {
	return Number.isInteger(rate) ? rate.toFixed(1) : String(rate);
}

/** LocationTaxes block, element for element as shopdeck's templates/ecs/getTaxes.xml. */
function locationTaxes(ecs, taxes) {
	const money = value => ecs.formatTaxAmount(value, taxes.currency);

	return {
		TaxLocationId: taxes.taxLocationId,
		Description: taxes.country,
		ItemTaxes: taxes.lines.map(line => ({
			ItemId: line.itemId,
			TaxCategory: taxes.category,
			TotalTax: money(line.tax),
			PreTaxAmount: money(line.pre),
			AfterTaxAmount: money(line.after),
			Taxes: { TaxType: taxes.type, TaxAmount: money(line.tax), TaxRate: rateText(taxes.rate) },
			Discounts: '0'
		})),
		TaxGrandTotal: money(taxes.totals.tax),
		PreTaxGrandTotal: money(taxes.totals.pre),
		AfterTaxGrandTotal: money(taxes.totals.after),
		DiscountsTotal: money(0),
		Currency: taxes.currency,
		TaxExcluded: !taxes.included
	};
}

/** Tax lines for the items of a request, priced from the CAS catalogue (or the request when CAS does not know the item). */
function taxLines(ctx, device, currency) {
	const ecs = ctx.services.ecs;
	const lines = itemsFromRequest(ctx).map(entry => {
		const { amount } = ecs.priceFor(ctx.platform, { itemId: entry.itemId, device });
		const requested = entry.amountText !== undefined ? ecs.parseWireAmount(entry.amountText, currency) : null;

		return { itemId: entry.itemId, amount: amount || requested || 0 };
	});

	const titleId = normalizeTitleId(ctx.get('TitleId'));

	if (!lines.length && titleId) {
		const { item, amount } = ecs.priceFor(ctx.platform, { titleId, device });

		if (item) {
			lines.push({ itemId: Number(item.item_id), amount });
		}
	}

	return lines;
}

/** Estimated install size of a title from the title database (s32, 0 when unknown). */
function estimatedSize(ctx, platform, titleId) {
	try {
		const row = ctx.db.get('SELECT size FROM titles WHERE platform = ? AND title_id = ?', [platform, titleId]);

		return row && row.size > 0 ? Math.min(Number(row.size), 0x7FFFFFFF) : 0;
	} catch {
		return 0;
	}
}

function md5Hex(text) {
	return crypto.createHash('md5').update(String(text)).digest('hex').toUpperCase();
}

/** One <Transactions> entry of AccountListPurchaseHistory, in cleaninty's parse order (ecs.py:142-197). */
function historyTransaction(ctx, device, row) {
	const ecs = ctx.services.ecs;

	if (row.kind === 'purchase') {
		const purchase = row.purchase;
		const currency = purchase.currency || ecs.currencyFor(device);
		const priceText = purchase.price_amount === null || purchase.price_amount === undefined ? '0' : String(purchase.price_amount);
		// Always re-format through the currency rules (so JPY never shows decimals)
		const paidMinor = ecs.parseAmount(priceText, currency);
		const paid = paidMinor === null ? priceText : ecs.formatAmount(paidMinor, currency);
		const limits = ecs.purchaseLimits(purchase)
			.filter(entry => entry.Limits !== undefined && entry.LimitKind)
			.map(entry => ({ Limits: entry.Limits, LimitKind: entry.LimitKind }));
		const cas = ctx.services.cas;
		let item = null;

		if (purchase.item_id !== null && purchase.item_id !== undefined && cas && typeof cas.getItem === 'function') {
			item = cas.getItem(purchase.platform, purchase.item_id) || null;
		}

		return {
			TransactionId: purchase.transaction_id || String(purchase.id),
			Date: purchase.purchased_at,
			Type: 'PURCHGAME',
			TotalPaid: paid,
			Currency: currency,
			// Format inferred: NIM only parses Limits inside ItemPricing; the other children follow the CAS Prices shape
			ItemPricing: purchase.item_id !== null && purchase.item_id !== undefined ? {
				ItemId: purchase.item_id,
				Price: { Amount: paid, Currency: currency },
				Limits: limits,
				LicenseKind: purchase.license_kind || 'PERMANENT'
			} : null,
			TitleId: purchase.title_id,
			ItemCode: item && item.item_code ? String(item.item_code).slice(0, 20) : null,
			// Exactly 32 hex characters (cleaninty ecs.py:166-176); derived so it is stable per purchase
			ReferenceId: md5Hex(`purchase:${purchase.transaction_id || purchase.id}`),
			Limits: limits
		};
	}

	const transaction = row.transaction;
	const currency = transaction.currency || ecs.currencyFor(device);

	return {
		TransactionId: transaction.transaction_id,
		Date: transaction.created_at,
		Type: transaction.type,
		TotalPaid: ecs.formatAmount(Math.abs(transaction.amount), currency),
		Currency: currency,
		TitleId: transaction.title_id || null,
		ReferenceId: transaction.reference || md5Hex(`transaction:${transaction.transaction_id}`)
	};
}

/** Shared part of AccountPurchaseTitle and DownloadExpressETicket. */
function grantFromRequest(ctx, device, source) {
	const ecs = ctx.services.ecs;
	const itemId = ctx.getInt('ItemId');
	let titleId = ctx.get('TitleId');

	// Format inferred: a request carrying only ItemId is resolved through the CAS catalogue
	if (!titleId && itemId !== undefined && ctx.services.cas && typeof ctx.services.cas.getItem === 'function') {
		const item = ctx.services.cas.getItem(ctx.platform, itemId);
		titleId = item ? item.title_id : undefined;
	}

	if (ctx.has('DeviceCert') && ctx.get('DeviceCert')) {
		ctx.services.devices.saveDeviceCert(device, ctx.get('DeviceCert'));
	}

	const result = ecs.grantTitle(device, {
		titleId,
		itemId,
		limits: limitsFromRequest(ctx),
		ecardCode: ecardCodeFromRequest(ctx),
		source,
		note: ctx.get('PurchaseNotes') ? String(ctx.get('PurchaseNotes')).slice(0, 500) : null
	});

	ctx.logger.info(`[ECS] ${ctx.action}: device ${device.device_id} ${result.alreadyOwned ? 're-downloads' : 'gets'} ${result.purchase.title_id} (ticket ${result.purchase.ticket_id}${result.charged ? `, charged ${result.price} ${result.currency}` : ''})`);

	return result;
}

/** TIV list of a device, after adding the records its Pushmore lists call for. Never fails because of Pushmore. */
function tivList(ctx, device) {
	try {
		ctx.services.pushmore.createAdvertisedRecords(device, { ip: ctx.ip });
	} catch (error) {
		ctx.logger.error(`[PUSHMORE] Creating purchase records failed: ${error.stack || error.message}`);
	}

	return ctx.services.purchases.tivsForDevice(device);
}

// ---- Actions -------------------------------------------------------------------

const actions = {
	/**
	 * Element order as the real dump / shopdeck / Pretendo Wii U template:
	 * AccountId, AccountStatus, Balance, EulaVersion, [LatestEulaVersion], Country, Region,
	 * AccountAttributes, TIV*, ServiceURLs*8, IVSSyncFlag, CountryAttribits.
	 * LatestEulaVersion is parsed by NIM right after EulaVersion (cleaninty ecs.py:614-617)
	 * but no known server sends it, so it is off by default (ecs.latestEulaVersion = -1).
	 */
	async GetAccountStatus(ctx) {
		const ecs = ctx.services.ecs;
		const serviceUrls = ctx.services.domains.serviceUrls(ctx.platform, ctx.request && ctx.request.hostname);
		const level = String(ctx.get('ServiceLevel') || 'SHOP').toUpperCase();

		if (level === 'SYSTEM') {
			// System updates (NIM). The real 3DS system-level response (yifanlu gist) has only
			// AccountStatus + ServiceURLs; Pretendo's 2018 Wii U code adds IVSSyncFlag and
			// CountryAttribits. No account check: updates must work on consoles that never
			// opened the eShop. Format inferred for the unregistered case (status U, ErrorCode 0).
			const device = ctx.services.devices.fromRequest(ctx);
			const body = { AccountStatus: device ? device.status : 'U', ServiceURLs: serviceUrls };

			if (ctx.platform === 'wup') {
				body.IVSSyncFlag = Boolean(device && device.ivs_sync_flag);
				body.CountryAttribits = ecs.countryAttribits(ctx.platform);
			}

			return body;
		}

		const { device, status } = ctx.services.devices.authenticate(ctx);

		if (status === 'unregistered') {
			// 901 must come with AccountStatus U (cleaninty ecs.py:642-644). The URLs let the console find IAS to register.
			const [code, message] = ecs.ERRORS.NOT_REGISTERED;
			ctx.fail(code, message, { AccountStatus: 'U', ServiceURLs: serviceUrls });
		}

		if (status !== 'ok') {
			// 902/903 make the client fetch its token again with IAS GetRegistrationInfo (cleaninty helpers.py:31,70).
			// Body as shopdeck's getAccountStatusError.xml, without the AccountId.
			const [code, message] = ecs.ERRORS[status === 'bad-account' ? 'BAD_ACCOUNT' : 'BAD_TOKEN'];
			const country = countryOf(ctx, device);
			ctx.fail(code, message, {
				AccountStatus: device.status,
				Country: country,
				Region: regionOf(ctx, device, country),
				ServiceURLs: serviceUrls,
				IVSSyncFlag: false
			});
		}

		const country = countryOf(ctx, device);
		const latestEula = Number(ctx.settings.get('ecs.latestEulaVersion'));

		return {
			AccountId: device.account_id,
			AccountStatus: device.status,
			Balance: ecs.balanceElement(device),
			EulaVersion: device.eula_version === null || device.eula_version === undefined ? 0 : device.eula_version,
			LatestEulaVersion: Number.isInteger(latestEula) && latestEula >= 0 ? latestEula : null,
			Country: country,
			Region: regionOf(ctx, device, country),
			AccountAttributes: accountAttributes(ctx, device),
			TIV: tivList(ctx, device),
			ServiceURLs: serviceUrls,
			IVSSyncFlag: Boolean(device.ivs_sync_flag),
			CountryAttribits: ecs.countryAttribits(ctx.platform)
		};
	},

	/** Repeated TIV "<ticketId>.<version>" (Cemu napi_ec.cpp L395-452, cleaninty ecs.py:37-46). */
	async AccountListETicketIds(ctx) {
		const device = requireAccount(ctx);

		return { TIV: tivList(ctx, device) };
	},

	/** TicketIds (plural, repeated) -> ETicketInfos (cleaninty ecs.py:48-62, 301-312). */
	async AccountGetETicketDetails(ctx) {
		const device = requireAccount(ctx);
		const purchases = ctx.services.purchases;
		const ids = ctx.getAll('TicketIds').concat(ctx.getAll('TicketId'));
		const infos = [];

		for (const raw of ids) {
			const ticketId = purchases.normalizeTicketId(raw);
			const resolved = purchases.resolveTicket(device, raw);

			if (!resolved.ticket && !(resolved.purchase && resolved.reason === 'no-ticket-file')) {
				if (UNSERVED_REASONS.includes(resolved.reason)) {
					purchases.recordUnknown(ctx.platform, ticketId || raw, ctx.deviceId, ctx.action);
				}

				continue;
			}

			let parsed = null;

			try {
				parsed = resolved.ticket ? parseTicket(resolved.ticket.data) : null;
			} catch {
				parsed = null;
			}

			const titleId = (resolved.purchase && resolved.purchase.title_id) || resolved.ticket.title_id;
			const formatVersion = parsed ? parsed.formatVersion : (resolved.ticket ? resolved.ticket.format_version : null);

			infos.push({
				TicketId: ticketId,
				TitleId: titleId,
				// Same version as the TIV list
				Version: resolved.purchase ? resolved.purchase.tiv_version || 0 : 0,
				FormatVersion: formatVersion === null || formatVersion === undefined ? null : formatVersion,
				// Format inferred: ticket migration counters are not tracked; 0 = never migrated
				MigrateCount: 0,
				MigrateLimit: 0,
				EstimatedSize: estimatedSize(ctx, device.platform, titleId)
			});
		}

		return { ETicketInfos: infos };
	},

	/**
	 * TicketId (repeated; Cemu sends one, Pretendo notes there can be several) + DeviceCert ->
	 * ETickets (base64 of the stored ticket, unchanged) + Certs (Cemu napi_ec.cpp L454-516,
	 * cleaninty ecs.py:333-350). Each ID is resolved on its own: NIM skips AccountGetETicketDetails
	 * when it imports a single ticket, so nothing may depend on that call. Unknown IDs are recorded for the web UI; when nothing can be
	 * served the answer is 701 ECS_NO_PERMISSION (Cemu napi.h).
	 */
	async AccountGetETickets(ctx) {
		const device = requireAccount(ctx);
		const purchases = ctx.services.purchases;
		const ids = ctx.getAll('TicketId');

		if (ctx.get('DeviceCert')) {
			ctx.services.devices.saveDeviceCert(device, ctx.get('DeviceCert'));
		}

		if (!ids.length) {
			throw new EcsError('INVALID_PARAMETER', 'ECS - TicketId is missing');
		}

		const tickets = [];
		const served = [];

		for (const raw of ids) {
			const ticketId = purchases.normalizeTicketId(raw);
			const resolved = purchases.resolveTicket(device, raw);

			if (resolved.ticket) {
				tickets.push(resolved.ticket.data);
				served.push(`${raw} -> ${resolved.ticket.title_id} (${resolved.ticket.kind}, ${resolved.ticket.data.length} bytes)`);
				continue;
			}

			if (UNSERVED_REASONS.includes(resolved.reason)) {
				purchases.recordUnknown(ctx.platform, ticketId || raw, ctx.deviceId, ctx.action);
			}

			ctx.logger.warn(`[ECS] ${ctx.action}: device ${ctx.deviceId} asked for ticket ${raw} (${resolved.reason})`);
		}

		if (!tickets.length) {
			throw new EcsError('NO_PERMISSION', 'ECS - None of the requested tickets are available');
		}

		const certs = ctx.services.tickets.getCerts(device.platform);

		// IDs and sizes only: the ticket bytes stay out of the log
		ctx.logger.info(`[ECS] ${ctx.action}: device ${ctx.deviceId} gets ${tickets.length} of ${ids.length} ticket(s) with ${certs.length} certificate(s): ${served.slice(0, 20).join(', ')}${served.length > 20 ? ', ...' : ''}`);

		// NIM matches the number of tickets and expects at least two certificates (the ticket signer and its CA)
		if (tickets.length < ids.length || certs.length < 2) {
			ctx.logger.warn(`[ECS] ${ctx.action}: incomplete answer for device ${ctx.deviceId}; the console may discard all of it`);
		}

		return {
			ETickets: tickets,
			Certs: certs
		};
	},

	/** Balance { Amount, Currency } (cleaninty ecs.py:386; shopdeck accountCheckBalance.xml). */
	async AccountCheckBalance(ctx) {
		const device = requireAccount(ctx);

		return { Balance: ctx.services.ecs.balanceElement(device) };
	},

	/** Balance repeated, one per currency account (cleaninty ecs.py:453). Accounts here have one currency. */
	async CurrencyAccountsCheckBalance(ctx) {
		const device = requireAccount(ctx);

		return { Balance: [ctx.services.ecs.balanceElement(device)] };
	},

	/**
	 * ECardId + ECardAttributes (requested names) -> ECardAttributes { Name, Value } (cleaninty ecs.py:409-422).
	 * Format inferred: the attribute names and the error codes for unusable cards are this server's
	 * (NIM still parses the attributes on errors other than 14/15/903).
	 */
	async CheckECard(ctx) {
		const device = requireAccount(ctx);
		const code = ctx.get('ECardId');

		if (!code) {
			throw new EcsError('INVALID_PARAMETER', 'ECS - ECardId is missing');
		}

		const result = ctx.services.ecs.checkECard(ctx.platform, code, device, ctx.getAll('ECardAttributes'));

		if (!result.found) {
			throw new EcsError('ECARD_INVALID');
		}

		if (!result.usable) {
			throw new EcsError('ECARD_UNUSABLE', `ECS - ${result.reason}`, { ECardAttributes: result.attributes });
		}

		return { ECardAttributes: result.attributes };
	},

	/**
	 * Add funds. Format inferred (cleaninty lists it as TODO; no server implements it):
	 * request = an eCard (ECardId, or Payment/ECardPayment/ECardNumber) or an Amount
	 * (or Price/Amount); response = Balance then Transactions { TransactionId, Date, Type,
	 * TotalPaid, Currency }. Without an eCard it is a free top-up, allowed only when
	 * ecs.allowFreeReplenishment is on and the amount is one of ecs.replenishAmounts.
	 */
	async AccountReplenishment(ctx) {
		const device = requireAccount(ctx);
		const ecs = ctx.services.ecs;
		const code = ecardCodeFromRequest(ctx);
		let result;

		if (code) {
			result = ecs.redeemPointsECard(code, device, ctx.platform);
			ctx.logger.info(`[ECS] Device ${device.device_id} redeemed eCard ${result.ecard.code} (+${result.ecard.amount})`);
		} else {
			if (!ctx.settings.get('ecs.allowFreeReplenishment')) {
				throw new EcsError('REPLENISH_UNAVAILABLE');
			}

			const currency = ecs.currencyFor(device);
			const amountText = ctx.get('Amount') || child(ctx.getObjects('Price')[0], 'Amount') || child(ctx.getObjects('Payment')[0], 'Amount');
			const amount = ecs.parseWireAmount(amountText, currency);
			const allowed = ctx.settings.get('ecs.replenishAmounts');

			if (!Number.isInteger(amount) || amount <= 0) {
				throw new EcsError('INVALID_PARAMETER', 'ECS - Amount is missing or invalid');
			}

			if (Array.isArray(allowed) && allowed.length && !allowed.map(Number).includes(amount)) {
				throw new EcsError('INVALID_PARAMETER', 'ECS - This amount cannot be added');
			}

			result = ecs.applyBalanceChange(device, amount, { type: 'REPLENISH', enforceMax: true, note: 'AccountReplenishment (free top-up)' });
			ctx.logger.info(`[ECS] Device ${device.device_id} topped up ${amount}`);
		}

		const updated = ctx.services.devices.findById(device.id);
		const transaction = result.transaction;

		return {
			Balance: ecs.balanceElement(updated),
			Transactions: {
				TransactionId: transaction.transaction_id,
				Date: transaction.created_at,
				Type: transaction.type,
				TotalPaid: ecs.formatAmount(transaction.amount, transaction.currency),
				Currency: transaction.currency
			}
		};
	},

	/**
	 * Request (cleaninty ecs.py:263-267): beginDate, endDate (lower-case first letter, ms),
	 * ListResultOffset, ListResultLimit. Response: ListResultTotalSize + Transactions
	 * (cleaninty ecs.py:142-197,277-279). Element order of the two inferred (CAS lists put the size first).
	 */
	async AccountListPurchaseHistory(ctx) {
		const device = requireAccount(ctx);
		const begin = ctx.getInt('beginDate', ctx.getInt('BeginDate'));
		const end = ctx.getInt('endDate', ctx.getInt('EndDate'));
		const offset = Math.max(0, ctx.getInt('ListResultOffset', 0));
		const requested = ctx.getInt('ListResultLimit', 0);
		const limit = requested > 0 ? Math.min(requested, 1000) : 100;
		const { total, rows } = ctx.services.ecs.history(device, { begin, end, offset, limit });

		return {
			ListResultTotalSize: total,
			Transactions: rows.map(row => historyTransaction(ctx, device, row))
		};
	},

	/**
	 * Buy a title. Format inferred (cleaninty TODO; no server implements it): request like
	 * DownloadExpressETicket (ItemId, TitleId, Limits*, DeviceCert) plus an optional Payment
	 * (eCard). Response = Balance (the Wii's PurchaseTitle sends it first), Transactions,
	 * ETickets, Certs, TitleIdTicketId as DownloadExpressETicket. Only succeeds when the ticket
	 * library holds a personal ticket of this title for this console, or a common ticket of the
	 * title: each buyer then gets their own purchase record of it.
	 */
	async AccountPurchaseTitle(ctx) {
		const device = requireAccount(ctx);
		const ecs = ctx.services.ecs;
		const result = grantFromRequest(ctx, device, 'ecs-purchase');
		const updated = ctx.services.devices.findById(device.id);

		return {
			Balance: ecs.balanceElement(updated),
			Transactions: {
				TransactionId: result.transactionId,
				Date: result.date,
				Type: 'PURCHGAME',
				TotalPaid: ecs.formatAmount(result.price, result.currency),
				Currency: result.currency
			},
			ETickets: [result.ticket.data],
			Certs: ctx.services.tickets.getCerts(device.platform),
			TitleIdTicketId: { TitleId: result.purchase.title_id, TicketId: result.purchase.ticket_id }
		};
	},

	/**
	 * Request (cleaninty ecs.py:525-540): ItemId, TitleId (%016X), Limits*, DeviceCert, [Age],
	 * [PurchaseNotes]. Response (ecs.py:552-561): Transactions { TransactionId, Date, Type },
	 * ETickets (required), Certs, TitleIdTicketId { TitleId, TicketId }.
	 */
	async DownloadExpressETicket(ctx) {
		const device = requireAccount(ctx);
		const result = grantFromRequest(ctx, device, 'ecs-express');

		return {
			Transactions: { TransactionId: result.transactionId, Date: result.date, Type: 'PURCHGAME' },
			ETickets: [result.ticket.data],
			Certs: ctx.services.tickets.getCerts(device.platform),
			TitleIdTicketId: { TitleId: result.purchase.title_id, TicketId: result.purchase.ticket_id }
		};
	},

	/** Titles = %016X title ID(s) (cleaninty ecs.py:472-473). Response: common only. */
	async AccountDeleteTitleETickets(ctx) {
		const device = requireAccount(ctx);
		const titleIds = ctx.getAll('Titles').concat(ctx.getAll('TitleId')).map(normalizeTitleId).filter(Boolean);

		if (!titleIds.length) {
			throw new EcsError('INVALID_PARAMETER', 'ECS - Titles is missing or invalid');
		}

		if (ctx.settings.get('ecs.honourTicketDeletion')) {
			const changed = ctx.services.ecs.deleteTitlePurchases(device, titleIds);
			ctx.logger.info(`[ECS] Device ${device.device_id} deleted the tickets of ${titleIds.join(', ')} (${changed} purchase record(s) marked deleted)`);
		} else {
			ctx.logger.info(`[ECS] Device ${device.device_id} asked to delete the tickets of ${titleIds.join(', ')} (ignored: ecs.honourTicketDeletion is off)`);
		}

		return {};
	},

	/** No credit cards are stored, so there is nothing to delete. Response: common only (shopdeck deleteSavedCard.xml). */
	async DeleteSavedCard(ctx) {
		requireAccount(ctx);

		return {};
	},

	/** Only the common header; ServiceStandbyMode carries the answer (cleaninty ecs.py:719-734, shopdeck). */
	async GetStandbyMode() {
		return {};
	},

	/** No saved card: the optional SavedCreditCardInfo is left out (cleaninty ecs.py:78-87,753). */
	async GetWalletInfo(ctx) {
		requireAccount(ctx);

		return {};
	},

	/**
	 * CountryAttribits + CountryAttributes { Name, Value }* (cleaninty sends this method to CAS,
	 * cas.py:132-137; kinnay lists it under ECS too, so both answer it the same way).
	 */
	async GetCountryAttributes(ctx) {
		const device = ctx.services.devices.fromRequest(ctx);
		const country = ctx.services.countries.get(ctx.get('Country') || (device && device.country));
		const attributes = country && Array.isArray(country.attributes) ? country.attributes : [];
		const attribits = country && country.attribits !== undefined && Number.isFinite(Number(country.attribits))
			? Number(country.attribits)
			: ctx.services.ecs.countryAttribits(ctx.platform);

		return {
			CountryAttribits: attribits,
			CountryAttributes: attributes
				.filter(entry => entry && typeof entry.Name === 'string')
				.map(entry => ({ Name: entry.Name, Value: entry.Value === null || entry.Value === undefined ? '' : String(entry.Value) }))
		};
	},

	/** LocationTaxes exactly as shopdeck's GetTaxes template; Items = item ID(s). Tax rate from settings. */
	async GetTaxes(ctx) {
		const ecs = ctx.services.ecs;
		const device = ctx.services.devices.fromRequest(ctx);
		const currency = ecs.currencyFor(device || { country: ctx.get('Country'), region: ctx.get('Region') });
		const country = countryOf(ctx, device);

		return { LocationTaxes: locationTaxes(ecs, ecs.computeTaxes(country, taxLines(ctx, device, currency), currency)) };
	},

	/**
	 * Format inferred (cleaninty TODO; no server implements it): the tax location(s) for the
	 * console's country, with the TaxLocationId / Description pair GetTaxes uses.
	 */
	async GetTaxLocation(ctx) {
		const device = ctx.services.devices.fromRequest(ctx);

		return {
			TaxLocations: [{ TaxLocationId: ctx.settings.get('ecs.taxLocationId'), Description: countryOf(ctx, device) }]
		};
	},

	/**
	 * Format inferred (cleaninty TODO; no server implements it): what buying the requested
	 * item(s) would cost: the account Balance and the same LocationTaxes block as GetTaxes.
	 */
	async GetPurchaseInfo(ctx) {
		const device = requireAccount(ctx);
		const ecs = ctx.services.ecs;
		const currency = ecs.currencyFor(device);
		const country = countryOf(ctx, device);

		return {
			Balance: ecs.balanceElement(device),
			LocationTaxes: locationTaxes(ecs, ecs.computeTaxes(country, taxLines(ctx, device, currency), currency))
		};
	}
};

/** Turn EcsErrors from the service into SOAP errors (HTTP 200 + ErrorCode). */
function wrap(handler) {
	return async function ecsAction(ctx) {
		try {
			return await handler(ctx);
		} catch (error) {
			if (error instanceof EcsError) {
				throw new SoapError(error.code, error.message, error.fields);
			}

			throw error;
		}
	};
}

module.exports = {
	service: 'ecs',
	standbyField: true,
	actions: Object.fromEntries(Object.entries(actions).map(([name, handler]) => [name, wrap(handler)]))
};
