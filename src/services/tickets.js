// Ticket library: operator-supplied ticket files plus synthetic unsigned
// placeholders for ECS auto-generation. Synthetic tickets are not Nintendo-signed.

const fs = require('fs');
const crypto = require('crypto');
const settingsModule = require('../database/settings');
const { parseTicket, extractTicket, parseCertificates, ticketCertificates, splitTicketFile } = require('../lib/binary');
const { platformForTitleId, normalizeTitleId, isPlatform } = require('../lib/platforms');
const defaultCerts = require('../lib/certs');
const zip = require('../lib/zip');

settingsModule.define('certs.wup', {
	group: 'Certificates',
	default: defaultCerts.wup,
	type: 'json',
	description: 'Wii U certificate chain (array of base64 certificates) sent with tickets in AccountGetETickets and GetSystemCommonETicket.'
});

settingsModule.define('certs.ctr', {
	group: 'Certificates',
	default: defaultCerts.ctr,
	type: 'json',
	description: '3DS certificate chain (array of base64 certificates) sent with tickets in AccountGetETickets and GetSystemCommonETicket.'
});

function sha256(buffer) {
	return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** Ticket row without its binary data (for listings / JSON). */
function publicRow(row) {
	if (!row) {
		return row;
	}

	const { data, ...rest } = row;

	return { ...rest, has_data: Boolean(data) };
}

function create(app) {
	const { db, settings } = app;

	function makeTicket(platform, titleId, titleVersion = 0, contentIndexes = [], kind = 'common', consoleId = 0) {
		const id = normalizeTitleId(titleId);

		if (!isPlatform(platform) || !id) {
			throw new Error('A valid platform and 16-digit title ID are required');
		}

		if (!Number.isInteger(titleVersion) || titleVersion < 0 || titleVersion > 0xFFFF) {
			throw new Error('Title version must be an unsigned 16-bit integer');
		}

		if (!Array.isArray(contentIndexes) || contentIndexes.some(index => !Number.isInteger(index) || index < 0 || index > 0xFFFF)) {
			throw new Error('Content indexes must be unsigned 16-bit integers');
		}

		if (!['common', 'personal'].includes(kind)
			|| !Number.isInteger(consoleId) || consoleId < 0 || consoleId > 0xFFFFFFFF
			|| (kind === 'common') !== (consoleId === 0)) {
			throw new Error('Ticket kind and console ID do not match');
		}

		const indexes = [...new Set(contentIndexes)].sort((a, b) => a - b);
		const rights = new Map();

		for (const index of indexes) {
			const first = index & ~0x3FF;
			const mask = rights.get(first) || Buffer.alloc(0x80);

			mask[(index - first) >> 3] |= 1 << (index & 7);
			rights.set(first, mask);
		}

		const signatureOffset = 0x140;
		const contentIndexOffset = signatureOffset + 0x164;
		const contentIndexSize = rights.size ? 0x28 + rights.size * 0x84 : 0x14;
		const data = Buffer.alloc(contentIndexOffset + contentIndexSize);
		const ticketId = crypto.randomBytes(8).readBigUInt64BE().toString();

		data.writeUInt32BE(0x00010004, 0);
		data.write('Root-CA00000003-XS0000000c', signatureOffset, 'latin1');
		data.writeUInt8(1, signatureOffset + 0x7C);
		data.writeBigUInt64BE(BigInt(ticketId), signatureOffset + 0x90);
		data.writeUInt32BE(consoleId, signatureOffset + 0x98);
		Buffer.from(id, 'hex').copy(data, signatureOffset + 0x9C);
		data.writeUInt16BE(titleVersion, signatureOffset + 0xA6);

		data.writeUInt16BE(1, contentIndexOffset);
		data.writeUInt16BE(0x14, contentIndexOffset + 2);
		data.writeUInt32BE(contentIndexSize, contentIndexOffset + 4);

		if (rights.size) {
			data.writeUInt32BE(0x14, contentIndexOffset + 8);
			data.writeUInt16BE(1, contentIndexOffset + 12);
			data.writeUInt16BE(0x14, contentIndexOffset + 14);
			data.writeUInt32BE(0x28, contentIndexOffset + 0x14);
			data.writeUInt32BE(rights.size, contentIndexOffset + 0x18);
			data.writeUInt32BE(0x84, contentIndexOffset + 0x1C);
			data.writeUInt32BE(0x84, contentIndexOffset + 0x20);
			data.writeUInt16BE(3, contentIndexOffset + 0x24);

			let recordOffset = contentIndexOffset + 0x28;

			for (const [first, mask] of rights) {
				data.writeUInt32BE(first, recordOffset);
				mask.copy(data, recordOffset + 4);
				recordOffset += 0x84;
			}
		}

		return service.importTicket(data, {
			platform,
			source: 'generated',
			notes: 'Synthetic unsigned ticket; not accepted as a Nintendo-signed ticket.'
		}).ticket;
	}

	const service = {
		publicRow,
		makeTicket,

		get(id) {
			return db.get('SELECT * FROM tickets WHERE id = ?', [id]);
		},

		/**
		 * All library tickets with this ticket ID, optionally for one title. IDs are not unique:
		 * common tickets of different titles can carry the same one (e.g. 0).
		 */
		findByTicketId(ticketId, titleId = null) {
			return titleId
				? db.all('SELECT * FROM tickets WHERE ticket_id = ? AND title_id = ? ORDER BY id', [String(ticketId), titleId])
				: db.all('SELECT * FROM tickets WHERE ticket_id = ? ORDER BY id', [String(ticketId)]);
		},

		/** The common (console ID 0) ticket for a title, newest first. */
		findCommon(platform, titleId) {
			return db.get(`SELECT * FROM tickets WHERE platform = ? AND title_id = ? AND kind = 'common'
				ORDER BY COALESCE(title_version, 0) DESC, id DESC LIMIT 1`, [platform, normalizeTitleId(titleId)]);
		},

		/**
		 * Import a ticket file (bare ticket, or ticket + certificate chain).
		 * Returns { ticket, created, certificates } where certificates are any
		 * certs that were appended to the file.
		 */
		importTicket(buffer, { platform, source = 'upload', notes } = {}) {
			if (!Buffer.isBuffer(buffer)) {
				buffer = Buffer.from(buffer);
			}

			const info = parseTicket(buffer);
			const titleId = normalizeTitleId(info.titleId);
			const detectedPlatform = platformForTitleId(titleId);
			const finalPlatform = platform && isPlatform(platform) ? platform : detectedPlatform;

			if (!finalPlatform) {
				throw new Error(`Cannot tell the platform of title ${info.titleId}; choose Wii U or 3DS`);
			}

			const data = extractTicket(buffer);
			const hash = sha256(data);
			let certificates = [];

			try {
				certificates = info.hasCertificates ? ticketCertificates(buffer) : [];
			} catch {
				certificates = [];
			}

			const existing = db.get('SELECT * FROM tickets WHERE sha256 = ?', [hash]);

			if (existing) {
				return { ticket: existing, created: false, certificates };
			}

			const id = db.run(`INSERT INTO tickets (platform, ticket_id, title_id, title_version, console_id, account_id, kind,
				format_version, size, sha256, data, source, notes, created_at)
				VALUES (:platform, :ticket_id, :title_id, :title_version, :console_id, :account_id, :kind,
				:format_version, :size, :sha256, :data, :source, :notes, :created_at)`, {
				platform: finalPlatform,
				ticket_id: info.ticketId,
				title_id: titleId,
				title_version: info.titleVersion,
				console_id: info.consoleIdHex,
				account_id: String(info.accountId),
				kind: info.kind,
				format_version: info.formatVersion,
				size: data.length,
				sha256: hash,
				data,
				source,
				notes: notes || null,
				created_at: Date.now()
			}).lastInsertRowid;

			const ticket = service.get(id);

			if (ticket.kind === 'common' && app.services && app.services.purchases) {
				app.services.purchases.relinkCommonTicket(ticket);
			}

			return { ticket, created: true, certificates };
		},

		/**
		 * Import every ticket in a file: a single ticket, a cetk, or a combined ticket file
		 * (several tickets back to back, as in the Wii U ticket store that NUSspli uses).
		 * Each ticket is stored exactly as found and gets its purchase record like a single
		 * upload (purchases.onTicketImported). Wii (format 0) tickets are skipped.
		 * Returns { results: [{ offset, ticket, created, purchase, purchaseCreated, error }],
		 *           certificates: [{ issuer, name }], errors: [{ offset, error }] }.
		 */
		importTicketFile(buffer, { platform, source = 'upload', notes } = {}) {
			if (!Buffer.isBuffer(buffer)) {
				buffer = Buffer.from(buffer);
			}

			const split = splitTicketFile(buffer);
			const results = [];

			for (const piece of split.tickets) {
				try {
					const info = parseTicket(piece.data);

					if (info.formatVersion !== 1) {
						throw new Error(`Not a Wii U / 3DS ticket (format version ${info.formatVersion})`);
					}

					const detected = platformForTitleId(info.titleId);

					if (platform && detected && platform !== detected) {
						throw new Error(`Ticket for title ${info.titleId} is not a ${platform === 'wup' ? 'Wii U' : '3DS'} ticket`);
					}

					const purchases = app.services.purchases;
					const { ticket, created } = service.importTicket(piece.data, { platform: platform || undefined, source, notes });
					const record = purchases ? purchases.recordImportedTicket(ticket) : null;

					results.push({ offset: piece.offset, ticket, created, purchase: record ? record.purchase : null, purchaseCreated: Boolean(record && record.created), error: null });
				} catch (error) {
					results.push({ offset: piece.offset, ticket: null, created: false, purchase: null, purchaseCreated: false, error: error.message });
				}
			}

			return {
				results,
				certificates: split.certificates.map(cert => ({ issuer: cert.issuer, name: cert.name, base64: Buffer.from(cert.data).toString('base64') })),
				errors: split.errors
			};
		},

		/**
		 * Import every ticket file inside a ZIP archive (any folder layout): entries named
		 * *.tik, *.cetk or cetk, each of which may itself hold several tickets. Each ticket
		 * is stored byte for byte, exactly as importTicketFile() does.
		 * Returns { results: [... with file], certificates, errors: [... with file], files, skipped }.
		 */
		importTicketArchive(buffer, options = {}) {
			const entries = zip.listEntries(buffer).filter(entry => !entry.directory);
			const out = { results: [], certificates: [], errors: [], files: 0, skipped: 0 };
			let unpacked = 0;

			for (const entry of entries) {
				const base = entry.name.split('/').pop();

				if (entry.name.startsWith('__MACOSX/') || base.startsWith('._') || !/^(cetk|.+\.(tik|cetk))$/i.test(base)) {
					out.skipped++;
					continue;
				}

				unpacked += entry.size;

				if (unpacked > 256 * 1024 * 1024) {
					out.errors.push({ file: entry.name, offset: 0, error: 'The archive unpacks to more than 256 MiB; split it' });
					break;
				}

				let data;

				try {
					data = zip.readEntry(buffer, entry);
				} catch (error) {
					out.errors.push({ file: entry.name, offset: 0, error: error.message });
					continue;
				}

				out.files++;
				const outcome = service.importTicketFile(data, options);

				out.results.push(...outcome.results.map(result => ({ ...result, file: entry.name })));
				out.errors.push(...outcome.errors.map(error => ({ ...error, file: entry.name })));

				if (!outcome.results.length && !outcome.errors.length) {
					out.errors.push({ file: entry.name, offset: 0, error: 'No ticket in this file' });
				}

				for (const cert of outcome.certificates) {
					if (!out.certificates.some(known => known.base64 === cert.base64)) {
						out.certificates.push(cert);
					}
				}
			}

			return out;
		},

		delete(id) {
			return db.run('DELETE FROM tickets WHERE id = ?', [id]).changes;
		},

		/** Base64 certificates sent alongside tickets for a platform. */
		getCerts(platform) {
			const value = settings.get(`certs.${platform}`);

			return Array.isArray(value) ? value.filter(cert => typeof cert === 'string' && cert) : [];
		},

		/** Replace a platform's certificate chain with the certs found in a buffer (e.g. an uploaded cetk). */
		setCertsFromBuffer(platform, buffer) {
			let certificates = [];

			try {
				certificates = ticketCertificates(buffer);
			} catch {
				certificates = parseCertificates(buffer);
			}

			if (!certificates.length) {
				throw new Error('No certificates found in the file');
			}

			const list = certificates.map(cert => Buffer.from(cert.data).toString('base64'));
			settings.set(`certs.${platform}`, list);

			return certificates.map(cert => ({ issuer: cert.issuer, name: cert.name, size: cert.data.length }));
		},

		/** Describe a platform's configured certificate chain. */
		describeCerts(platform) {
			return service.getCerts(platform).map(base64 => {
				const buffer = Buffer.from(base64, 'base64');
				const [cert] = parseCertificates(buffer);

				return cert ? { issuer: cert.issuer, name: cert.name, size: buffer.length } : { issuer: '?', name: 'unparseable', size: buffer.length };
			});
		},

		/** A cetk file (common ticket + certificate chain) for the CDN, or null. */
		getCommonTicketFile(platform, titleId) {
			const ticket = service.findCommon(platform, titleId);

			if (!ticket) {
				return null;
			}

			const certs = service.getCerts(platform).map(cert => Buffer.from(cert, 'base64'));

			return Buffer.concat([ticket.data, ...certs]);
		},

		/**
		 * Import every title.tik and cetk found under titles/.
		 * Returns { imported, existing, failed: [{ path, error }], tickets: [rows] }.
		 */
		scanTitleDirectory() {
			const result = { imported: 0, existing: 0, failed: [], tickets: [] };

			for (const entry of app.titles.listTitleDirs()) {
				for (const name of ['title.tik', 'cetk']) {
					let file = null;

					try {
						file = app.titles.findTitleFile(entry.platform, entry.titleId, name);
					} catch (error) {
						result.failed.push({ path: `${entry.directory}/${name}`, error: error.message });
						continue;
					}

					if (!file) {
						continue;
					}

					try {
						const { ticket, created } = service.importTicket(fs.readFileSync(file), { platform: entry.platform, source: 'scan' });

						result[created ? 'imported' : 'existing']++;
						result.tickets.push(publicRow(ticket));
					} catch (error) {
						result.failed.push({ path: app.titles.relative(file), error: error.message });
					}
				}
			}

			return result;
		}
	};

	return service;
}

module.exports = {
	create,
	publicRow
};
