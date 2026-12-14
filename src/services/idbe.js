// IDBE (icon data) files: parse, verify, build, store, list and mirror them from
// an upstream IDBE server (Nintendo's idbe-wup.cdn.nintendo.net /
// idbe-ctr.cdn.nintendo.net by default; they are still online).
//
// File format (kinnay's wiki, "IDBE Server"; confirmed by Cemu's
// src/Cemu/napi/napi_idbe.cpp, which decrypts and checks these files):
//   0x00  u8     format version (always 0; Cemu rejects anything else)
//   0x01  u8     key type (0-3, selects the AES key below)
//   0x02  ...    AES-128-CBC encrypted icon data (no padding), fixed IV
// Icon data (Wii U big-endian, 3DS little-endian):
//   0x00   32       SHA-256 of the rest of the icon data (0x20..end)
//   0x20   8        title ID
//   0x28   4        title version
//   0x2C   4        unknown
//   0x30   4        unknown
//   0x34   16       unknown
//   0x44   4        unknown
//   0x48   8        unknown
//   0x50   16x0x200 title strings per language: short name (0x80 bytes),
//                   long name (0x100), publisher (0x80), UTF-16 in the file's byte order
//   Wii U: 0x2050 TGA file (0x1002C bytes: 128x128 32-bit), 0x1207C 4 unknown bytes
//   3DS:   0x2050 24x24 RGB565 icon (0x480), 0x24D0 48x48 RGB565 icon (0x1200),
//          SMDH pixel order (8x8 tiles, Morton order inside a tile)
// Unknown fields are kept byte-for-byte when an existing file is edited.
//
// Storage: <titles>/<platform>/idbe/<TITLEID>.idbe and <TITLEID>-<version>.idbe
// (the files on disk are the only source of truth; no database tables).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const tls = require('tls');
const settingsModule = require('../database/settings');
const { PLATFORMS, PLATFORM_IDS, isPlatform, normalizeTitleId, platformForTitleId, categoryForTitleId } = require('../lib/platforms');
const png = require('../lib/png');

// ---- Settings ---------------------------------------------------------------------------

settingsModule.define('idbe.versionFallback', {
	group: 'IDBE (icons)',
	default: true,
	description: 'Answer /icondata/<id>/<TITLEID>-<version>.idbe with <TITLEID>.idbe when no file exists for that version.'
});

settingsModule.define('idbe.proxyUpstream', {
	group: 'IDBE (icons)',
	default: false,
	description: 'When a console asks for an icon that is not on disk, download it from the upstream IDBE server below, keep a copy in titles/<platform>/idbe and serve it.'
});

settingsModule.define('idbe.upstreamWup', {
	group: 'IDBE (icons)',
	default: 'https://idbe-wup.cdn.nintendo.net',
	description: 'Base URL of the upstream Wii U IDBE server (files are fetched from <base>/icondata/<id>/<TITLEID>.idbe). Nintendo\'s server is still online.'
});

settingsModule.define('idbe.upstreamCtr', {
	group: 'IDBE (icons)',
	default: 'https://idbe-ctr.cdn.nintendo.net',
	description: 'Base URL of the upstream 3DS IDBE server (files are fetched from <base>/icondata/<id>/<TITLEID>.idbe). Nintendo\'s server is still online.'
});

settingsModule.define('idbe.upstreamTimeoutSeconds', {
	group: 'IDBE (icons)',
	default: 20,
	description: 'Timeout for one download from the upstream IDBE server, in seconds.'
});

settingsModule.define('idbe.upstreamCaCertificates', {
	group: 'IDBE (icons)',
	default: '',
	description: 'Extra CA certificates trusted for the upstream IDBE servers, on top of the public ones: PEM text, or paths of PEM/DER files separated by commas or new lines (relative paths are resolved against the data directory). Wii U consoles and Cemu check Nintendo\'s IDBE servers against Nintendo\'s own "Nintendo Class 2 CA - G3" certificate, which public trust stores do not contain: if downloads fail with a certificate error, add that CA here (dumped from your own console).'
});

settingsModule.define('idbe.upstreamInsecureTls', {
	group: 'IDBE (icons)',
	default: false,
	description: 'Do NOT verify the TLS certificate of the upstream IDBE servers. Not recommended (prefer adding the CA above); downloaded files are still decrypted and checked against their SHA-256.'
});

settingsModule.define('idbe.userAgent', {
	group: 'IDBE (icons)',
	default: '',
	description: 'User-Agent sent to the upstream IDBE servers. Empty = a generic "SOAP-IDBE-mirror/1.0"; this server never claims to be a console unless you enter a console User-Agent here.'
});

settingsModule.define('idbe.batchConcurrency', {
	group: 'IDBE (icons)',
	default: 3,
	description: 'How many icons a batch download fetches from the upstream server at the same time (1-8).'
});

// ---- Format constants --------------------------------------------------------------------

const FORMAT_VERSION = 0;
const IV = Buffer.from('a46987ae47d82bb4fa8abc0450285fa4', 'hex');
const KEYS = [
	'4ab9a40e146975a84bb1b4f3ecefc47b',
	'90a0bb1e0e864ae87d13a6a03d28c9b8',
	'ffbb57c14e98ec6975b384fcf40786b5',
	'80923799b41f36a6a75fb8b48c95f66f'
].map(hex => Buffer.from(hex, 'hex'));
const KEY_TYPES = [0, 1, 2, 3];

const HEADER_SIZE = 2;
const HASH_SIZE = 0x20;
const OFFSET = {
	titleId: 0x20,
	version: 0x28,
	strings: 0x50
};
// Unknown header fields, shown read-only and preserved on edit
const UNKNOWN_FIELDS = [
	{ key: 'unknown2C', offset: 0x2C, size: 4 },
	{ key: 'unknown30', offset: 0x30, size: 4 },
	{ key: 'unknown34', offset: 0x34, size: 16 },
	{ key: 'unknown44', offset: 0x44, size: 4 },
	{ key: 'unknown48', offset: 0x48, size: 8 }
];
const LANGUAGE_COUNT = 16;
const STRING_SLOT_SIZE = 0x200;
const STRING_FIELDS = [
	{ key: 'shortName', label: 'short name', offset: 0x00, size: 0x80 },
	{ key: 'longName', label: 'long name', offset: 0x80, size: 0x100 },
	{ key: 'publisher', label: 'publisher', offset: 0x180, size: 0x80 }
];

// Language slots (wiki: 16 slots, the first 12 are used)
const LANGUAGES = [
	{ index: 0, code: 'ja', name: 'Japanese' },
	{ index: 1, code: 'en', name: 'English' },
	{ index: 2, code: 'fr', name: 'French' },
	{ index: 3, code: 'de', name: 'German' },
	{ index: 4, code: 'it', name: 'Italian' },
	{ index: 5, code: 'es', name: 'Spanish' },
	{ index: 6, code: 'zh-Hans', name: 'Chinese (simplified)' },
	{ index: 7, code: 'ko', name: 'Korean' },
	{ index: 8, code: 'nl', name: 'Dutch' },
	{ index: 9, code: 'pt', name: 'Portuguese' },
	{ index: 10, code: 'ru', name: 'Russian' },
	{ index: 11, code: 'zh-Hant', name: 'Chinese (traditional)' },
	{ index: 12, code: null, name: 'Unused 12' },
	{ index: 13, code: null, name: 'Unused 13' },
	{ index: 14, code: null, name: 'Unused 14' },
	{ index: 15, code: null, name: 'Unused 15' }
];
const ENGLISH = 1;

const LAYOUTS = {
	wup: {
		littleEndian: false,
		dataSize: 0x12080,
		icon: { offset: 0x2050, size: 0x1002C, width: 128, height: 128 },
		// 4 unknown bytes after the TGA (0x1207C), preserved on edit
		small: null
	},
	ctr: {
		littleEndian: true,
		dataSize: 0x36D0,
		icon: { offset: 0x24D0, size: 0x1200, width: 48, height: 48 },
		small: { offset: 0x2050, size: 0x480, width: 24, height: 24 }
	}
};

const FILE_NAME_PATTERN = /^([0-9A-Fa-f]{16})(?:-(\d{1,10}))?\.idbe$/;
const MAX_VERSION = 0xFFFFFFFF;
const MAX_UPSTREAM_BYTES = 1024 * 1024;
const DEFAULT_USER_AGENT = 'SOAP-IDBE-mirror/1.0';
// Sent on upstream requests; the IDBE router never proxies a request carrying it,
// so a server whose own DNS points the upstream hostnames at itself cannot loop.
const PROXY_LOOP_HEADER = 'x-soap-idbe-mirror';
const NEGATIVE_CACHE_MS = 5 * 60 * 1000;
const MAX_JOBS = 20;

class IdbeError extends Error {
	/**
	 * @param {string} message
	 * @param {number} [status] HTTP status for the admin API (400 invalid input, 404 missing, 502 upstream)
	 * @param {string} [code] machine-readable reason
	 */
	constructor(message, status = 400, code = 'invalid') {
		super(message);
		this.status = status;
		this.code = code;
	}
}

// ---- Crypto ------------------------------------------------------------------------------

function checkKeyType(keyType) {
	if (!KEY_TYPES.includes(keyType)) {
		throw new IdbeError(`Invalid key type ${keyType} (must be 0-3)`);
	}
}

/** Decrypt an .idbe file. Returns { formatVersion, keyType, data } (data = decrypted icon data). */
function decryptFile(file) {
	if (!Buffer.isBuffer(file)) {
		throw new IdbeError('IDBE data must be a Buffer');
	}

	if (file.length < HEADER_SIZE + OFFSET.strings + LANGUAGE_COUNT * STRING_SLOT_SIZE) {
		throw new IdbeError(`File is too small to be an IDBE file (${file.length} bytes)`);
	}

	if ((file.length - HEADER_SIZE) % 16 !== 0) {
		throw new IdbeError(`File size ${file.length} is not 2 + a multiple of 16 bytes, so it is not an IDBE file`);
	}

	if (file[0] !== FORMAT_VERSION) {
		throw new IdbeError(`Unsupported IDBE format version ${file[0]} (expected 0)`);
	}

	const keyType = file[1];
	checkKeyType(keyType);

	const decipher = crypto.createDecipheriv('aes-128-cbc', KEYS[keyType], IV);
	decipher.setAutoPadding(false);

	return {
		formatVersion: file[0],
		keyType,
		data: Buffer.concat([decipher.update(file.subarray(HEADER_SIZE)), decipher.final()])
	};
}

/** Encrypt decrypted icon data into a complete .idbe file. */
function encryptData(data, keyType) {
	checkKeyType(keyType);

	if (data.length % 16 !== 0) {
		throw new IdbeError('Icon data must be a multiple of 16 bytes');
	}

	const cipher = crypto.createCipheriv('aes-128-cbc', KEYS[keyType], IV);
	cipher.setAutoPadding(false);

	return Buffer.concat([Buffer.from([FORMAT_VERSION, keyType]), cipher.update(data), cipher.final()]);
}

function computeHash(data) {
	return crypto.createHash('sha256').update(data.subarray(HASH_SIZE)).digest();
}

function hashMatches(data) {
	return computeHash(data).equals(data.subarray(0, HASH_SIZE));
}

// ---- Platform / layout helpers -------------------------------------------------------------

/** Platform of an .idbe file from its size (exact sizes of Nintendo's files), or null. */
function detectPlatform(file) {
	if (!file) {
		return null;
	}

	return PLATFORM_IDS.find(platform => file.length === HEADER_SIZE + LAYOUTS[platform].dataSize) || null;
}

function layoutFor(platform) {
	const layout = LAYOUTS[platform];

	if (!layout) {
		throw new IdbeError(`Unknown platform ${platform}`);
	}

	return layout;
}

function readTitleId(data, layout) {
	const value = layout.littleEndian ? data.readBigUInt64LE(OFFSET.titleId) : data.readBigUInt64BE(OFFSET.titleId);

	return value.toString(16).toUpperCase().padStart(16, '0');
}

function writeTitleId(data, layout, titleId) {
	const value = BigInt(`0x${titleId}`);

	if (layout.littleEndian) {
		data.writeBigUInt64LE(value, OFFSET.titleId);
	} else {
		data.writeBigUInt64BE(value, OFFSET.titleId);
	}
}

function readVersion(data, layout) {
	return layout.littleEndian ? data.readUInt32LE(OFFSET.version) : data.readUInt32BE(OFFSET.version);
}

function writeVersion(data, layout, version) {
	if (layout.littleEndian) {
		data.writeUInt32LE(version, OFFSET.version);
	} else {
		data.writeUInt32BE(version, OFFSET.version);
	}
}

/** Decode a NUL-terminated UTF-16 string field. */
function readString(data, offset, size, littleEndian) {
	const field = Buffer.from(data.subarray(offset, offset + size));

	if (!littleEndian) {
		field.swap16();
	}

	let end = 0;

	while (end + 1 < field.length && (field[end] || field[end + 1])) {
		end += 2;
	}

	return field.toString('utf16le', 0, end);
}

/** Encode a UTF-16 string field (zero-filled to its size). */
function encodeString(text, size, littleEndian) {
	const field = Buffer.alloc(size);
	const encoded = Buffer.from(text, 'utf16le');

	encoded.copy(field, 0, 0, Math.min(encoded.length, size));

	if (!littleEndian) {
		field.swap16();
	}

	return field;
}

/** Most useful names of a file: English, else the first slot with any text. */
function primaryNames(names) {
	const filled = entry => entry && (entry.shortName || entry.longName || entry.publisher);
	const english = names.find(entry => entry.language === ENGLISH);

	if (filled(english)) {
		return english;
	}

	return names.find(filled) || { language: ENGLISH, shortName: '', longName: '', publisher: '' };
}

/** Single-line title name from a names entry (long names often contain line breaks). */
function displayName(entry) {
	const text = entry.longName || entry.shortName || '';

	return text.replace(/\s+/g, ' ').trim();
}

// ---- Wii U icon: TGA ---------------------------------------------------------------------

// Header of the 128x128 icons: uncompressed true-colour (type 2), 32 bpp, image
// descriptor 0x08 (8 alpha bits, bottom-left origin), then the pixels (BGRA,
// bottom row first) and the 26-byte TGA 2.0 footer: 18 + 0x10000 + 26 = 0x1002C.
// Matches the iconTex.tga files of Wii U titles (e.g. NUSspli's meta/menu/iconTex.tga)
// and the community "metaverify" checker (gist CreeperMario/9b0a5092...).
const TGA_FOOTER = Buffer.concat([Buffer.alloc(8), Buffer.from('TRUEVISION-XFILE.\0', 'latin1')]);

/** Decode an uncompressed or RLE true-colour TGA (24/32 bpp, any origin) to RGBA. */
function decodeTga(buffer) {
	if (!buffer || buffer.length < 18) {
		throw new IdbeError('TGA image is truncated');
	}

	const idLength = buffer[0];
	const colorMapType = buffer[1];
	const imageType = buffer[2];
	const colorMapLength = buffer.readUInt16LE(5);
	const colorMapEntrySize = buffer[7];
	const width = buffer.readUInt16LE(12);
	const height = buffer.readUInt16LE(14);
	const bpp = buffer[16];
	const descriptor = buffer[17];

	if (imageType !== 2 && imageType !== 10) {
		throw new IdbeError(`Unsupported TGA image type ${imageType} (only true-colour images are supported)`);
	}

	if (bpp !== 24 && bpp !== 32) {
		throw new IdbeError(`Unsupported TGA pixel depth ${bpp}`);
	}

	if (!width || !height || width * height > png.MAX_PIXELS) {
		throw new IdbeError(`Invalid TGA dimensions ${width}x${height}`);
	}

	const bytesPerPixel = bpp / 8;
	let offset = 18 + idLength + (colorMapType ? colorMapLength * Math.ceil(colorMapEntrySize / 8) : 0);
	const pixelCount = width * height;
	const pixels = Buffer.alloc(pixelCount * bytesPerPixel);

	if (imageType === 2) {
		if (offset + pixels.length > buffer.length) {
			throw new IdbeError('TGA pixel data is truncated');
		}

		buffer.copy(pixels, 0, offset, offset + pixels.length);
	} else {
		let written = 0;

		while (written < pixelCount) {
			if (offset >= buffer.length) {
				throw new IdbeError('TGA RLE data is truncated');
			}

			const packet = buffer[offset++];
			const count = (packet & 0x7F) + 1;

			if (written + count > pixelCount) {
				throw new IdbeError('TGA RLE data overflows the image');
			}

			if (packet & 0x80) {
				if (offset + bytesPerPixel > buffer.length) {
					throw new IdbeError('TGA RLE data is truncated');
				}

				for (let i = 0; i < count; i++) {
					buffer.copy(pixels, (written + i) * bytesPerPixel, offset, offset + bytesPerPixel);
				}

				offset += bytesPerPixel;
			} else {
				if (offset + count * bytesPerPixel > buffer.length) {
					throw new IdbeError('TGA RLE data is truncated');
				}

				buffer.copy(pixels, written * bytesPerPixel, offset, offset + count * bytesPerPixel);
				offset += count * bytesPerPixel;
			}

			written += count;
		}
	}

	const topToBottom = Boolean(descriptor & 0x20);
	const rightToLeft = Boolean(descriptor & 0x10);
	const data = Buffer.alloc(pixelCount * 4);

	for (let y = 0; y < height; y++) {
		const sourceY = topToBottom ? y : height - 1 - y;

		for (let x = 0; x < width; x++) {
			const sourceX = rightToLeft ? width - 1 - x : x;
			const s = (sourceY * width + sourceX) * bytesPerPixel;
			const d = (y * width + x) * 4;

			data[d] = pixels[s + 2];
			data[d + 1] = pixels[s + 1];
			data[d + 2] = pixels[s];
			data[d + 3] = bytesPerPixel === 4 ? pixels[s + 3] : 255;
		}
	}

	return { width, height, data, bpp, descriptor, imageType };
}

/** Encode an RGBA image as the Wii U icon TGA (32 bpp, bottom-left origin, with footer). */
function encodeTga(image) {
	const { width, height, data } = png.checkImage(image);
	const out = Buffer.alloc(18 + width * height * 4 + TGA_FOOTER.length);

	out[2] = 2; // uncompressed true-colour
	out.writeUInt16LE(width, 12);
	out.writeUInt16LE(height, 14);
	out[16] = 32;
	out[17] = 0x08; // 8 alpha bits, origin bottom-left

	for (let y = 0; y < height; y++) {
		const row = height - 1 - y;

		for (let x = 0; x < width; x++) {
			const s = (row * width + x) * 4;
			const d = 18 + (y * width + x) * 4;

			out[d] = data[s + 2];
			out[d + 1] = data[s + 1];
			out[d + 2] = data[s];
			out[d + 3] = data[s + 3];
		}
	}

	TGA_FOOTER.copy(out, out.length - TGA_FOOTER.length);

	return out;
}

// ---- 3DS icon: tiled RGB565 ----------------------------------------------------------------

// SMDH icon layout (3dbrew "SMDH"; GBATEK "3DS Files - Video Icons (SMDH)"; checked
// against FelixWolf's public 3DS icon generator gist f0f1b47a): 8x8-pixel tiles,
// stored left to right then top to bottom; inside a tile the pixels follow
// Morton (Z) order with x in the even bits and y in the odd bits; every pixel is
// a little-endian RGB565 value (red in bits 15-11).
const MORTON = Array.from({ length: 64 }, (_, index) => {
	let x = 0;
	let y = 0;

	for (let bit = 0; bit < 3; bit++) {
		x |= ((index >> (2 * bit)) & 1) << bit;
		y |= ((index >> (2 * bit + 1)) & 1) << bit;
	}

	return [x, y];
});

function decodeRgb565Tiled(buffer, offset, width, height) {
	const data = Buffer.alloc(width * height * 4);
	const tilesPerRow = width / 8;

	for (let tile = 0; tile < (width / 8) * (height / 8); tile++) {
		const tileX = (tile % tilesPerRow) * 8;
		const tileY = Math.floor(tile / tilesPerRow) * 8;

		for (let index = 0; index < 64; index++) {
			const value = buffer.readUInt16LE(offset + (tile * 64 + index) * 2);
			const [x, y] = MORTON[index];
			const d = ((tileY + y) * width + tileX + x) * 4;
			const r = (value >> 11) & 0x1F;
			const g = (value >> 5) & 0x3F;
			const b = value & 0x1F;

			data[d] = (r << 3) | (r >> 2);
			data[d + 1] = (g << 2) | (g >> 4);
			data[d + 2] = (b << 3) | (b >> 2);
			data[d + 3] = 255;
		}
	}

	return { width, height, data };
}

/** Encode an opaque RGBA image (alpha ignored) into tiled RGB565. */
function encodeRgb565Tiled(image) {
	const { width, height, data } = png.checkImage(image);

	if (width % 8 || height % 8) {
		throw new IdbeError('3DS icon dimensions must be multiples of 8');
	}

	const out = Buffer.alloc(width * height * 2);
	const tilesPerRow = width / 8;

	for (let tile = 0; tile < (width / 8) * (height / 8); tile++) {
		const tileX = (tile % tilesPerRow) * 8;
		const tileY = Math.floor(tile / tilesPerRow) * 8;

		for (let index = 0; index < 64; index++) {
			const [x, y] = MORTON[index];
			const s = ((tileY + y) * width + tileX + x) * 4;
			const r = Math.round((data[s] * 31) / 255);
			const g = Math.round((data[s + 1] * 63) / 255);
			const b = Math.round((data[s + 2] * 31) / 255);

			out.writeUInt16LE((r << 11) | (g << 5) | b, (tile * 64 + index) * 2);
		}
	}

	return out;
}

// ---- Parse -------------------------------------------------------------------------------

/**
 * Decrypt and decode an .idbe file.
 * @param {Buffer} file the complete file (format byte, key type, encrypted data)
 * @param {string} [platform] wup | ctr (detected from the size when omitted)
 * @param {object} [options] { icons: true } decode the icons (and iconPng)
 */
function parseFile(file, platform, { icons = true } = {}) {
	const detected = detectPlatform(file);

	if (platform && detected && detected !== platform) {
		throw new IdbeError(`This is a ${PLATFORMS[detected].name} IDBE file (by its size), not a ${PLATFORMS[platform].name} one`);
	}

	platform = platform || detected;

	if (!platform) {
		throw new IdbeError(`Cannot tell the platform of a ${file ? file.length : 0}-byte file (Wii U files are ${HEADER_SIZE + LAYOUTS.wup.dataSize} bytes, 3DS files ${HEADER_SIZE + LAYOUTS.ctr.dataSize})`);
	}

	const layout = layoutFor(platform);
	const { formatVersion, keyType, data } = decryptFile(file);

	if (data.length < layout.dataSize) {
		throw new IdbeError(`File is too small for a ${PLATFORMS[platform].name} IDBE file (${file.length} bytes, expected ${HEADER_SIZE + layout.dataSize})`);
	}

	const names = LANGUAGES.map(language => {
		const base = OFFSET.strings + language.index * STRING_SLOT_SIZE;
		const entry = { language: language.index, languageCode: language.code, languageName: language.name };

		for (const field of STRING_FIELDS) {
			entry[field.key] = readString(data, base + field.offset, field.size, layout.littleEndian);
		}

		return entry;
	});

	const header = {};

	for (const field of UNKNOWN_FIELDS) {
		header[field.key] = data.toString('hex', field.offset, field.offset + field.size);
	}

	const result = {
		platform,
		formatVersion,
		keyType,
		size: file.length,
		titleId: readTitleId(data, layout),
		version: readVersion(data, layout),
		hash: data.toString('hex', 0, HASH_SIZE),
		hashOk: hashMatches(data),
		header,
		// Bytes after the icon(s): the Wii U's 4 unknown bytes, plus anything a longer file carries
		trailing: data.toString('hex', platform === 'wup' ? layout.icon.offset + layout.icon.size : layout.dataSize),
		names,
		icon: null,
		smallIcon: null,
		iconPng: null,
		iconError: null,
		data
	};

	if (icons) {
		try {
			if (platform === 'wup') {
				const tga = decodeTga(data.subarray(layout.icon.offset, layout.icon.offset + layout.icon.size));
				result.icon = { width: tga.width, height: tga.height, data: tga.data };
				result.tga = { width: tga.width, height: tga.height, bpp: tga.bpp, descriptor: tga.descriptor, imageType: tga.imageType };
			} else {
				result.icon = decodeRgb565Tiled(data, layout.icon.offset, layout.icon.width, layout.icon.height);
				result.smallIcon = decodeRgb565Tiled(data, layout.small.offset, layout.small.width, layout.small.height);
			}

			result.iconPng = png.encodePng(result.icon);
		} catch (error) {
			result.icon = null;
			result.smallIcon = null;
			result.iconError = error.message;
		}
	}

	return result;
}

// ---- Build -------------------------------------------------------------------------------

/** Turn an icon input (PNG Buffer or { width, height, data } RGBA) into an RGBA image. */
function toImage(input, label) {
	if (Buffer.isBuffer(input)) {
		try {
			return png.decodePng(input);
		} catch (error) {
			throw new IdbeError(`${label}: ${error.message}`);
		}
	}

	try {
		return png.checkImage(input);
	} catch (error) {
		throw new IdbeError(`${label}: ${error.message}`);
	}
}

function backgroundColor(value, fallback) {
	if (value === undefined || value === null || value === '') {
		return fallback;
	}

	if (Array.isArray(value) && value.length === 4 && value.every(part => Number.isInteger(part) && part >= 0 && part <= 255)) {
		return value;
	}

	const color = png.parseColor(value);

	if (!color) {
		throw new IdbeError('background must be a colour like #ffffff');
	}

	return color;
}

/** Scale an icon input to width x height (no-op when it already has that size). */
function prepareIcon(input, width, height, { fit = 'fit', background, label = 'icon' }) {
	if (!['fit', 'fill', 'stretch'].includes(fit)) {
		throw new IdbeError('fit must be fit, fill or stretch');
	}

	const image = toImage(input, label);

	if (image.width === width && image.height === height) {
		return image;
	}

	return png.fitImage(image, width, height, { mode: fit, background });
}

/** Flatten an image onto an opaque colour (3DS icons have no alpha channel). */
function flatten(image, color) {
	return png.composite(png.createImage(image.width, image.height, [color[0], color[1], color[2], 255]), image);
}

/**
 * Build a complete .idbe file.
 * @param {string} platform wup | ctr
 * @param {object} options
 * @param {string} [options.titleId] 16 hex digits (required unless options.base has one)
 * @param {number} [options.version] title version stored in the file (default: base's, else 0)
 * @param {number} [options.keyType] 0-3 (default: base's, else 0)
 * @param {Array} [options.names] [{ language: 0-15, shortName, longName, publisher }]; undefined fields keep the base's text
 * @param {Buffer|object} [options.icon] PNG Buffer or RGBA image; any size (scaled to the platform's icon size)
 * @param {Buffer|object} [options.smallIcon] 3DS 24x24 icon (default: derived from options.icon)
 * @param {string} [options.fit] fit | fill | stretch, when the icon is not the platform size
 * @param {string|Array} [options.background] colour behind transparent pixels (3DS default white)
 * @param {Buffer} [options.base] existing .idbe file to edit: every field not given is kept byte-for-byte
 * @returns {Buffer}
 */
function buildFile(platform, options = {}) {
	const layout = layoutFor(platform);
	let data;
	let baseKeyType = 0;
	let baseNames = null;

	if (options.base) {
		const base = parseFile(options.base, platform, { icons: false });
		data = Buffer.from(base.data);
		baseKeyType = base.keyType;
		baseNames = base.names;
	} else {
		// Format inferred: the meaning of 0x2C-0x4F and of the Wii U's 4 bytes after the TGA
		// is unknown; new files leave them zero (edited files keep the original bytes)
		data = Buffer.alloc(layout.dataSize);
	}

	// Title ID
	if (options.titleId !== undefined && options.titleId !== null && options.titleId !== '') {
		const titleId = normalizeTitleId(options.titleId);

		if (!titleId) {
			throw new IdbeError('titleId must be 16 hex digits');
		}

		const owner = platformForTitleId(titleId);

		if (owner && owner !== platform) {
			throw new IdbeError(`Title ${titleId} is a ${PLATFORMS[owner].name} title, not a ${PLATFORMS[platform].name} one`);
		}

		writeTitleId(data, layout, titleId);
	} else if (!options.base) {
		throw new IdbeError('titleId is required');
	}

	// Version
	if (options.version !== undefined && options.version !== null && options.version !== '') {
		const version = Number(options.version);

		if (!Number.isInteger(version) || version < 0 || version > MAX_VERSION) {
			throw new IdbeError('version must be an integer between 0 and 4294967295');
		}

		writeVersion(data, layout, version);
	}

	// Key type
	const keyType = options.keyType === undefined || options.keyType === null || options.keyType === '' ? baseKeyType : Number(options.keyType);
	checkKeyType(keyType);

	// Title strings: only touch fields whose text changes, so editing keeps the
	// original bytes (including anything after the NUL terminator) when unchanged
	for (const entry of options.names || []) {
		const index = Number(entry && entry.language);

		if (!Number.isInteger(index) || index < 0 || index >= LANGUAGE_COUNT) {
			throw new IdbeError('names[].language must be a language slot from 0 to 15');
		}

		const slot = OFFSET.strings + index * STRING_SLOT_SIZE;

		for (const field of STRING_FIELDS) {
			const value = entry[field.key];

			if (value === undefined) {
				continue;
			}

			const text = value === null ? '' : String(value);
			const maxLength = field.size / 2 - 1;

			if (text.length > maxLength) {
				throw new IdbeError(`${LANGUAGES[index].name} ${field.label} is too long (${text.length} characters, at most ${maxLength})`);
			}

			if (text.includes('\0')) {
				throw new IdbeError(`${LANGUAGES[index].name} ${field.label} may not contain NUL characters`);
			}

			if (baseNames && baseNames[index][field.key] === text) {
				continue;
			}

			encodeString(text, field.size, layout.littleEndian).copy(data, slot + field.offset);
		}
	}

	// Icon(s)
	if (options.icon !== undefined && options.icon !== null) {
		const fit = options.fit || 'fit';

		if (platform === 'wup') {
			const background = backgroundColor(options.background, [0, 0, 0, 0]);
			const image = prepareIcon(options.icon, layout.icon.width, layout.icon.height, { fit, background });
			const tga = encodeTga(image);

			if (tga.length !== layout.icon.size) {
				throw new IdbeError('Internal error: TGA has the wrong size');
			}

			tga.copy(data, layout.icon.offset);
		} else {
			const background = backgroundColor(options.background, [255, 255, 255, 255]);
			const large = flatten(prepareIcon(options.icon, layout.icon.width, layout.icon.height, { fit, background }), background);
			const small = options.smallIcon !== undefined && options.smallIcon !== null
				? flatten(prepareIcon(options.smallIcon, layout.small.width, layout.small.height, { fit, background, label: 'smallIcon' }), background)
				: png.resize(large, layout.small.width, layout.small.height, 'box');

			encodeRgb565Tiled(large).copy(data, layout.icon.offset);
			encodeRgb565Tiled(small).copy(data, layout.small.offset);
		}
	} else if (options.smallIcon !== undefined && options.smallIcon !== null && platform === 'ctr') {
		const background = backgroundColor(options.background, [255, 255, 255, 255]);
		const small = flatten(prepareIcon(options.smallIcon, layout.small.width, layout.small.height, { fit: options.fit || 'fit', background, label: 'smallIcon' }), background);
		encodeRgb565Tiled(small).copy(data, layout.small.offset);
	} else if (!options.base && platform === 'wup') {
		// New file without an icon: a fully transparent TGA keeps the file valid
		encodeTga(png.createImage(layout.icon.width, layout.icon.height)).copy(data, layout.icon.offset);
	} else if (!options.base) {
		const white = png.createImage(layout.icon.width, layout.icon.height, [255, 255, 255, 255]);
		encodeRgb565Tiled(white).copy(data, layout.icon.offset);
		encodeRgb565Tiled(png.resize(white, layout.small.width, layout.small.height)).copy(data, layout.small.offset);
	}

	computeHash(data).copy(data, 0);

	return encryptData(data, keyType);
}

/**
 * Check that a file decrypts, its SHA-256 matches and (optionally) it belongs to a title.
 * Returns the parse result (without icons). Throws IdbeError.
 */
function validateFile(file, { platform, titleId } = {}) {
	const parsed = parseFile(file, platform, { icons: false });

	if (!parsed.hashOk) {
		throw new IdbeError('SHA-256 check failed: the file is corrupt or was encrypted with a different key');
	}

	if (platform && parsed.platform !== platform) {
		throw new IdbeError(`This is a ${PLATFORMS[parsed.platform].name} IDBE file, not a ${PLATFORMS[platform].name} one`);
	}

	if (titleId) {
		const expected = normalizeTitleId(titleId);

		if (parsed.titleId !== expected) {
			throw new IdbeError(`The file is for title ${parsed.titleId}, not ${expected}`);
		}
	}

	return parsed;
}

/** The two-hex-digit <id> path segment: (titleId >> 8) & 0xFF. */
function iconDataId(titleId) {
	return normalizeTitleId(titleId).substring(12, 14);
}

/** Path of an icon on an IDBE server: /icondata/<id>/<TITLEID>[-<version>].idbe */
function iconDataPath(titleId, version = null) {
	const id = normalizeTitleId(titleId);

	return `/icondata/${iconDataId(id)}/${id}${version !== null && version !== undefined ? `-${version}` : ''}.idbe`;
}

function checkVersion(version) {
	if (version === null || version === undefined || version === '') {
		return null;
	}

	// Format inferred: versions in IDBE URLs are decimal, like the CDN's tmd.<version>
	const text = String(version);

	if (!/^\d{1,10}$/.test(text) || Number(text) > MAX_VERSION) {
		throw new IdbeError('version must be an integer between 0 and 4294967295');
	}

	return Number(text);
}

// ---- Upstream HTTP -----------------------------------------------------------------------

const TLS_ERRORS = new Set([
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
	'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_REJECTED'
]);

/** Readable message for a network error. */
function describeNetworkError(error, url) {
	const host = (() => {
		try {
			return new URL(url).host;
		} catch {
			return url;
		}
	})();
	const code = error && error.code;

	if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
		return `Could not resolve ${host} (${code})`;
	}

	if (code === 'ECONNREFUSED') {
		return `${host} refused the connection`;
	}

	if (code === 'ECONNRESET') {
		return `${host} closed the connection`;
	}

	if (code === 'ETIMEDOUT' || code === 'IDBE_TIMEOUT') {
		return `${host} did not answer in time`;
	}

	if (TLS_ERRORS.has(code)) {
		return `The TLS certificate of ${host} is not trusted (${code}). Nintendo's IDBE servers use certificates from Nintendo's own CA: add it in the idbe.upstreamCaCertificates setting.`;
	}

	return `Request to ${host} failed: ${error && error.message ? error.message : error}${code ? ` (${code})` : ''}`;
}

/**
 * GET a small file. Uses node:http/https (not fetch) because fetch cannot take
 * extra CA certificates, which Nintendo's IDBE servers need.
 * Resolves { status, headers, body }.
 */
function httpGet(url, { timeoutMs = 20000, ca = null, insecure = false, userAgent = DEFAULT_USER_AGENT, maxBytes = MAX_UPSTREAM_BYTES, redirects = 3 } = {}) {
	return new Promise((resolve, reject) => {
		let target;

		try {
			target = new URL(url);
		} catch {
			reject(new IdbeError(`Invalid upstream URL ${url}`, 502, 'upstream'));
			return;
		}

		const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;

		if (!client) {
			reject(new IdbeError(`Unsupported upstream URL scheme ${target.protocol}`, 502, 'upstream'));
			return;
		}

		const options = {
			method: 'GET',
			headers: {
				'User-Agent': userAgent,
				Accept: '*/*',
				[PROXY_LOOP_HEADER]: '1'
			},
			timeout: timeoutMs
		};

		if (client === https) {
			// Verification stays on unless the operator explicitly disabled it
			options.rejectUnauthorized = !insecure;

			if (ca && ca.length) {
				options.ca = [...tls.rootCertificates, ...ca];
			}
		}

		let settled = false;
		const finish = (error, value) => {
			if (settled) {
				return;
			}

			settled = true;
			clearTimeout(deadline);

			if (error) {
				reject(error);
			} else {
				resolve(value);
			}
		};

		const request = client.request(target, options, response => {
			const status = response.statusCode;

			if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
				response.resume();

				if (redirects <= 0) {
					finish(new IdbeError(`Too many redirects from ${target.host}`, 502, 'upstream'));
					return;
				}

				const next = new URL(response.headers.location, target).toString();

				httpGet(next, { timeoutMs, ca, insecure, userAgent, maxBytes, redirects: redirects - 1 }).then(value => finish(null, value), error => finish(error));
				return;
			}

			const chunks = [];
			let size = 0;

			response.on('data', chunk => {
				size += chunk.length;

				if (size > maxBytes) {
					request.destroy();
					finish(new IdbeError(`${target.host} sent more than ${maxBytes} bytes; that is not an IDBE file`, 502, 'upstream'));
					return;
				}

				chunks.push(chunk);
			});
			response.on('end', () => finish(null, { status, headers: response.headers, body: Buffer.concat(chunks), url: target.toString() }));
			response.on('error', error => finish(new IdbeError(describeNetworkError(error, url), 502, 'network')));
		});

		// Whole-request deadline on top of the socket idle timeout
		const deadline = setTimeout(() => {
			const error = new Error('timeout');
			error.code = 'IDBE_TIMEOUT';
			request.destroy(error);
		}, timeoutMs);

		request.on('timeout', () => {
			const error = new Error('timeout');
			error.code = 'IDBE_TIMEOUT';
			request.destroy(error);
		});
		request.on('error', error => finish(new IdbeError(describeNetworkError(error, url), 502, error.code === 'IDBE_TIMEOUT' ? 'timeout' : 'network')));
		request.end();
	});
}

// ---- Service -----------------------------------------------------------------------------

function create(app) {
	const summaryCache = new Map(); // absolute path -> { mtimeMs, size, summary }
	const inflight = new Map(); // "platform:titleId:version" -> Promise
	const notFoundUntil = new Map(); // upstream URL -> timestamp
	const jobs = new Map();
	let jobCounter = 0;

	const log = (level, message) => {
		if (app.logger && app.logger[level]) {
			app.logger[level](`[IDBE] ${message}`);
		}
	};

	function checkPlatform(platform) {
		if (!isPlatform(platform)) {
			throw new IdbeError(`Unknown platform ${platform}`);
		}

		return platform;
	}

	function checkTitleId(titleId) {
		const id = normalizeTitleId(titleId);

		if (!id) {
			throw new IdbeError('Title ID must be 16 hex digits');
		}

		return id;
	}

	/** Extra CA certificates from the idbe.upstreamCaCertificates setting. */
	function upstreamCa() {
		const value = String(app.settings.get('idbe.upstreamCaCertificates') || '').trim();

		if (!value) {
			return null;
		}

		if (value.includes('-----BEGIN')) {
			return [value];
		}

		return value.split(/[\n,]+/).map(entry => entry.trim()).filter(Boolean).map(entry => {
			const file = path.resolve(app.config.paths.data, entry);
			let content;

			try {
				content = fs.readFileSync(file);
			} catch (error) {
				throw new IdbeError(`Cannot read the CA certificate ${file} (idbe.upstreamCaCertificates): ${error.message}`, 502, 'config');
			}

			if (content.includes('-----BEGIN')) {
				return content.toString('latin1');
			}

			// DER (e.g. CACERT_NINTENDO_CLASS2_CA_G3.der from a console) -> PEM
			try {
				return new crypto.X509Certificate(content).toString();
			} catch (error) {
				throw new IdbeError(`${file} is not a PEM or DER certificate: ${error.message}`, 502, 'config');
			}
		});
	}

	const service = {
		IdbeError,
		LANGUAGES,
		KEY_TYPES,
		LAYOUTS,
		PROXY_LOOP_HEADER,

		// Pure helpers (also exported by the module)
		decrypt: decryptFile,
		encrypt: encryptData,
		computeHash,
		detectPlatform,
		iconDataPath,
		primaryNames,
		displayName,

		/** Absolute path of the IDBE folder of a platform (not created). */
		directory(platform) {
			return app.titles.resolve(`${checkPlatform(platform)}/idbe`);
		},

		fileName(titleId, version = null) {
			const id = checkTitleId(titleId);
			const checked = checkVersion(version);

			return `${id}${checked !== null ? `-${checked}` : ''}.idbe`;
		},

		/** Absolute path of <titles>/<platform>/idbe/<TITLEID>[-<version>].idbe (may not exist). */
		filePath(platform, titleId, version = null) {
			return app.titles.resolve(`${checkPlatform(platform)}/idbe/${service.fileName(titleId, version)}`);
		},

		/** Path of a stored file, or null. With fallback, a versioned lookup falls back to the unversioned file. */
		findFile(platform, titleId, version = null, { fallback = false } = {}) {
			const exact = service.filePath(platform, titleId, version);

			if (isFile(exact)) {
				return exact;
			}

			if (version !== null && version !== undefined && fallback) {
				const latest = service.filePath(platform, titleId, null);

				return isFile(latest) ? latest : null;
			}

			return null;
		},

		/**
		 * Decrypt and decode a file.
		 * Returns { platform, titleId, version, keyType, hashOk, names: [16 x { language, languageCode,
		 * languageName, shortName, longName, publisher }], header, trailing, icon, smallIcon, iconPng, ... }
		 */
		parse(buffer, platform, options) {
			return parseFile(buffer, platform, options);
		},

		/** See buildFile(). */
		build(platform, options) {
			return buildFile(checkPlatform(platform), options);
		},

		validate(buffer, options) {
			return validateFile(buffer, options);
		},

		/** Read a stored file (exact name). Returns a Buffer or null. */
		read(platform, titleId, version = null) {
			const file = service.filePath(platform, titleId, version);

			return isFile(file) ? fs.readFileSync(file) : null;
		},

		/**
		 * Validate and store a file as <TITLEID>[-<version>].idbe (atomically).
		 * Returns { path, file, size, titleId, version }.
		 */
		store(platform, titleId, version, buffer) {
			checkPlatform(platform);
			const id = checkTitleId(titleId);
			const checked = checkVersion(version);

			validateFile(buffer, { platform, titleId: id });

			const target = service.filePath(platform, id, checked);
			fs.mkdirSync(path.dirname(target), { recursive: true });

			const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);

			try {
				fs.writeFileSync(temporary, buffer);
				fs.renameSync(temporary, target);
			} catch (error) {
				fs.rmSync(temporary, { force: true });
				throw error;
			}

			summaryCache.delete(target);

			return { path: target, file: app.titles.relative(target), size: buffer.length, titleId: id, version: checked };
		},

		/** Delete a stored file. Returns true when something was deleted. */
		delete(platform, titleId, version = null) {
			const target = service.filePath(platform, titleId, version);

			if (!isFile(target)) {
				return false;
			}

			fs.unlinkSync(target);
			summaryCache.delete(target);

			return true;
		},

		/** Summary of one stored file (cached by size + mtime). */
		summarize(platform, absolutePath) {
			const stat = fs.statSync(absolutePath);
			const cached = summaryCache.get(absolutePath);

			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
				return cached.summary;
			}

			const match = FILE_NAME_PATTERN.exec(path.basename(absolutePath));
			const summary = {
				platform,
				titleId: match ? match[1].toUpperCase() : null,
				version: match && match[2] !== undefined ? Number(match[2]) : null,
				file: app.titles.relative(absolutePath),
				size: stat.size,
				modifiedAt: Math.round(stat.mtimeMs),
				valid: false,
				error: null,
				hashOk: false,
				keyType: null,
				fileTitleId: null,
				fileVersion: null,
				names: { language: null, shortName: '', longName: '' },
				publisher: ''
			};

			try {
				const parsed = parseFile(fs.readFileSync(absolutePath), platform, { icons: false });
				const primary = primaryNames(parsed.names);

				Object.assign(summary, {
					valid: parsed.hashOk && parsed.titleId === summary.titleId,
					error: !parsed.hashOk ? 'SHA-256 mismatch' : parsed.titleId !== summary.titleId ? `File is for title ${parsed.titleId}` : null,
					hashOk: parsed.hashOk,
					keyType: parsed.keyType,
					fileTitleId: parsed.titleId,
					fileVersion: parsed.version,
					names: { language: primary.language, shortName: primary.shortName, longName: primary.longName },
					publisher: primary.publisher
				});
			} catch (error) {
				summary.error = error.message;
			}

			summaryCache.set(absolutePath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });

			return summary;
		},

		/**
		 * Every stored icon of a platform (or of both when platform is empty).
		 * Returns [{ platform, titleId, version, file, size, names: { shortName, longName }, publisher, valid, ... }]
		 */
		list(platform) {
			const platforms = platform ? [checkPlatform(platform)] : PLATFORM_IDS;
			const items = [];

			for (const id of platforms) {
				let entries = [];

				try {
					entries = fs.readdirSync(service.directory(id), { withFileTypes: true });
				} catch {
					continue;
				}

				for (const entry of entries) {
					if (entry.isFile() && FILE_NAME_PATTERN.test(entry.name)) {
						try {
							items.push(service.summarize(id, path.join(service.directory(id), entry.name)));
						} catch {
							// deleted while listing
						}
					}
				}
			}

			return items.sort((a, b) => a.platform.localeCompare(b.platform)
				|| a.titleId.localeCompare(b.titleId)
				|| (a.version === null ? -1 : b.version === null ? 1 : a.version - b.version));
		},

		/** Upstream base URL of a platform (setting), without a trailing slash. */
		upstreamBase(platform) {
			checkPlatform(platform);
			const value = String(app.settings.get(platform === 'wup' ? 'idbe.upstreamWup' : 'idbe.upstreamCtr') || '').trim().replace(/\/+$/, '');

			if (!/^https?:\/\/[^/\s]+/i.test(value)) {
				throw new IdbeError(`The upstream IDBE URL for ${PLATFORMS[platform].name} is not set to an http(s) URL`, 502, 'config');
			}

			return value;
		},

		upstreamUrl(platform, titleId, version = null) {
			return `${service.upstreamBase(platform)}${iconDataPath(checkTitleId(titleId), checkVersion(version))}`;
		},

		/**
		 * Download a file from the upstream IDBE server and validate it (decrypts,
		 * SHA-256, title ID). Returns { buffer, url, parsed }. Throws IdbeError with
		 * status 404 (code "not-found") when the server has no icon for the title.
		 */
		async fetchUpstream(platform, titleId, version = null) {
			checkPlatform(platform);
			const id = checkTitleId(titleId);
			const url = service.upstreamUrl(platform, id, version);
			const seconds = Number(app.settings.get('idbe.upstreamTimeoutSeconds'));
			const response = await httpGet(url, {
				timeoutMs: Math.max(1, Number.isFinite(seconds) ? seconds : 20) * 1000,
				ca: upstreamCa(),
				insecure: Boolean(app.settings.get('idbe.upstreamInsecureTls')),
				userAgent: String(app.settings.get('idbe.userAgent') || '').trim() || DEFAULT_USER_AGENT
			});

			// Format inferred: CDNs in front of Nintendo's servers answer 403 or 404 for
			// files they do not have, so both mean "no icon for this title"
			if ([403, 404, 410].includes(response.status)) {
				throw new IdbeError(`${url} answered ${response.status}: no icon for ${id}`, 404, 'not-found');
			}

			if (response.status !== 200) {
				throw new IdbeError(`${url} answered HTTP ${response.status}`, 502, 'upstream');
			}

			let parsed;

			try {
				parsed = validateFile(response.body, { platform, titleId: id });
			} catch (error) {
				throw new IdbeError(`${url} did not return a valid IDBE file: ${error.message}`, 502, 'invalid-upstream');
			}

			return { buffer: response.body, url, parsed };
		},

		/**
		 * Fetch an icon from the upstream server and store it (contract shared with other areas).
		 * Returns { path, file, size, url, titleId, version, names, publisher }.
		 */
		async mirror(platform, titleId, version = null) {
			const id = checkTitleId(titleId);
			const checked = checkVersion(version);
			const { buffer, url, parsed } = await service.fetchUpstream(platform, id, checked);
			const stored = service.store(platform, id, checked, buffer);
			const primary = primaryNames(parsed.names);

			notFoundUntil.delete(url);
			log('info', `Downloaded ${platform} ${id}${checked !== null ? ` v${checked}` : ''} from ${url} (${displayName(primary) || 'no name'})`);

			return { ...stored, url, names: { shortName: primary.shortName, longName: primary.longName }, publisher: primary.publisher };
		},

		/**
		 * Used by the IDBE router when a file is missing and idbe.proxyUpstream is on:
		 * one download per file at a time, and "not found" answers are remembered for a few minutes.
		 * Resolves the stored path, or null when the upstream server has no such file.
		 */
		async ensureFromUpstream(platform, titleId, version = null) {
			const key = `${platform}:${titleId}:${version === null ? '' : version}`;

			if (inflight.has(key)) {
				return inflight.get(key);
			}

			const url = service.upstreamUrl(platform, titleId, version);

			if ((notFoundUntil.get(url) || 0) > Date.now()) {
				return null;
			}

			const promise = service.mirror(platform, titleId, version)
				.then(result => result.path)
				.catch(error => {
					if (error.code === 'not-found') {
						notFoundUntil.set(url, Date.now() + NEGATIVE_CACHE_MS);
						return null;
					}

					throw error;
				})
				.finally(() => inflight.delete(key));

			inflight.set(key, promise);

			return promise;
		},

		/**
		 * Copy the names of a stored icon into the titles table (name + publisher):
		 * English, else the first language with any text.
		 * @param {object} [options] { version, overwrite = true (false: only fill empty columns) }
		 * Returns { platform, titleId, name, publisher, created, changed }.
		 */
		applyNamesToTitleDb(platform, titleId, { version = null, overwrite = true } = {}) {
			checkPlatform(platform);
			const id = checkTitleId(titleId);
			const file = service.findFile(platform, id, version, { fallback: true }) || newestVersionedFile(platform, id);

			if (!file) {
				throw new IdbeError(`No icon stored for ${id}`, 404, 'not-found');
			}

			const parsed = parseFile(fs.readFileSync(file), platform, { icons: false });
			const primary = primaryNames(parsed.names);
			const name = displayName(primary) || null;
			const publisher = (primary.publisher || '').replace(/\s+/g, ' ').trim() || null;
			const category = categoryForTitleId(platform, id);

			// Let the title database service (titles/CDN area) create the row from the title
			// folder first, when both exist; otherwise a minimal row is inserted below
			const titleDb = app.services.titleDb;

			if (titleDb && typeof titleDb.upsertFromDisk === 'function' && !getTitleRow(platform, id) && app.titles.findTitleDir(platform, id)) {
				try {
					titleDb.upsertFromDisk(platform, id);
				} catch (error) {
					log('warn', `titleDb.upsertFromDisk(${platform}, ${id}) failed: ${error.message}`);
				}
			}

			const row = getTitleRow(platform, id);
			const now = Date.now();

			if (!row) {
				app.db.run(`INSERT INTO titles (platform, title_id, category, name, publisher, created_at, updated_at)
					VALUES (:platform, :titleId, :category, :name, :publisher, :now, :now)`, { platform, titleId: id, category, name, publisher, now });

				return { platform, titleId: id, name, publisher, created: true, changed: true };
			}

			const nextName = overwrite || !row.name ? (name || row.name) : row.name;
			const nextPublisher = overwrite || !row.publisher ? (publisher || row.publisher) : row.publisher;
			const changed = nextName !== row.name || nextPublisher !== row.publisher;

			if (changed) {
				app.db.run('UPDATE titles SET name = :name, publisher = :publisher, updated_at = :now WHERE id = :id', { name: nextName, publisher: nextPublisher, now, id: row.id });
			}

			return { platform, titleId: id, name: nextName, publisher: nextPublisher, created: false, changed };
		},

		/**
		 * Titles whose icons a batch "every title" download fetches: the title database
		 * plus the title folders on disk. Updates and DLC map to their base title; system titles are skipped.
		 */
		titlesForBatch(platform = null) {
			const seen = new Set();
			const out = [];
			const add = (titlePlatform, titleId) => {
				const id = normalizeTitleId(titleId);

				if (!id || !isPlatform(titlePlatform) || (platform && titlePlatform !== platform)) {
					return;
				}

				const category = categoryForTitleId(titlePlatform, id);

				if (!category || category === 'system') {
					return;
				}

				// Updates (000x000E) and DLC (000x000C) share the base application's icon
				const target = category === 'patch' || category === 'aoc' ? `${id.substring(0, 4)}0000${id.substring(8)}` : id;
				const key = `${titlePlatform}:${target}`;

				if (!seen.has(key)) {
					seen.add(key);
					out.push({ platform: titlePlatform, titleId: target });
				}
			};

			try {
				for (const row of app.db.all('SELECT platform, title_id FROM titles ORDER BY platform, title_id')) {
					add(row.platform, row.title_id);
				}
			} catch (error) {
				log('warn', `Could not read the titles table: ${error.message}`);
			}

			for (const entry of app.titles.listTitleDirs()) {
				add(entry.platform, entry.titleId);
			}

			return out;
		},

		/**
		 * Start a background download of many icons.
		 * @param {object} options
		 * @param {string} [options.platform] limit to one platform
		 * @param {Array} [options.titleIds] title IDs (platform from options.platform or the title ID); or
		 * @param {boolean} [options.all] every title in the title database / on disk
		 * @param {boolean} [options.skipExisting] skip titles that already have an icon (default true)
		 * @param {boolean} [options.applyNames] fill empty names/publishers in the title database
		 * Returns the job (see getJob).
		 */
		startBatch({ platform = null, titleIds = null, all = false, skipExisting = true, applyNames = false } = {}) {
			if (platform) {
				checkPlatform(platform);
			}

			if ([...jobs.values()].some(job => job.status === 'running')) {
				throw new IdbeError('A batch download is already running; wait for it or cancel it first', 409, 'busy');
			}

			let targets;

			if (all) {
				targets = service.titlesForBatch(platform);
			} else {
				if (!Array.isArray(titleIds) || !titleIds.length) {
					throw new IdbeError('Give at least one title ID');
				}

				if (titleIds.length > 10000) {
					throw new IdbeError('At most 10000 title IDs per batch');
				}

				const seen = new Set();
				const invalid = [];
				targets = [];

				for (const raw of titleIds) {
					const id = normalizeTitleId(raw);
					const titlePlatform = id ? (platform || platformForTitleId(id)) : null;

					if (!id || !titlePlatform) {
						invalid.push(String(raw));
						continue;
					}

					if (!seen.has(`${titlePlatform}:${id}`)) {
						seen.add(`${titlePlatform}:${id}`);
						targets.push({ platform: titlePlatform, titleId: id });
					}
				}

				if (invalid.length) {
					throw new IdbeError(`Invalid title ID(s) or unknown platform: ${invalid.slice(0, 10).join(', ')}${invalid.length > 10 ? '…' : ''}`);
				}
			}

			if (!targets.length) {
				throw new IdbeError('There are no titles to fetch icons for');
			}

			const job = {
				id: String(++jobCounter),
				status: 'running',
				options: { platform, all: Boolean(all), skipExisting: Boolean(skipExisting), applyNames: Boolean(applyNames) },
				total: targets.length,
				completed: 0,
				counts: { ok: 0, notFound: 0, failed: 0, skipped: 0 },
				startedAt: Date.now(),
				finishedAt: null,
				cancelled: false,
				results: []
			};

			jobs.set(job.id, job);

			// Forget old finished jobs
			for (const [id, old] of jobs) {
				if (jobs.size <= MAX_JOBS) {
					break;
				}

				if (old.status !== 'running') {
					jobs.delete(id);
				}
			}

			runBatch(job, targets).catch(error => {
				log('error', `Batch ${job.id} failed: ${error.stack || error.message}`);
				job.status = 'failed';
				job.error = error.message;
				job.finishedAt = Date.now();
			});

			log('info', `Batch ${job.id}: fetching ${targets.length} icon(s) from the upstream servers`);

			return service.getJob(job.id);
		},

		/** A batch job: { id, status, total, completed, counts, results: [{ platform, titleId, status, message, size, name }] }. */
		getJob(id) {
			const job = jobs.get(String(id));

			if (!job) {
				return null;
			}

			return {
				id: job.id,
				status: job.status,
				options: job.options,
				total: job.total,
				completed: job.completed,
				counts: { ...job.counts },
				progress: job.total ? job.completed / job.total : 1,
				startedAt: job.startedAt,
				finishedAt: job.finishedAt,
				error: job.error || null,
				results: job.results.slice()
			};
		},

		listJobs() {
			return [...jobs.keys()].reverse().map(id => {
				const job = service.getJob(id);
				delete job.results;
				return job;
			});
		},

		cancelJob(id) {
			const job = jobs.get(String(id));

			if (!job) {
				return null;
			}

			if (job.status === 'running') {
				job.cancelled = true;
			}

			return service.getJob(id);
		},

		/** Wait for a job to finish (tests and scripts). */
		async waitForJob(id, timeoutMs = 30000) {
			const started = Date.now();

			while (Date.now() - started < timeoutMs) {
				const job = jobs.get(String(id));

				if (!job || job.status !== 'running') {
					return service.getJob(id);
				}

				await new Promise(resolve => setTimeout(resolve, 20));
			}

			throw new Error(`Job ${id} did not finish in ${timeoutMs} ms`);
		}
	};

	function getTitleRow(platform, titleId) {
		return app.db.get('SELECT id, name, publisher FROM titles WHERE platform = :platform AND title_id = :titleId COLLATE NOCASE', { platform, titleId });
	}

	/** Highest-version <TITLEID>-<version>.idbe of a title, or null. */
	function newestVersionedFile(platform, titleId) {
		let best = null;

		try {
			for (const entry of fs.readdirSync(service.directory(platform))) {
				const match = FILE_NAME_PATTERN.exec(entry);

				if (match && match[1].toUpperCase() === titleId && match[2] !== undefined && (!best || Number(match[2]) > best.version)) {
					best = { version: Number(match[2]), path: path.join(service.directory(platform), entry) };
				}
			}
		} catch {
			return null;
		}

		return best ? best.path : null;
	}

	async function runBatch(job, targets) {
		const configured = Number(app.settings.get('idbe.batchConcurrency'));
		const concurrency = Math.min(8, Math.max(1, Number.isInteger(configured) ? configured : 3));
		let next = 0;

		const worker = async () => {
			while (!job.cancelled && next < targets.length) {
				const target = targets[next++];
				const result = { platform: target.platform, titleId: target.titleId, status: 'ok', message: null, size: null, name: null };

				try {
					if (job.options.skipExisting && service.findFile(target.platform, target.titleId, null)) {
						result.status = 'skipped';
						result.message = 'Already stored';
						job.counts.skipped++;
					} else {
						const stored = await service.mirror(target.platform, target.titleId, null);
						result.size = stored.size;
						result.name = displayName(stored.names) || null;
						job.counts.ok++;

						if (job.options.applyNames) {
							try {
								const applied = service.applyNamesToTitleDb(target.platform, target.titleId, { overwrite: false });
								result.message = applied.changed ? 'Names added to the title database' : null;
							} catch (error) {
								result.message = `Stored, but the names could not be applied: ${error.message}`;
							}
						}
					}
				} catch (error) {
					result.status = error.code === 'not-found' ? 'not-found' : 'error';
					result.message = error.message;

					if (result.status === 'not-found') {
						job.counts.notFound++;
					} else {
						job.counts.failed++;
					}
				}

				job.results.push(result);
				job.completed++;
			}
		};

		await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));

		job.status = job.cancelled ? 'cancelled' : 'done';
		job.finishedAt = Date.now();
		log('info', `Batch ${job.id} ${job.status}: ${job.counts.ok} downloaded, ${job.counts.notFound} not found, ${job.counts.failed} failed, ${job.counts.skipped} skipped`);
	}

	return service;
}

function isFile(file) {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

module.exports = {
	create,
	IdbeError,
	LANGUAGES,
	KEY_TYPES,
	LAYOUTS,
	FILE_NAME_PATTERN,
	PROXY_LOOP_HEADER,
	decryptFile,
	encryptData,
	computeHash,
	hashMatches,
	detectPlatform,
	parseFile,
	buildFile,
	validateFile,
	decodeTga,
	encodeTga,
	decodeRgb565Tiled,
	encodeRgb565Tiled,
	iconDataId,
	iconDataPath,
	checkVersion,
	primaryNames,
	displayName,
	httpGet
};
