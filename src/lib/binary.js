// Parsers for Nintendo ticket (.tik / cetk) and title metadata (.tmd) files.
//
// Both formats start with a signature block whose size depends on the
// signature type; the fields below are offsets from the end of that block.
// Wii U and 3DS use format version 1 for both tickets and TMDs.

const SIGNATURE_TYPES = {
	0x00010000: { name: 'RSA-4096 SHA-1', size: 0x200, padding: 0x3C },
	0x00010001: { name: 'RSA-2048 SHA-1', size: 0x100, padding: 0x3C },
	0x00010002: { name: 'ECDSA SHA-1', size: 0x3C, padding: 0x40 },
	0x00010003: { name: 'RSA-4096 SHA-256', size: 0x200, padding: 0x3C },
	0x00010004: { name: 'RSA-2048 SHA-256', size: 0x100, padding: 0x3C },
	0x00010005: { name: 'ECDSA SHA-256', size: 0x3C, padding: 0x40 }
};

class BinaryFormatError extends Error {}

function readSignature(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
		throw new BinaryFormatError('File is too small');
	}

	const type = buffer.readUInt32BE(0);
	const signature = SIGNATURE_TYPES[type];

	if (!signature) {
		throw new BinaryFormatError(`Unknown signature type 0x${type.toString(16).padStart(8, '0')}`);
	}

	return {
		type,
		name: signature.name,
		headerSize: 4 + signature.size + signature.padding
	};
}

function readString(buffer, offset, length) {
	const raw = buffer.subarray(offset, offset + length);
	const end = raw.indexOf(0);

	return raw.subarray(0, end === -1 ? raw.length : end).toString('latin1');
}

function hex(buffer, offset, length) {
	return buffer.subarray(offset, offset + length).toString('hex').toUpperCase();
}

/**
 * Content indexes a version 1 ticket grants (DLC): the type 3 sections of its content index. Each
 * record is a first index (u32) and a 0x80-byte mask, lowest bit first (Cemu ncrypto.cpp, NUSspli
 * ticket.c). Sorted; empty when the ticket has no such section or it is malformed.
 */
function parseContentRights(ticket, start) {
	const rights = new Set();

	if (ticket.length < start + 0x14) {
		return [];
	}

	const table = start + ticket.readUInt32BE(start + 8);
	const count = ticket.readUInt16BE(start + 12);
	const entrySize = ticket.readUInt16BE(start + 14);

	for (let i = 0; i < count && entrySize >= 0x14; i++) {
		const header = table + i * entrySize;

		if (header + 0x14 > ticket.length) {
			break;
		}

		if (ticket.readUInt16BE(header + 16) !== 3 || ticket.readUInt32BE(header + 8) !== 0x84) {
			continue;
		}

		const records = start + ticket.readUInt32BE(header);
		const total = ticket.readUInt32BE(header + 4);

		for (let r = 0; r < total && records + (r + 1) * 0x84 <= ticket.length; r++) {
			const record = records + r * 0x84;
			const first = ticket.readUInt32BE(record);

			for (let bit = 0; bit < 0x400 && first + bit <= 0xFFFF; bit++) {
				if (ticket[record + 4 + (bit >> 3)] & (1 << (bit & 7))) {
					rights.add(first + bit);
				}
			}
		}
	}

	return [...rights].sort((a, b) => a - b);
}

/**
 * Parse a ticket. Accepts a bare ticket or a ticket followed by a certificate
 * chain (as in CDN "cetk" files).
 *
 * Returned ticketId is a decimal string (the value consoles use in TIVs);
 * ticketIdHex is the same value in hex.
 */
function parseTicket(buffer) {
	const signature = readSignature(buffer);
	const o = signature.headerSize;

	if (buffer.length < o + 0x164) {
		throw new BinaryFormatError('Ticket is truncated');
	}

	const formatVersion = buffer.readUInt8(o + 0x7C);
	let size = o + 0x164;

	// Version 1 tickets (Wii U / 3DS) end with a content index whose header holds its total
	// size. Like NUSspli (src/ticket.c), the 0x14-byte index header always counts, even when
	// the stored total is smaller, so splitTicketFile() and this agree byte for byte.
	if (formatVersion === 1 && buffer.length >= o + 0x164 + 8) {
		const contentIndexSize = Math.max(0x14, buffer.readUInt32BE(o + 0x164 + 4));

		if (o + 0x164 + contentIndexSize <= buffer.length) {
			size = o + 0x164 + contentIndexSize;
		}
	}

	const ticketId = buffer.readBigUInt64BE(o + 0x90);
	const consoleId = buffer.readUInt32BE(o + 0x98);

	return {
		signatureType: signature.name,
		issuer: readString(buffer, o, 0x40),
		formatVersion,
		caCrlVersion: buffer.readUInt8(o + 0x7D),
		signerCrlVersion: buffer.readUInt8(o + 0x7E),
		ticketId: ticketId.toString(),
		ticketIdHex: ticketId.toString(16).toUpperCase().padStart(16, '0'),
		consoleId,
		consoleIdHex: consoleId.toString(16).toUpperCase().padStart(8, '0'),
		titleId: hex(buffer, o + 0x9C, 8),
		titleVersion: buffer.readUInt16BE(o + 0xA6),
		licenseType: buffer.readUInt8(o + 0xB0),
		commonKeyIndex: buffer.readUInt8(o + 0xB1),
		accountId: buffer.readUInt32BE(o + 0xDC),
		// Common tickets (used by NUS for system titles) are not tied to a console
		kind: consoleId === 0 ? 'common' : 'personal',
		// Content indexes the ticket grants (DLC packs)
		contentRights: formatVersion === 1 ? parseContentRights(buffer.subarray(0, size), o + 0x164) : [],
		size,
		hasCertificates: buffer.length > size
	};
}

/** Return just the ticket bytes (without any appended certificate chain). */
function extractTicket(buffer) {
	const info = parseTicket(buffer);

	return buffer.subarray(0, info.size);
}

/**
 * Parse a title metadata file.
 * contents[].file is the CDN file name ("0000000a"); hasH3 says whether a
 * "<id>.h3" hash file accompanies it (Wii U hashed contents).
 */
function parseTmd(buffer, { platform } = {}) {
	const signature = readSignature(buffer);
	const o = signature.headerSize;

	if (buffer.length < o + 0x9C4) {
		throw new BinaryFormatError('TMD is truncated');
	}

	const contentCount = buffer.readUInt16BE(o + 0x9E);
	const recordsStart = o + 0x9C4;
	const size = recordsStart + contentCount * 0x30;

	if (buffer.length < size) {
		throw new BinaryFormatError('TMD content records are truncated');
	}

	const titleId = hex(buffer, o + 0x4C, 8);
	const isWiiU = platform ? platform === 'wup' : titleId.startsWith('0005');
	const contents = [];

	for (let i = 0; i < contentCount; i++) {
		const r = recordsStart + i * 0x30;
		const id = buffer.readUInt32BE(r);
		const type = buffer.readUInt16BE(r + 6);

		contents.push({
			id,
			file: id.toString(16).padStart(8, '0'),
			index: buffer.readUInt16BE(r + 4),
			type,
			encrypted: (type & 0x0001) !== 0,
			optional: (type & 0x4000) !== 0,
			hasH3: isWiiU && (type & 0x0002) !== 0,
			size: Number(buffer.readBigUInt64BE(r + 8)),
			hash: hex(buffer, r + 16, 0x20)
		});
	}

	return {
		signatureType: signature.name,
		issuer: readString(buffer, o, 0x40),
		formatVersion: buffer.readUInt8(o + 0x40),
		systemVersion: hex(buffer, o + 0x44, 8),
		titleId,
		titleType: buffer.readUInt32BE(o + 0x54),
		groupId: buffer.readUInt16BE(o + 0x58),
		titleVersion: buffer.readUInt16BE(o + 0x9C),
		contentCount,
		bootContent: buffer.readUInt16BE(o + 0xA0),
		contents,
		// Sum of every content's size, i.e. the raw download size
		rawSize: contents.reduce((total, content) => total + content.size, 0),
		size,
		hasCertificates: buffer.length > size
	};
}

const KEY_SIZES = {
	0: 0x200 + 4 + 0x34, // RSA-4096: modulus + exponent + padding
	1: 0x100 + 4 + 0x34, // RSA-2048
	2: 0x3C + 0x3C // ECC: public key + padding
};

/**
 * Split a certificate chain (as appended to cetk/TMD files, or a standalone
 * .cert file) into certificates.
 * Returns [{ issuer, name, keyType, data: Buffer, start, end }].
 */
function parseCertificates(buffer, offset = 0) {
	const certificates = [];
	let position = offset;

	while (position + 4 <= buffer.length) {
		const type = buffer.readUInt32BE(position);
		const signature = SIGNATURE_TYPES[type];

		if (!signature) {
			break;
		}

		const body = position + 4 + signature.size + signature.padding;

		if (body + 0x88 > buffer.length) {
			break;
		}

		const keyType = buffer.readUInt32BE(body + 0x40);
		const keySize = KEY_SIZES[keyType];

		if (keySize === undefined) {
			break;
		}

		const end = body + 0x88 + keySize;

		if (end > buffer.length) {
			break;
		}

		certificates.push({
			issuer: readString(buffer, body, 0x40),
			name: readString(buffer, body + 0x44, 0x40),
			keyType,
			data: buffer.subarray(position, end),
			start: position,
			end
		});

		position = end;
	}

	return certificates;
}

/** Certificates appended after a ticket (e.g. in a cetk file). */
function ticketCertificates(buffer) {
	return parseCertificates(buffer, parseTicket(buffer).size);
}

// Issuer of a ticket (certificates are issued by "Root" or "Root-CA........", never "...-XS...")
const TICKET_ISSUER = /^Root-CA[0-9A-Fa-f]{8}-XS[0-9A-Fa-f]{8}$/;

/**
 * Split a file holding one or more tickets back to back: a single title.tik,
 * a cetk (ticket + certificate chain), or a combined ticket file as kept by the
 * Wii U's own ticket store (/vol/slc/sys/rights/ticket/apps/<xxxx>/<xxxxxxxx>.tik,
 * which NUSspli reads and rewrites).
 *
 * Each ticket's length follows NUSspli (src/ticket.c): the fixed part up to the
 * end of the content-index header (signature block + 0x164 + 0x14) plus
 * (total_hdr_size - 0x14) when the content index is larger. Version 0 (Wii)
 * tickets are 0x2A4 bytes. A certificate chain ends the tickets (its
 * certificates are returned), and trailing zero padding is ignored.
 *
 * Returns { tickets: [{ offset, size, data }], certificates: [...], errors: [{ offset, error }] }.
 */
function splitTicketFile(buffer) {
	const tickets = [];
	const certificates = [];
	const errors = [];
	let offset = 0;

	while (offset < buffer.length) {
		const rest = buffer.subarray(offset);

		if (rest.every(byte => byte === 0)) {
			break;
		}

		let signature;

		try {
			signature = readSignature(rest);
		} catch (error) {
			errors.push({ offset, error: `Unrecognised data (${error.message})` });
			break;
		}

		const o = signature.headerSize;

		if (rest.length < o + 0x40) {
			errors.push({ offset, error: 'Truncated data' });
			break;
		}

		if (!TICKET_ISSUER.test(readString(rest, o, 0x40))) {
			// Not a ticket: a certificate chain (as appended to cetk files) ends the list
			const chain = parseCertificates(rest);

			if (!chain.length) {
				errors.push({ offset, error: `Not a ticket (issuer "${readString(rest, o, 0x40)}")` });
				break;
			}

			certificates.push(...chain);
			offset += chain[chain.length - 1].end;
			continue;
		}

		if (rest.length < o + 0x164) {
			errors.push({ offset, error: 'Truncated ticket' });
			break;
		}

		let size = o + 0x164;

		if (rest.readUInt8(o + 0x7C) === 1) {
			if (rest.length < o + 0x164 + 0x14) {
				errors.push({ offset, error: 'Truncated ticket' });
				break;
			}

			size += Math.max(0x14, rest.readUInt32BE(o + 0x164 + 4));
		}

		if (size > rest.length) {
			errors.push({ offset, error: `Truncated ticket (needs ${size} bytes, ${rest.length} left)` });
			break;
		}

		tickets.push({ offset, size, data: rest.subarray(0, size) });
		offset += size;
	}

	return { tickets, certificates, errors };
}

module.exports = {
	splitTicketFile,
	SIGNATURE_TYPES,
	parseCertificates,
	ticketCertificates,
	BinaryFormatError,
	parseTicket,
	extractTicket,
	parseTmd
};
