// Minimal, defensive ZIP reader (no dependencies) for importing ticket archives.
//
// Supports the two methods ZIP tools use for small files: 0 (stored) and 8 (deflate).
// Reads the central directory, so entries written with data descriptors work too.
// Refuses encrypted entries and ZIP64 archives, and caps the entry count and the
// unpacked size so a crafted archive cannot exhaust memory.

const zlib = require('zlib');

class ZipError extends Error {}

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;

/** True when the buffer starts like a ZIP archive. */
function isZip(buffer) {
	return Buffer.isBuffer(buffer) && buffer.length >= 4 && buffer.readUInt32LE(0) === LOCAL_SIGNATURE;
}

function findEndRecord(buffer) {
	// The end record is 22 bytes plus a comment of up to 65535 bytes
	const stop = Math.max(0, buffer.length - 22 - 0xFFFF);

	for (let offset = buffer.length - 22; offset >= stop; offset--) {
		if (buffer.readUInt32LE(offset) === END_SIGNATURE) {
			return offset;
		}
	}

	throw new ZipError('Not a ZIP archive (no end of central directory record)');
}

/**
 * List the entries of an archive.
 * Returns [{ name, method, compressedSize, size, localOffset, encrypted, directory }].
 */
function listEntries(buffer, { maxEntries = 100000 } = {}) {
	const end = findEndRecord(buffer);
	const count = buffer.readUInt16LE(end + 10);
	const directorySize = buffer.readUInt32LE(end + 12);
	const directoryOffset = buffer.readUInt32LE(end + 16);

	if (count === 0xFFFF || directoryOffset === 0xFFFFFFFF || directorySize === 0xFFFFFFFF) {
		throw new ZipError('ZIP64 archives are not supported; re-create the archive without ZIP64');
	}

	if (count > maxEntries) {
		throw new ZipError(`The archive has ${count} entries (at most ${maxEntries} are accepted)`);
	}

	if (directoryOffset + directorySize > end) {
		throw new ZipError('Corrupt ZIP archive (central directory out of range)');
	}

	const entries = [];
	let offset = directoryOffset;

	for (let index = 0; index < count; index++) {
		if (offset + 46 > end || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
			throw new ZipError('Corrupt ZIP archive (bad central directory entry)');
		}

		const flags = buffer.readUInt16LE(offset + 8);
		const nameLength = buffer.readUInt16LE(offset + 28);
		const extraLength = buffer.readUInt16LE(offset + 30);
		const commentLength = buffer.readUInt16LE(offset + 32);
		const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength);
		const name = (flags & 0x0800 ? nameBytes.toString('utf8') : nameBytes.toString('latin1')).replace(/\\/g, '/');

		entries.push({
			name,
			method: buffer.readUInt16LE(offset + 10),
			compressedSize: buffer.readUInt32LE(offset + 20),
			size: buffer.readUInt32LE(offset + 24),
			localOffset: buffer.readUInt32LE(offset + 42),
			encrypted: Boolean(flags & 0x0001),
			directory: name.endsWith('/')
		});

		offset += 46 + nameLength + extraLength + commentLength;
	}

	return entries;
}

/** Unpack one entry. Throws ZipError for unsupported or corrupt entries. */
function readEntry(buffer, entry, { maxSize = 32 * 1024 * 1024 } = {}) {
	if (entry.encrypted) {
		throw new ZipError('encrypted entries are not supported');
	}

	if (entry.size > maxSize) {
		throw new ZipError(`larger than ${maxSize} bytes`);
	}

	const header = entry.localOffset;

	if (header + 30 > buffer.length || buffer.readUInt32LE(header) !== LOCAL_SIGNATURE) {
		throw new ZipError('corrupt entry (bad local header)');
	}

	const start = header + 30 + buffer.readUInt16LE(header + 26) + buffer.readUInt16LE(header + 28);
	const data = buffer.subarray(start, start + entry.compressedSize);

	if (start + entry.compressedSize > buffer.length) {
		throw new ZipError('corrupt entry (data out of range)');
	}

	let out;

	if (entry.method === 0) {
		out = Buffer.from(data);
	} else if (entry.method === 8) {
		try {
			out = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, entry.size) });
		} catch (error) {
			throw new ZipError(`cannot be decompressed (${error.code || error.message})`);
		}
	} else {
		throw new ZipError(`unsupported compression method ${entry.method}`);
	}

	if (out.length !== entry.size) {
		throw new ZipError('corrupt entry (size mismatch)');
	}

	return out;
}

module.exports = {
	ZipError,
	isZip,
	listEntries,
	readEntry
};
