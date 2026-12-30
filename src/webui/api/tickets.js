// Admin API: the ticket library (see src/services/tickets.js).
//
// The library holds ticket files exactly as the operator supplied them
// (personal tickets dumped from their own consoles, and common tickets / cetk
// published on Nintendo's CDN). The server never creates or modifies tickets;
// these endpoints only add, describe, download and remove files.
//
//   GET    /tickets                  list (platform, kind, title_id, console_id, purchase=with|without, q, limit, offset)
//   GET    /tickets/stats            counters for the page header
//   POST   /tickets                  ?platform=&notes=  raw ticket / cetk file (application/octet-stream, max 1 MiB)
//   POST   /tickets/scan             import every title.tik / cetk in the titles folder
//   GET    /tickets/certs            certificate chains of both platforms
//   GET    /tickets/certs/:platform  describe the chain sent with tickets
//   PUT    /tickets/certs/:platform  replace it from an uploaded cetk or certificate file
//   DELETE /tickets/certs/:platform  back to the built-in default chain
//   GET    /tickets/:id              row + parsed fields + linked purchase records
//   GET    /tickets/:id/download     the stored ticket ("<TITLEID>.<ticketId>.tik")
//   PUT    /tickets/:id              { notes }
//   DELETE /tickets/:id              remove the file (purchase records stay; their ticket_ref becomes NULL)

const { HttpError, badRequest, notFound, optionalString, intParam, pagination, updateRow } = require('../http');
const { isZip, ZipError } = require('../../lib/zip');
const { signatureStatus } = require('../../lib/ticket-signature');
const { parseTicket, parseCertificates, BinaryFormatError } = require('../../lib/binary');
const { normalizeTitleId, platformForTitleId, isPlatform, getPlatform, PLATFORM_IDS } = require('../../lib/platforms');
const { ticketIdHex, ticketIdSearchValues, deviceSummary } = require('./purchases');

// Tickets are about 0x350 bytes, cetk files a few KiB
const MAX_TICKET_SIZE = 1024 * 1024;
// Combined ticket files (a console's ticket store) and ZIP archives of ticket files
const MAX_TICKET_FILE_SIZE = 64 * 1024 * 1024;

// Linked purchase record: a personal ticket has one, a common ticket any number (purchase_count).
// The join picks one of them (linked and active first), so it adds at most one row.
const SELECT_COLUMNS = `t.data AS signature_input, t.id, t.platform, t.ticket_id, t.title_id, t.title_version, t.console_id, t.account_id, t.kind,
	t.format_version, t.size, t.sha256, t.source, t.notes, t.created_at,
	ti.name AS title_name,
	p.id AS purchase_id, p.status AS purchase_status, p.device_ref AS purchase_device_ref, p.ticket_ref AS purchase_ticket_ref,
	d.device_id AS purchase_device_id, d.account_id AS purchase_account_id, d.console_id AS purchase_device_console_id,
	(p.id IS NOT NULL AND (p.ticket_ref = t.id OR (p.ticket_ref IS NULL
		AND t.id = (SELECT MIN(x.id) FROM tickets x WHERE x.ticket_id = t.ticket_id AND x.title_id = t.title_id)))) AS purchase_serves,
	(SELECT COUNT(*) FROM purchases x WHERE (x.ticket_ref = t.id OR (t.kind = 'personal' AND x.ticket_id = t.ticket_id AND x.title_id = t.title_id))) AS purchase_count`;

const FROM = `FROM tickets t
	LEFT JOIN titles ti ON ti.platform = t.platform AND ti.title_id = t.title_id
	LEFT JOIN purchases p ON p.id = (SELECT x.id FROM purchases x WHERE (x.ticket_ref = t.id OR (t.kind = 'personal' AND x.ticket_id = t.ticket_id AND x.title_id = t.title_id))
		ORDER BY (x.ticket_ref IS t.id) DESC, (x.status = 'active') DESC, x.id LIMIT 1)
	LEFT JOIN devices d ON d.id = p.device_ref`;

const SORTS = {
	created: ['t.created_at'],
	title: ['COALESCE(ti.name, t.title_id) COLLATE NOCASE', 't.title_id'],
	ticket: ['LENGTH(t.ticket_id)', 't.ticket_id'],
	console: ['t.console_id']
};

function escapeLike(text) {
	return text.replace(/[\\%_]/g, character => `\\${character}`);
}

function platformName(id) {
	const platform = getPlatform(id);

	return platform ? platform.name : id;
}

/** Validated platform from a query/route value, or null when empty. */
function platformParam(value, { required = false } = {}) {
	if (value === undefined || value === null || value === '') {
		if (required) {
			throw badRequest('platform must be wup or ctr');
		}

		return null;
	}

	if (!isPlatform(value)) {
		throw badRequest('platform must be wup or ctr');
	}

	return value;
}

/** Shape a joined ticket row for the web UI. */
function decorate(row) {
	if (!row) {
		return row;
	}

	const {
		purchase_id: purchaseId, purchase_status: status, purchase_device_ref: deviceRef, purchase_ticket_ref: ticketRef,
		purchase_device_id: deviceId, purchase_account_id: accountId, purchase_device_console_id: deviceConsoleId,
		purchase_serves: serves, signature_input: bytes, ...ticket
	} = row;

	return {
		...ticket,
		nintendo_signature: signatureStatus(bytes, ticket.platform),
		ticket_id_hex: ticketIdHex(ticket.ticket_id),
		purchase: purchaseId ? {
			id: purchaseId,
			status,
			device_ref: deviceRef,
			device_id: deviceId || null,
			account_id: accountId || null,
			ticket_ref: ticketRef,
			// This file is the one sent to consoles for the record
			serves: Boolean(serves),
			// A personal ticket only works on the console it was issued to
			console_mismatch: Boolean(ticket.kind === 'personal' && deviceConsoleId && ticket.console_id
				&& deviceConsoleId.toUpperCase() !== ticket.console_id.toUpperCase())
		} : null
	};
}

/**
 * Read an uploaded file: the raw body (application/octet-stream), or JSON
 * { data: base64 } for scripts. Rejects bodies over `limit` bytes with 413.
 */
function readUpload(request, limit) {
	if (request.is('application/json')) {
		const data = request.body && request.body.data;

		if (typeof data !== 'string' || !data) {
			return Promise.reject(badRequest('Upload the file as application/octet-stream (or JSON { "data": "<base64>" })'));
		}

		const buffer = Buffer.from(data, 'base64');

		return buffer.length > limit ? Promise.reject(new HttpError(413, 'The file is too large')) : Promise.resolve(buffer);
	}

	// A body parser already read the stream (e.g. a future express.raw()): use what it kept
	if (request.readableEnded) {
		const buffer = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);

		return buffer.length > limit ? Promise.reject(new HttpError(413, 'The file is too large')) : Promise.resolve(buffer);
	}

	return new Promise((resolve, reject) => {
		const declared = Number(request.get('content-length'));

		if (declared > limit) {
			// Drain the body so the client gets the response instead of a reset connection
			request.resume();
			reject(new HttpError(413, `The file is too large (max ${limit / 1024} KiB)`));
			return;
		}

		const chunks = [];
		let size = 0;
		let failed = false;

		request.on('data', chunk => {
			if (failed) {
				return;
			}

			size += chunk.length;

			if (size > limit) {
				failed = true;
				chunks.length = 0;
				reject(new HttpError(413, `The file is too large (max ${limit / 1024} KiB)`));
				return;
			}

			chunks.push(chunk);
		});
		request.on('end', () => {
			if (!failed) {
				resolve(Buffer.concat(chunks));
			}
		});
		request.on('error', error => {
			if (!failed) {
				failed = true;
				reject(error);
			}
		});
	});
}

module.exports = function register(router, app) {
	const { db, settings } = app;

	function selectOne(id) {
		return decorate(db.get(`SELECT ${SELECT_COLUMNS} ${FROM} WHERE t.id = ?`, [id]));
	}

	function requireTicket(id) {
		const ticket = app.services.tickets.get(intParam(id));

		if (!ticket) {
			throw notFound('Ticket not found');
		}

		return ticket;
	}

	/** Purchase record summary returned after an upload. */
	function purchaseSummary(purchase) {
		if (!purchase) {
			return null;
		}

		const device = purchase.device_ref ? app.services.devices.findById(purchase.device_ref) : null;

		return {
			id: purchase.id,
			ticket_id: purchase.ticket_id,
			title_id: purchase.title_id,
			status: purchase.status,
			device_ref: purchase.device_ref,
			device_id: device ? device.device_id : null,
			account_id: device ? device.account_id : null
		};
	}

	function describeChain(platform) {
		const custom = Boolean(db.get('SELECT 1 AS found FROM settings WHERE key = ?', [`certs.${platform}`]));

		return {
			platform,
			custom,
			certificates: app.services.tickets.describeCerts(platform)
		};
	}

	// ---- List / stats ----------------------------------------------------------------

	router.get('/tickets', (request, response) => {
		const query = request.query;
		const where = [];
		const params = {};
		const platform = platformParam(query.platform);

		if (platform) {
			where.push('t.platform = :platform');
			params.platform = platform;
		}

		if (query.kind) {
			if (!['personal', 'common'].includes(query.kind)) {
				throw badRequest('kind must be personal or common');
			}

			where.push('t.kind = :kind');
			params.kind = query.kind;
		}

		if (query.title_id) {
			const titleId = normalizeTitleId(String(query.title_id));

			if (!titleId) {
				throw badRequest('title_id must be 16 hex digits');
			}

			where.push('t.title_id = :title_id');
			params.title_id = titleId;
		}

		if (query.console_id) {
			const consoleId = String(query.console_id).trim().replace(/^0x/i, '');

			if (!/^[0-9a-fA-F]{1,8}$/.test(consoleId)) {
				throw badRequest('console_id must be up to 8 hex digits');
			}

			where.push('t.console_id = :console_id');
			params.console_id = consoleId.toUpperCase().padStart(8, '0');
		}

		if (query.purchase === 'with') {
			where.push('p.id IS NOT NULL');
		} else if (query.purchase === 'without') {
			where.push('p.id IS NULL');
		} else if (query.purchase) {
			throw badRequest('purchase must be with or without');
		}

		const q = typeof query.q === 'string' ? query.q.trim().slice(0, 200) : '';

		if (q) {
			const like = ['t.ticket_id', 't.title_id', 't.console_id', 'ti.name', 't.notes', 't.source']
				.map(column => `${column} LIKE :q ESCAPE '\\'`);

			like.push(`EXISTS (SELECT 1 FROM purchases x JOIN devices dx ON dx.id = x.device_ref
				WHERE (x.ticket_ref = t.id OR (t.kind = 'personal' AND x.ticket_id = t.ticket_id AND x.title_id = t.title_id)) AND dx.device_id LIKE :q ESCAPE '\\')`);

			ticketIdSearchValues(q).forEach((ticketId, index) => {
				like.push(`t.ticket_id = :q_ticket${index}`);
				params[`q_ticket${index}`] = ticketId;
			});

			if (/^[0-9a-fA-F]{6,64}$/.test(q)) {
				like.push('t.sha256 LIKE :q_hash');
				params.q_hash = `${q.toLowerCase()}%`;
			}

			where.push(`(${like.join(' OR ')})`);
			params.q = `%${escapeLike(q)}%`;
		}

		const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
		const direction = query.dir === 'asc' ? 'ASC' : 'DESC';
		const order = [...(SORTS[query.sort] || SORTS.created), 't.id'].map(part => `${part} ${direction}`).join(', ');
		const { limit, offset } = pagination(query, 50);
		const total = db.get(`SELECT COUNT(*) AS count ${FROM} ${clause}`, params).count;
		const items = db.all(`SELECT ${SELECT_COLUMNS} ${FROM} ${clause} ORDER BY ${order} LIMIT :limit OFFSET :offset`, {
			...params,
			limit,
			offset
		}).map(decorate);

		response.json({ items, total, limit, offset });
	});

	router.get('/tickets/stats', (request, response) => {
		const row = db.get(`SELECT COUNT(*) AS total,
			SUM(t.kind = 'personal') AS personal,
			SUM(t.kind = 'common') AS common,
			SUM(t.platform = 'wup') AS wup,
			SUM(t.platform = 'ctr') AS ctr,
			SUM(t.kind = 'personal' AND p.id IS NULL) AS personal_without_purchase
			${FROM}`);
		const out = {};

		for (const [key, value] of Object.entries(row)) {
			out[key] = Number(value) || 0;
		}

		response.json(out);
	});

	// ---- Upload / scan -----------------------------------------------------------------

	router.post('/tickets', async (request, response) => {
		const { tickets, purchases } = app.services;
		const platform = platformParam(request.query.platform);
		const notes = optionalString(request.query, 'notes', { max: 2000 });
		const buffer = await readUpload(request, MAX_TICKET_SIZE);

		if (!buffer.length) {
			throw badRequest('The file is empty');
		}

		let info;

		try {
			info = parseTicket(buffer);
		} catch (error) {
			if (error instanceof BinaryFormatError || error instanceof RangeError) {
				throw badRequest(`Not a ticket file: ${error.message}`);
			}

			throw error;
		}

		// Wii U and 3DS tickets are format version 1 (TMDs and certificates parse as something else)
		if (info.formatVersion !== 1) {
			throw badRequest(`Not a Wii U / 3DS ticket (format version ${info.formatVersion}, expected 1)`);
		}

		const detected = platformForTitleId(info.titleId);

		if (platform && detected && platform !== detected) {
			throw badRequest(`This ticket is for ${platformName(detected)} title ${info.titleId}, not ${platformName(platform)}`);
		}

		if (!platform && !detected) {
			throw badRequest(`Cannot tell the platform of title ${info.titleId}; choose Wii U or 3DS`);
		}

		const { ticket, created, certificates } = tickets.importTicket(buffer, { platform: platform || undefined, source: 'upload', notes });
		const record = purchases.recordImportedTicket(ticket);

		if (created) {
			app.logger.info(`[TICKETS] ${request.admin ? request.admin.username : 'admin'} added ${ticket.kind} ticket ${ticket.ticket_id} for ${ticket.title_id}`);
		}

		// Do the certificates appended to the file (cetk) match the configured chain?
		const configured = new Set(tickets.getCerts(ticket.platform));
		const uploaded = certificates.map(cert => Buffer.from(cert.data).toString('base64'));
		const certificatesMatch = uploaded.length ? uploaded.length === configured.size && uploaded.every(cert => configured.has(cert)) : null;

		response.status(created ? 201 : 200).json({
			ticket: selectOne(ticket.id),
			created,
			purchase: purchaseSummary(record && record.purchase),
			purchase_created: Boolean(record && record.created),
			certificates: certificates.map(cert => ({ issuer: cert.issuer, name: cert.name })),
			certificates_match: certificatesMatch
		});
	});

	// Several tickets in one file: NUSspli / Wii U ticket-store files (tickets back to back),
	// cetk files, or a single ticket. Each ticket gets the same treatment as POST /tickets.
	router.post('/tickets/import', async (request, response) => {
		const { tickets } = app.services;
		const platform = platformParam(request.query.platform);
		const notes = optionalString(request.query, 'notes', { max: 2000 });
		const buffer = await readUpload(request, MAX_TICKET_FILE_SIZE);

		if (!buffer.length) {
			throw badRequest('The file is empty');
		}

		const options = { platform: platform || undefined, source: 'upload', notes };
		let outcome;

		if (isZip(buffer)) {
			// A ZIP archive of ticket files (any folder layout), e.g. a collection of cetk/title.tik files
			try {
				outcome = tickets.importTicketArchive(buffer, options);
			} catch (error) {
				if (error instanceof ZipError) {
					throw badRequest(error.message);
				}

				throw error;
			}
		} else {
			outcome = tickets.importTicketFile(buffer, options);
		}

		if (!outcome.results.length) {
			const reason = outcome.errors.length ? outcome.errors[0].error : 'no tickets found';
			throw badRequest(`Not a ticket file: ${reason}`);
		}

		const imported = outcome.results.filter(result => result.created).length;

		// Does an appended certificate chain (cetk) match the configured one? Same check as POST /tickets.
		const lastTicket = [...outcome.results].reverse().find(result => result.ticket);
		let certificatesMatch = null;

		if (outcome.certificates.length && lastTicket) {
			const configured = new Set(tickets.getCerts(lastTicket.ticket.platform));
			certificatesMatch = outcome.certificates.length === configured.size && outcome.certificates.every(cert => configured.has(cert.base64));
		}

		if (imported) {
			app.logger.info(`[TICKETS] ${request.admin ? request.admin.username : 'admin'} imported ${imported} ticket(s) from one file`);
		}

		response.json({
			imported,
			duplicates: outcome.results.filter(result => result.ticket && !result.created).length,
			failed: outcome.results.filter(result => result.error).length,
			archive: outcome.files !== undefined ? { files: outcome.files, skipped: outcome.skipped } : null,
			results: outcome.results.map(result => ({
				file: result.file || null,
				offset: result.offset,
				created: result.created,
				error: result.error,
				ticket: result.ticket ? selectOne(result.ticket.id) : null,
				purchase: purchaseSummary(result.purchase),
				purchase_created: result.purchaseCreated
			})),
			certificates: outcome.certificates.map(cert => ({ issuer: cert.issuer, name: cert.name })),
			certificates_match: certificatesMatch,
			errors: outcome.errors
		});
	});

	router.post('/tickets/scan', (request, response) => {
		const { tickets, purchases } = app.services;
		const result = tickets.scanTitleDirectory();
		let purchasesCreated = 0;

		for (const ticket of result.tickets) {
			const record = purchases.recordImportedTicket(ticket);

			if (record && record.created) {
				purchasesCreated++;
			}
		}

		response.json({
			imported: result.imported,
			existing: result.existing,
			failed: result.failed,
			purchases_created: purchasesCreated
		});
	});

	// ---- Certificate chains ------------------------------------------------------------

	router.get('/tickets/certs', (request, response) => {
		response.json(Object.fromEntries(PLATFORM_IDS.map(platform => [platform, describeChain(platform)])));
	});

	router.get('/tickets/certs/:platform', (request, response) => {
		response.json(describeChain(platformParam(request.params.platform, { required: true })));
	});

	router.put('/tickets/certs/:platform', async (request, response) => {
		const platform = platformParam(request.params.platform, { required: true });
		const buffer = await readUpload(request, MAX_TICKET_SIZE);

		if (!buffer.length) {
			throw badRequest('The file is empty');
		}

		let certificates;

		try {
			// cetk (ticket + chain), or a bare chain the service can split
			certificates = app.services.tickets.setCertsFromBuffer(platform, buffer);
		} catch (error) {
			if (error instanceof HttpError) {
				throw error;
			}

			// A standalone certificate file can look like a (bogus) ticket to the
			// service, which then finds no certificates after it: split it from the start.
			const chain = parseCertificates(buffer);

			if (!chain.length) {
				throw badRequest(`No certificates found in the file (${error.message})`);
			}

			settings.set(`certs.${platform}`, chain.map(cert => Buffer.from(cert.data).toString('base64')));
			certificates = chain.map(cert => ({ issuer: cert.issuer, name: cert.name, size: cert.data.length }));
		}

		app.logger.info(`[TICKETS] ${platformName(platform)} certificate chain replaced (${certificates.map(cert => cert.name).join(', ')})`);

		const result = describeChain(platform);

		// Consoles verify tickets against the XS (ticket signer) certificate and its CA
		if (!certificates.some(cert => /^XS/.test(cert.name))) {
			result.warning = 'The chain has no XS (ticket signer) certificate; consoles may reject tickets sent with it.';
		}

		response.json(result);
	});

	router.delete('/tickets/certs/:platform', (request, response) => {
		const platform = platformParam(request.params.platform, { required: true });

		settings.reset(`certs.${platform}`);
		response.json(describeChain(platform));
	});

	// ---- Single ticket -----------------------------------------------------------------

	router.get('/tickets/:id', (request, response) => {
		const ticket = requireTicket(request.params.id);
		let parsed = null;

		try {
			parsed = parseTicket(ticket.data);
		} catch (error) {
			parsed = { error: error.message };
		}

		const linked = db.all(`SELECT p.*, d.device_id AS device_id, d.account_id AS account_id, d.console_id AS device_console_id
			FROM purchases p LEFT JOIN devices d ON d.id = p.device_ref
			WHERE p.ticket_ref = ? OR (? = 'personal' AND p.ticket_id = ? AND p.title_id = ?) ORDER BY p.id LIMIT 200`, [ticket.id, ticket.kind, ticket.ticket_id, ticket.title_id]);
		const owner = ticket.kind === 'personal' && ticket.console_id
			? app.services.devices.findByConsoleId(ticket.platform, ticket.console_id)
			: null;

		response.json({
			...selectOne(ticket.id),
			parsed,
			purchases: linked.map(purchase => ({ ...purchase, ticket_id_hex: ticketIdHex(purchase.ticket_id) })),
			// The device whose console ID matches this personal ticket, if it has talked to the server
			console_device: deviceSummary(owner)
		});
	});

	router.get('/tickets/:id/download', (request, response) => {
		const ticket = requireTicket(request.params.id);

		response.attachment(`${ticket.title_id}.${ticket.ticket_id}.tik`);
		response.type('application/octet-stream');
		response.send(ticket.data);
	});

	router.put('/tickets/:id', (request, response) => {
		const ticket = requireTicket(request.params.id);
		const notes = optionalString(request.body, 'notes', { max: 10000 });

		if (notes === undefined) {
			throw badRequest('Nothing to update (only notes can be changed)');
		}

		// The tickets table has no updated_at column
		updateRow(db, 'tickets', ticket.id, { notes }, { touch: false });
		response.json(selectOne(ticket.id));
	});

	router.delete('/tickets/:id', (request, response) => {
		const ticket = requireTicket(request.params.id);
		const linked = db.get('SELECT COUNT(*) AS count FROM purchases WHERE ticket_ref = ?', [ticket.id]).count;

		// purchases.ticket_ref is ON DELETE SET NULL: records stay, unlinked
		app.services.tickets.delete(ticket.id);
		app.logger.info(`[TICKETS] ${request.admin ? request.admin.username : 'admin'} deleted ticket ${ticket.ticket_id} (${ticket.title_id})`);

		response.json({ ok: true, purchases_unlinked: linked });
	});
};
