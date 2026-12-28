// IDBE (icon data): file format (crypto, SHA-256, layout, TGA / tiled RGB565
// icons), build -> parse round trips, the editor's RGBA build path and
// preservation of unknown bytes, the console-facing /icondata server
// (versions, fallback, upstream proxy against a local mock server), single and
// batch downloads, the admin API and the PNG library.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { startTestApp } = require('./helpers');
const png = require('../src/lib/png');
const idbeModule = require('../src/services/idbe');

const WUP_TITLE = '0005000010137D00';
const WUP_TITLE_2 = '0005000010101A00';
const CTR_TITLE = '0004000000055D00';
const WUP_HOST = 'idbe-wup.cdn.nintendo.net';
const CTR_HOST = 'idbe-ctr.cdn.nintendo.net';
const WUP_FILE_SIZE = 0x12082;
const CTR_FILE_SIZE = 0x36D2;

// ---- Local helpers --------------------------------------------------------------------

/** Deterministic RGBA test image. */
function gradient(width, height, alpha = 255) {
	const image = png.createImage(width, height);

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const o = (y * width + x) * 4;
			image.data[o] = Math.round((x * 255) / Math.max(1, width - 1));
			image.data[o + 1] = Math.round((y * 255) / Math.max(1, height - 1));
			image.data[o + 2] = (x * 7 + y * 13) & 0xFF;
			image.data[o + 3] = alpha;
		}
	}

	return image;
}

function englishNames(shortName = 'Test Game', longName = 'Test Game\nDeluxe', publisher = 'Test Publisher') {
	return [{ language: 1, shortName, longName, publisher }];
}

function buildIdbe(platform, options = {}) {
	return idbeModule.buildFile(platform, {
		titleId: platform === 'wup' ? WUP_TITLE : CTR_TITLE,
		version: 0,
		names: englishNames(),
		icon: gradient(platform === 'wup' ? 128 : 48, platform === 'wup' ? 128 : 48),
		...options
	});
}

/** Store a file through the service (bypasses the API). */
function storeIdbe(t, platform, titleId, version = null, options = {}) {
	const file = buildIdbe(platform, { titleId, ...options });
	t.app.services.idbe.store(platform, titleId, version, file);

	return file;
}

/** Re-encrypt modified decrypted data with a correct hash. */
function reseal(data, keyType) {
	const copy = Buffer.from(data);
	idbeModule.computeHash(copy).copy(copy, 0);

	return idbeModule.encryptData(copy, keyType);
}

/** Local HTTP server standing in for Nintendo's IDBE server. */
async function startMockUpstream(handler) {
	const requests = [];
	const state = { handler };
	const server = http.createServer((request, response) => {
		requests.push({ url: request.url, headers: request.headers });
		state.handler(request, response);
	});

	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

	return {
		url: `http://127.0.0.1:${server.address().port}`,
		requests,
		setHandler(next) {
			state.handler = next;
		},
		close: () => new Promise(resolve => {
			server.closeAllConnections();
			server.close(resolve);
		})
	};
}

/** Mock that serves a map of "/icondata/..." paths to buffers (404 for the rest). */
function serveFiles(files, { delayMs = 0 } = {}) {
	return (request, response) => {
		setTimeout(() => {
			const body = files[request.url];

			if (!body) {
				response.writeHead(404, { 'Content-Type': 'text/plain' });
				response.end('not found');
				return;
			}

			response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
			response.end(body);
		}, delayMs);
	};
}

/**
 * Request /icondata/... like a console (node:http, because fetch() replaces the Host header).
 * Resolves { status, headers: Map-like with get(), body }.
 */
function getIcon(t, file, { host = WUP_HOST, method = 'GET', id = '7D', headers = {} } = {}) {
	return new Promise((resolve, reject) => {
		const request = http.request({
			host: '127.0.0.1',
			port: t.server.address().port,
			path: `/icondata/${id}/${file}`,
			method,
			headers: { Host: host, ...headers }
		}, response => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => resolve({
				status: response.statusCode,
				headers: { get: name => response.headers[name.toLowerCase()] },
				body: Buffer.concat(chunks)
			}));
		});

		request.on('error', reject);
		request.end();
	});
}

/** Minimal PNG writer for arbitrary colour types (rows given unfiltered). */
function makePng({ width, height, colorType, bitDepth = 8, rows, palette, trns, interlace = 0 }) {
	const chunk = (type, data) => {
		const out = Buffer.alloc(12 + data.length);
		out.writeUInt32BE(data.length, 0);
		out.write(type, 4, 'latin1');
		data.copy(out, 8);
		out.writeUInt32BE(png.crc32(out, 4, 8 + data.length), 8 + data.length);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = bitDepth;
	header[9] = colorType;
	header[12] = interlace;
	const raw = Buffer.concat(rows.map(row => Buffer.concat([Buffer.from([0]), Buffer.from(row)])));

	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
		chunk('IHDR', header),
		palette ? chunk('PLTE', Buffer.from(palette)) : Buffer.alloc(0),
		trns ? chunk('tRNS', Buffer.from(trns)) : Buffer.alloc(0),
		chunk('IDAT', zlib.deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0))
	]);
}

async function waitFor(fn, timeoutMs = 10000) {
	const started = Date.now();

	while (Date.now() - started < timeoutMs) {
		const value = await fn();

		if (value) {
			return value;
		}

		await new Promise(resolve => setTimeout(resolve, 15));
	}

	throw new Error('Timed out waiting');
}

// ---- PNG library ------------------------------------------------------------------------

test('PNG: RGBA encode -> decode round trip, CRC and signature', () => {
	const image = gradient(37, 21, 200);
	image.data[3] = 0;
	const encoded = png.encodePng(image);

	assert.ok(png.isPng(encoded));
	const decoded = png.decodePng(encoded);
	assert.equal(decoded.width, 37);
	assert.equal(decoded.height, 21);
	assert.ok(decoded.data.equals(image.data));

	// CRC of the IEND chunk is the well-known AE426082
	assert.equal(encoded.subarray(encoded.length - 4).toString('hex'), 'ae426082');

	const corrupt = Buffer.from(encoded);
	corrupt[20] ^= 0xFF; // inside IHDR
	assert.throws(() => png.decodePng(corrupt), /bad CRC/);
	assert.throws(() => png.decodePng(Buffer.from('GIF89a')), /Not a PNG/);
});

test('PNG: decodes greyscale, RGB, palette (+tRNS), grey+alpha, 16-bit and 1-bit images', () => {
	const grey = png.decodePng(makePng({ width: 2, height: 1, colorType: 0, rows: [[0, 255]] }));
	assert.deepEqual([...grey.data], [0, 0, 0, 255, 255, 255, 255, 255]);

	const rgb = png.decodePng(makePng({ width: 1, height: 2, colorType: 2, rows: [[1, 2, 3], [4, 5, 6]] }));
	assert.deepEqual([...rgb.data], [1, 2, 3, 255, 4, 5, 6, 255]);

	const palette = png.decodePng(makePng({ width: 3, height: 1, colorType: 3, rows: [[0, 1, 2]], palette: [10, 20, 30, 40, 50, 60, 70, 80, 90], trns: [0, 128] }));
	assert.deepEqual([...palette.data], [10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 255]);

	const greyAlpha = png.decodePng(makePng({ width: 1, height: 1, colorType: 4, rows: [[77, 33]] }));
	assert.deepEqual([...greyAlpha.data], [77, 77, 77, 33]);

	const deep = png.decodePng(makePng({ width: 1, height: 1, colorType: 6, bitDepth: 16, rows: [[0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC, 0xDE, 0xF0]] }));
	assert.deepEqual([...deep.data], [0x12, 0x56, 0x9A, 0xDE]);

	const bits = png.decodePng(makePng({ width: 8, height: 1, colorType: 0, bitDepth: 1, rows: [[0b10100000]] }));
	assert.deepEqual([...bits.data.subarray(0, 12)], [255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);

	assert.throws(() => png.decodePng(makePng({ width: 1, height: 1, colorType: 2, rows: [[1, 2, 3]], interlace: 1 })), /Interlaced/);
	assert.throws(() => png.decodePng(makePng({ width: 1, height: 1, colorType: 2, bitDepth: 4, rows: [[1]] })), /bit depth/);
});

test('PNG: box/nearest resize, fit (letterbox) and fill (centre-crop)', () => {
	const checker = png.createImage(2, 2);
	checker.data.set([255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 255]);

	const box = png.resize(checker, 1, 1, 'box');
	assert.deepEqual([...box.data], [128, 0, 128, 255]);

	const nearest = png.resize(checker, 4, 4, 'nearest');
	assert.deepEqual([...nearest.data.subarray(0, 8)], [255, 0, 0, 255, 255, 0, 0, 255]);

	const wide = png.createImage(20, 10, [0, 255, 0, 255]);
	const fit = png.fitImage(wide, 8, 8, { mode: 'fit', background: [0, 0, 0, 255] });
	assert.deepEqual([...fit.data.subarray(0, 4)], [0, 0, 0, 255], 'letterbox top row is background');
	assert.deepEqual([...fit.data.subarray((4 * 8 + 4) * 4, (4 * 8 + 4) * 4 + 4)], [0, 255, 0, 255]);

	const fill = png.fitImage(wide, 8, 8, { mode: 'fill' });
	assert.deepEqual([...fill.data.subarray(0, 4)], [0, 255, 0, 255], 'fill covers the whole area');

	assert.deepEqual(png.parseColor('#ff8000'), [255, 128, 0, 255]);
	assert.equal(png.parseColor('red'), null);
});

// ---- File format ------------------------------------------------------------------------

test('IDBE: build -> parse round trip for both platforms (names, version, icons)', () => {
	const names = [
		{ language: 0, shortName: 'テスト', longName: 'テストゲーム', publisher: '任天堂' },
		{ language: 1, shortName: 'Test', longName: 'Test Game\nSecond line', publisher: 'Nintendo' },
		{ language: 11, shortName: '測試', longName: '測試遊戲', publisher: '任天堂' }
	];

	const wupIcon = gradient(128, 128, 180);
	const wup = idbeModule.buildFile('wup', { titleId: WUP_TITLE, version: 48, keyType: 2, names, icon: wupIcon });
	assert.equal(wup.length, WUP_FILE_SIZE);
	assert.equal(idbeModule.detectPlatform(wup), 'wup');

	const parsedWup = idbeModule.parseFile(wup);
	assert.equal(parsedWup.platform, 'wup');
	assert.equal(parsedWup.titleId, WUP_TITLE);
	assert.equal(parsedWup.version, 48);
	assert.equal(parsedWup.keyType, 2);
	assert.equal(parsedWup.hashOk, true);
	assert.equal(parsedWup.names.length, 16);
	assert.equal(parsedWup.names[0].shortName, 'テスト');
	assert.equal(parsedWup.names[1].longName, 'Test Game\nSecond line');
	assert.equal(parsedWup.names[1].languageName, 'English');
	assert.equal(parsedWup.names[11].publisher, '任天堂');
	assert.equal(parsedWup.names[5].shortName, '');
	assert.equal(parsedWup.icon.width, 128);
	assert.equal(parsedWup.icon.height, 128);
	assert.ok(parsedWup.icon.data.equals(wupIcon.data), 'Wii U icons are lossless 32-bit TGA');
	assert.equal(parsedWup.smallIcon, null);
	assert.deepEqual(png.decodePng(parsedWup.iconPng).data, wupIcon.data);
	assert.equal(parsedWup.tga.descriptor, 0x08);

	const ctrIcon = gradient(48, 48);
	const ctr = idbeModule.buildFile('ctr', { titleId: CTR_TITLE, version: 1040, keyType: 1, names, icon: ctrIcon });
	assert.equal(ctr.length, CTR_FILE_SIZE);
	assert.equal(idbeModule.detectPlatform(ctr), 'ctr');

	const parsedCtr = idbeModule.parseFile(ctr);
	assert.equal(parsedCtr.platform, 'ctr');
	assert.equal(parsedCtr.titleId, CTR_TITLE);
	assert.equal(parsedCtr.version, 1040);
	assert.equal(parsedCtr.names[1].publisher, 'Nintendo');
	assert.equal(parsedCtr.icon.width, 48);
	assert.equal(parsedCtr.smallIcon.width, 24);
	assert.equal(parsedCtr.smallIcon.height, 24);

	// RGB565: within quantisation error of the source
	for (let i = 0; i < ctrIcon.data.length; i += 4) {
		assert.ok(Math.abs(parsedCtr.icon.data[i] - ctrIcon.data[i]) <= 4, 'red');
		assert.ok(Math.abs(parsedCtr.icon.data[i + 1] - ctrIcon.data[i + 1]) <= 2, 'green');
		assert.ok(Math.abs(parsedCtr.icon.data[i + 2] - ctrIcon.data[i + 2]) <= 4, 'blue');
		assert.equal(parsedCtr.icon.data[i + 3], 255);
	}
});

test('IDBE: byte layout (endianness, strings, TGA header/footer, 3DS tile order)', () => {
	const wup = idbeModule.decryptFile(buildIdbe('wup', { version: 0x01020304 })).data;

	// Title ID and version big-endian at 0x20 / 0x28
	assert.equal(wup.toString('hex', 0x20, 0x28), WUP_TITLE.toLowerCase());
	assert.equal(wup.toString('hex', 0x28, 0x2C), '01020304');
	// English short name, UTF-16BE at 0x50 + 0x200
	assert.equal(wup.toString('hex', 0x250, 0x254), '00540065');
	// Long name at +0x80, publisher at +0x180
	assert.equal(wup.toString('hex', 0x250 + 0x80, 0x250 + 0x84), '00540065');
	assert.equal(wup.toString('hex', 0x250 + 0x180, 0x250 + 0x184), '00540065');
	// TGA at 0x2050: type 2, 128x128, 32 bpp, bottom-left origin with 8 alpha bits
	assert.equal(wup.toString('hex', 0x2050, 0x2050 + 18), '000002000000000000000000800080002008');
	assert.equal(wup.toString('latin1', 0x2050 + 0x1002C - 18, 0x2050 + 0x1002C), 'TRUEVISION-XFILE.\0');
	assert.equal(wup.length, 0x12080);

	const ctr = idbeModule.decryptFile(buildIdbe('ctr', { version: 0x01020304 })).data;

	// Little-endian on the 3DS
	assert.equal(ctr.toString('hex', 0x20, 0x28), Buffer.from(CTR_TITLE, 'hex').reverse().toString('hex'));
	assert.equal(ctr.toString('hex', 0x28, 0x2C), '04030201');
	assert.equal(ctr.toString('hex', 0x250, 0x254), '54006500');
	assert.equal(ctr.length, 0x36D0);

	// Tiled RGB565 (SMDH order): pixel (1,0) is the 2nd value of tile 0, (0,1) the 3rd,
	// (2,0) the 5th, (8,0) the first value of tile 1 and (0,8) the first of tile 6
	const icon = png.createImage(48, 48, [0, 0, 0, 255]);
	const put = (x, y, rgb) => icon.data.set([...rgb, 255], (y * 48 + x) * 4);
	put(1, 0, [255, 0, 0]);
	put(0, 1, [0, 255, 0]);
	put(2, 0, [0, 0, 255]);
	put(8, 0, [255, 255, 255]);
	put(0, 8, [255, 0, 0]);
	const tiled = idbeModule.decryptFile(buildIdbe('ctr', { icon })).data;
	const large = 0x24D0;

	assert.equal(tiled.readUInt16LE(large + 1 * 2), 0xF800);
	assert.equal(tiled.readUInt16LE(large + 2 * 2), 0x07E0);
	assert.equal(tiled.readUInt16LE(large + 4 * 2), 0x001F);
	assert.equal(tiled.readUInt16LE(large + 64 * 2), 0xFFFF);
	assert.equal(tiled.readUInt16LE(large + 6 * 64 * 2), 0xF800);
	assert.equal(tiled.readUInt16LE(large), 0x0000);
});

test('IDBE: encryption with every key type; wrong key and SHA-256 failures are detected', () => {
	const ciphertexts = new Set();

	for (const keyType of [0, 1, 2, 3]) {
		const file = buildIdbe('wup', { keyType });

		assert.equal(file[0], 0, 'format version');
		assert.equal(file[1], keyType);
		ciphertexts.add(file.subarray(2, 64).toString('hex'));

		const { data } = idbeModule.decryptFile(file);
		assert.ok(idbeModule.hashMatches(data));

		// Claiming another key type decrypts to garbage: the hash check catches it
		const wrongKey = Buffer.from(file);
		wrongKey[1] = (keyType + 1) % 4;
		assert.equal(idbeModule.parseFile(wrongKey, 'wup', { icons: false }).hashOk, false);
	}

	assert.equal(ciphertexts.size, 4, 'each key type encrypts differently');

	const file = buildIdbe('ctr');
	const tampered = Buffer.from(file);
	tampered[0x1000] ^= 0x01;
	assert.equal(idbeModule.parseFile(tampered, 'ctr', { icons: false }).hashOk, false);
	assert.throws(() => idbeModule.validateFile(tampered, { platform: 'ctr' }), /SHA-256/);
	assert.throws(() => idbeModule.validateFile(file, { platform: 'ctr', titleId: '0004000000099900' }), /not 0004000000099900/);
	assert.throws(() => idbeModule.validateFile(file, { platform: 'wup' }), /3DS IDBE file/);

	const badVersion = Buffer.from(file);
	badVersion[0] = 1;
	assert.throws(() => idbeModule.decryptFile(badVersion), /format version/);

	const badKey = Buffer.from(file);
	badKey[1] = 4;
	assert.throws(() => idbeModule.decryptFile(badKey), /key type/);
	assert.throws(() => idbeModule.decryptFile(file.subarray(0, file.length - 3)), /multiple of 16/);
});

test('IDBE: editing an existing file keeps unknown fields and untouched bytes byte-for-byte', () => {
	const original = buildIdbe('wup', { keyType: 3 });
	const { data } = idbeModule.decryptFile(original);

	// Simulate a Nintendo file: non-zero unknown header fields, trailing bytes,
	// garbage after a string's NUL terminator and a Japanese name
	crypto.randomFillSync(data, 0x2C, 0x50 - 0x2C);
	data.writeUInt32BE(0xCAFEBABE, 0x1207C);
	data.write('\0X', 0x250 + 0x20, 'utf16le');
	Buffer.from('テスト', 'utf16le').swap16().copy(data, 0x50);
	const nintendo = reseal(data, 3);

	// No changes -> identical file
	assert.ok(idbeModule.buildFile('wup', { base: nintendo }).equals(nintendo));

	// Same names given back (as the editor does) -> still identical
	const parsed = idbeModule.parseFile(nintendo);
	const sameNames = parsed.names.map(entry => ({ language: entry.language, shortName: entry.shortName, longName: entry.longName, publisher: entry.publisher }));
	assert.ok(idbeModule.buildFile('wup', { base: nintendo, names: sameNames, titleId: WUP_TITLE, version: parsed.version, keyType: 3 }).equals(nintendo));

	// Change the English long name and the icon
	const edited = idbeModule.buildFile('wup', {
		base: nintendo,
		names: [{ language: 1, longName: 'Edited name' }],
		icon: gradient(16, 16)
	});
	const after = idbeModule.decryptFile(edited).data;

	assert.equal(idbeModule.parseFile(edited).names[1].longName, 'Edited name');
	assert.ok(after.subarray(0x2C, 0x50).equals(data.subarray(0x2C, 0x50)), 'unknown header fields kept');
	assert.equal(after.readUInt32BE(0x1207C), 0xCAFEBABE, 'bytes after the TGA kept');
	assert.ok(after.subarray(0x250, 0x250 + 0x80).equals(data.subarray(0x250, 0x250 + 0x80)), 'unchanged short name kept with its trailing garbage');
	assert.ok(after.subarray(0x50, 0x250).equals(data.subarray(0x50, 0x250)), 'other languages kept');
	assert.ok(!after.subarray(0x2050, 0x1207C).equals(data.subarray(0x2050, 0x1207C)), 'icon replaced');
	assert.ok(idbeModule.hashMatches(after));
	assert.equal(edited[1], 3, 'key type kept');

	// 3DS: replacing only the names keeps both icons
	const ctr = buildIdbe('ctr');
	const ctrData = idbeModule.decryptFile(ctr).data;
	const ctrEdited = idbeModule.decryptFile(idbeModule.buildFile('ctr', { base: ctr, names: [{ language: 2, shortName: 'Jeu' }] })).data;
	assert.ok(ctrEdited.subarray(0x2050).equals(ctrData.subarray(0x2050)));
	assert.equal(idbeModule.parseFile(idbeModule.encryptData(ctrEdited, 0)).names[2].shortName, 'Jeu');
});

test('IDBE: build validation', () => {
	assert.throws(() => idbeModule.buildFile('wup', { names: [] }), /titleId is required/);
	assert.throws(() => idbeModule.buildFile('wup', { titleId: 'nothex' }), /16 hex digits/);
	assert.throws(() => idbeModule.buildFile('wup', { titleId: CTR_TITLE }), /3DS title/);
	assert.throws(() => idbeModule.buildFile('wup', { titleId: WUP_TITLE, keyType: 4 }), /key type/);
	assert.throws(() => idbeModule.buildFile('wup', { titleId: WUP_TITLE, version: -1 }), /version/);
	assert.throws(() => idbeModule.buildFile('wup', { titleId: WUP_TITLE, names: [{ language: 16, shortName: 'x' }] }), /language slot/);
	assert.throws(() => idbeModule.buildFile('wup', { titleId: WUP_TITLE, names: [{ language: 1, shortName: 'x'.repeat(64) }] }), /English short name is too long/);
	assert.doesNotThrow(() => idbeModule.buildFile('wup', { titleId: WUP_TITLE, names: [{ language: 1, shortName: 'x'.repeat(63), longName: 'y'.repeat(127) }] }));
	assert.throws(() => idbeModule.buildFile('wup', { titleId: WUP_TITLE, icon: Buffer.from('not a png') }), /icon: Not a PNG/);

	// New files without an icon are still valid
	const blank = idbeModule.parseFile(idbeModule.buildFile('ctr', { titleId: CTR_TITLE }));
	assert.equal(blank.hashOk, true);
	assert.equal(blank.icon.width, 48);
});

test('IDBE: icon data URL paths', () => {
	assert.equal(idbeModule.iconDataId(WUP_TITLE), '7D');
	assert.equal(idbeModule.iconDataPath(WUP_TITLE), '/icondata/7D/0005000010137D00.idbe');
	assert.equal(idbeModule.iconDataPath('0005000010137d00', 32), '/icondata/7D/0005000010137D00-32.idbe');
});

// ---- Console-facing server ---------------------------------------------------------------

test('HTTP: serves stored icons by hostname/title ID, versioned files, fallback and 404', async () => {
	const t = await startTestApp();

	try {
		const latest = storeIdbe(t, 'wup', WUP_TITLE, null, { version: 64 });
		const v32 = storeIdbe(t, 'wup', WUP_TITLE, 32, { version: 32 });
		const ctr = storeIdbe(t, 'ctr', CTR_TITLE);

		assert.ok(fs.existsSync(path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE}.idbe`)));
		assert.ok(fs.existsSync(path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE}-32.idbe`)));

		let response = await getIcon(t, `${WUP_TITLE}.idbe`);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('content-type'), 'application/octet-stream');
		assert.ok(response.body.equals(latest));

		response = await getIcon(t, `${WUP_TITLE}-32.idbe`);
		assert.ok(response.body.equals(v32));

		// Unknown version -> unversioned file (fallback on by default)
		response = await getIcon(t, `${WUP_TITLE}-80.idbe`);
		assert.equal(response.status, 200);
		assert.ok(response.body.equals(latest));

		// Lower-case title IDs and any <id> are accepted (Nintendo ignores <id>)
		response = await getIcon(t, `${WUP_TITLE.toLowerCase()}.idbe`, { id: '00' });
		assert.equal(response.status, 200);

		response = await getIcon(t, `${CTR_TITLE}.idbe`, { host: CTR_HOST, id: '5D' });
		assert.ok(response.body.equals(ctr));

		// Platform from the title ID on other hostnames
		response = await getIcon(t, `${CTR_TITLE}.idbe`, { host: 'example.com' });
		assert.ok(response.body.equals(ctr));

		// The IDBE hostname decides the platform: a 3DS title on the Wii U host is not found
		response = await getIcon(t, `${CTR_TITLE}.idbe`, { host: WUP_HOST });
		assert.equal(response.status, 404);

		// Configured hostnames from the Domains service
		t.app.services.domains.setHosts({ ctr: { idbe: ['icons-3ds.example.net'] } });
		response = await getIcon(t, `${CTR_TITLE}.idbe`, { host: 'icons-3ds.example.net' });
		assert.ok(response.body.equals(ctr));

		response = await getIcon(t, `${WUP_TITLE}.idbe`, { method: 'HEAD' });
		assert.equal(response.status, 200);
		assert.equal(response.body.length, 0);
		assert.equal(Number(response.headers.get('content-length')), WUP_FILE_SIZE);

		for (const bad of [`${WUP_TITLE_2}.idbe`, `${WUP_TITLE}.png`, 'nothex.idbe', `${WUP_TITLE}-x.idbe`, `${WUP_TITLE}-99999999999.idbe`]) {
			assert.equal((await getIcon(t, bad)).status, 404, bad);
		}

		assert.equal((await getIcon(t, `${WUP_TITLE}.idbe`, { id: 'XYZ' })).status, 404);

		// Fallback off -> versioned requests need their own file
		t.app.settings.set('idbe.versionFallback', false);
		assert.equal((await getIcon(t, `${WUP_TITLE}-80.idbe`)).status, 404);
		assert.equal((await getIcon(t, `${WUP_TITLE}-32.idbe`)).status, 200);
	} finally {
		await t.close();
	}
});

test('HTTP: proxies missing icons from the upstream server, caches them and never loops', async () => {
	const t = await startTestApp();
	const files = {
		[`/icondata/7D/${WUP_TITLE}.idbe`]: buildIdbe('wup', { version: 16 }),
		[`/icondata/5D/${CTR_TITLE}-5.idbe`]: buildIdbe('ctr', { version: 5 }),
		[`/icondata/1A/${WUP_TITLE_2}.idbe`]: buildIdbe('wup', { titleId: WUP_TITLE }) // wrong title inside
	};
	const upstream = await startMockUpstream(serveFiles(files));

	try {
		t.app.settings.set('idbe.upstreamWup', upstream.url);
		t.app.settings.set('idbe.upstreamCtr', `${upstream.url}/`);

		// Off by default
		assert.equal((await getIcon(t, `${WUP_TITLE}.idbe`)).status, 404);
		assert.equal(upstream.requests.length, 0);

		t.app.settings.set('idbe.proxyUpstream', true);

		let response = await getIcon(t, `${WUP_TITLE}.idbe`);
		assert.equal(response.status, 200);
		assert.ok(response.body.equals(files[`/icondata/7D/${WUP_TITLE}.idbe`]));
		assert.equal(upstream.requests.length, 1);
		assert.equal(upstream.requests[0].url, `/icondata/7D/${WUP_TITLE}.idbe`);
		assert.equal(upstream.requests[0].headers['user-agent'], 'SOAP-IDBE-mirror/1.0');
		assert.equal(upstream.requests[0].headers[idbeModule.PROXY_LOOP_HEADER], '1');
		assert.ok(fs.existsSync(path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE}.idbe`)), 'cached on disk');

		response = await getIcon(t, `${WUP_TITLE}.idbe`);
		assert.equal(response.status, 200);
		assert.equal(upstream.requests.length, 1, 'second request served from disk');

		// Versioned file that exists upstream
		response = await getIcon(t, `${CTR_TITLE}-5.idbe`, { host: CTR_HOST });
		assert.equal(response.status, 200);
		assert.ok(fs.existsSync(path.join(t.titlesDir, 'ctr', 'idbe', `${CTR_TITLE}-5.idbe`)));

		// Missing upstream -> 404, remembered for a while (no second upstream request)
		const before = upstream.requests.length;
		assert.equal((await getIcon(t, '00050000101FFF00.idbe')).status, 404);
		assert.equal((await getIcon(t, '00050000101FFF00.idbe')).status, 404);
		assert.equal(upstream.requests.length, before + 1);

		// Versioned miss falls back to the unversioned upstream file
		files['/icondata/AA/0005000010AAAA00.idbe'] = buildIdbe('wup', { titleId: '0005000010AAAA00' });
		response = await getIcon(t, '0005000010AAAA00-3.idbe', { id: 'AA' });
		assert.equal(response.status, 200);
		assert.deepEqual(upstream.requests.slice(-2).map(entry => entry.url), ['/icondata/AA/0005000010AAAA00-3.idbe', '/icondata/AA/0005000010AAAA00.idbe']);

		// Invalid upstream file (title ID mismatch) -> 502, nothing stored
		response = await getIcon(t, `${WUP_TITLE_2}.idbe`, { id: '1A' });
		assert.equal(response.status, 502);
		assert.ok(!fs.existsSync(path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE_2}.idbe`)));

		// Requests from another mirror (loop header) are never proxied
		const count = upstream.requests.length;
		response = await getIcon(t, '0005000010BBBB00.idbe', { id: 'BB', headers: { [idbeModule.PROXY_LOOP_HEADER]: '1' } });
		assert.equal(response.status, 404);
		assert.equal(upstream.requests.length, count);
	} finally {
		await upstream.close();
		await t.close();
	}
});

test('updates and DLC use the icon of their base title', async () => {
	const BASE = '00050000101C6200';
	const PATCH = '0005000E101C6200';
	const DLC = '0005000C101C6200';
	const { baseTitleId } = require('../src/lib/platforms');
	assert.deepEqual([PATCH, DLC, BASE].map(id => baseTitleId('wup', id)), [BASE, BASE, BASE]);
	assert.equal(baseTitleId('ctr', '0004008C00055D00'), '0004000000055D00');
	assert.equal(baseTitleId('wup', '000500021012BD01'), '000500021012BD01', 'demos keep their own icon');
	assert.equal(baseTitleId('wup', '0005001010040100'), '0005001010040100', 'system titles too');

	const t = await startTestApp();
	const files = { [`/icondata/62/${BASE}.idbe`]: buildIdbe('wup', { titleId: BASE }) };
	const upstream = await startMockUpstream(serveFiles(files));

	try {
		const admin = await t.admin();
		t.app.settings.set('idbe.upstreamWup', upstream.url);
		assert.equal((await getIcon(t, `${PATCH}.idbe`)).status, 404, 'no icon stored for the base title yet');

		// Proxying asks Nintendo for the base title and stores it once
		t.app.settings.set('idbe.proxyUpstream', true);
		assert.ok((await getIcon(t, `${PATCH}.idbe`)).body.equals(files[`/icondata/62/${BASE}.idbe`]));
		assert.deepEqual(upstream.requests.map(entry => entry.url), [`/icondata/62/${BASE}.idbe`]);
		assert.deepEqual(fs.readdirSync(path.join(t.titlesDir, 'wup', 'idbe')), [`${BASE}.idbe`]);
		t.app.settings.set('idbe.proxyUpstream', false);

		// Any update version gets the base icon, even when versioned files are required elsewhere
		t.app.settings.set('idbe.versionFallback', false);
		for (const file of [`${DLC}.idbe`, `${PATCH}-16.idbe`, `${PATCH.toLowerCase()}.idbe`]) {
			assert.equal((await getIcon(t, file)).status, 200, file);
		}

		assert.equal((await getIcon(t, `${BASE}-16.idbe`)).status, 404);

		// Admin: detail, single download, upload and editor all work on the base title's file
		assert.equal((await admin.get(`idbe/wup/${PATCH}`)).data.titleId, BASE);
		assert.equal((await admin.post(`idbe/wup/${PATCH}/mirror`)).data.stored.titleId, BASE);
		const built = await admin.post('idbe/build', { platform: 'wup', titleId: DLC, names: englishNames('Edited', 'Edited', 'Pub') });
		assert.equal(built.data.stored.file.split('/').pop(), `${BASE}.idbe`);

		// Deleting takes the ID literally: the game keeps its icon
		assert.equal((await admin.del(`idbe/wup/${PATCH}`)).status, 404);
		assert.ok(fs.existsSync(path.join(t.titlesDir, 'wup', 'idbe', `${BASE}.idbe`)));

		// A pasted list with a game, its update and DLC is one download; each gets its name
		upstream.requests.length = 0;
		const started = await admin.post('idbe/mirror', { titleIds: [BASE, PATCH, DLC], applyNames: true });
		const job = await t.app.services.idbe.waitForJob(started.data.job.id);
		assert.deepEqual([job.total, job.counts.ok, upstream.requests.length], [1, 1, 1]);
		assert.equal(t.app.db.get('SELECT COUNT(*) AS count FROM titles WHERE name = \'Test Game Deluxe\'').count, 3);
	} finally {
		await upstream.close();
		await t.close();
	}
});

// ---- Admin API ----------------------------------------------------------------------------

test('API: authentication, CSRF and input validation', async () => {
	const t = await startTestApp();

	try {
		let response = await t.fetch('/admin/api/idbe');
		assert.equal(response.status, 401);

		const admin = await t.admin();
		response = await t.fetch('/admin/api/idbe/build', {
			method: 'POST',
			headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' },
			body: JSON.stringify({ platform: 'wup', titleId: WUP_TITLE })
		});
		assert.equal(response.status, 403, 'CSRF token required');

		assert.equal((await admin.get('idbe', { query: { platform: 'wii' } })).status, 400);
		assert.equal((await admin.get('idbe/wup/1234')).status, 400);
		assert.equal((await admin.get(`idbe/wup/${WUP_TITLE}`)).status, 404);
		assert.equal((await admin.get(`idbe/wup/${WUP_TITLE}`, { query: { version: 'x' } })).status, 400);
		assert.equal((await admin.get(`idbe/wup/${WUP_TITLE}/download`)).status, 404);
		assert.equal((await admin.del(`idbe/wup/${WUP_TITLE}`)).status, 404);

		// Raw uploads: content type, size, validity, title ID
		assert.equal((await admin.put(`idbe/wup/${WUP_TITLE}`, { not: 'binary' })).status, 400);
		let result = await admin.put(`idbe/wup/${WUP_TITLE}`, Buffer.alloc(100));
		assert.equal(result.status, 400);
		result = await admin.put(`idbe/wup/${WUP_TITLE_2}`, buildIdbe('wup'));
		assert.equal(result.status, 400);
		assert.match(result.data.error, /for title 0005000010137D00/);
		const tampered = buildIdbe('wup');
		tampered[500] ^= 1;
		result = await admin.put(`idbe/wup/${WUP_TITLE}`, tampered);
		assert.equal(result.status, 400);
		assert.match(result.data.error, /SHA-256/);
		result = await admin.put(`idbe/ctr/${WUP_TITLE}`, buildIdbe('wup'));
		assert.equal(result.status, 400);
		result = await admin.put(`idbe/wup/${WUP_TITLE}`, Buffer.alloc(2 * 1024 * 1024));
		assert.equal(result.status, 413);

		// Build: platform, base64, sizes, lengths, key type, names
		assert.equal((await admin.post('idbe/build', { platform: 'xyz', titleId: WUP_TITLE })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup' })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, iconRgba: '***', iconWidth: 1, iconHeight: 1 })).status, 400);
		result = await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, iconRgba: Buffer.alloc(12).toString('base64'), iconWidth: 128, iconHeight: 128 });
		assert.equal(result.status, 400);
		assert.match(result.data.error, /65536 bytes/);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, iconRgba: 'AAAA', iconWidth: 5000, iconHeight: 1 })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, keyType: 7 })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, fit: 'zoom' })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, iconPng: Buffer.from('nope').toString('base64') })).status, 400);
		result = await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, names: [{ language: 1, publisher: 'p'.repeat(64) }] });
		assert.equal(result.status, 400);
		assert.match(result.data.error, /English publisher is too long/);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, names: 'English' })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, names: [{ language: 1, shortName: 5 }] })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, storeVersion: 'v2' })).status, 400);
		assert.equal((await admin.post('idbe/build', { platform: 'wup', titleId: WUP_TITLE, baseFile: Buffer.alloc(64).toString('base64') })).status, 400);

		// Settings
		assert.equal((await admin.put('idbe/settings', { 'ecs.standbyMode': true })).status, 400);
		assert.equal((await admin.put('idbe/settings', { 'idbe.upstreamWup': 'ftp://example.com' })).status, 400);
		assert.equal((await admin.put('idbe/settings', { 'idbe.batchConcurrency': 50 })).status, 400);
		result = await admin.put('idbe/settings', { 'idbe.proxyUpstream': true, 'idbe.upstreamWup': ' https://idbe.example.com ' });
		assert.equal(result.status, 200);
		assert.equal(t.app.settings.get('idbe.proxyUpstream'), true);
		assert.equal(t.app.settings.get('idbe.upstreamWup'), 'https://idbe.example.com');

		// Batch validation
		assert.equal((await admin.post('idbe/mirror', {})).status, 400);
		assert.equal((await admin.post('idbe/mirror', { titleIds: ['xyz'] })).status, 400);
		assert.equal((await admin.post('idbe/mirror', { all: true })).status, 400, 'nothing to fetch yet');
		assert.equal((await admin.get('idbe/jobs/999')).status, 404);
	} finally {
		await t.close();
	}
});

test('API: upload, list, detail, icon.png, download, apply names and delete', async () => {
	const t = await startTestApp();

	try {
		const admin = await t.admin();
		const wupFile = buildIdbe('wup', { version: 32, names: [{ language: 1, shortName: 'Mario', longName: 'Super Mario\n3D World', publisher: 'Nintendo' }, { language: 2, shortName: 'Mario FR' }] });

		let result = await admin.put(`idbe/wup/${WUP_TITLE.toLowerCase()}`, wupFile);
		assert.equal(result.status, 200, JSON.stringify(result.data));
		assert.equal(result.data.stored.file, `wup/idbe/${WUP_TITLE}.idbe`);
		assert.equal(result.data.item.names.shortName, 'Mario');

		result = await admin.put(`idbe/wup/${WUP_TITLE}`, buildIdbe('wup', { version: 16 }), { query: { version: 16 } });
		assert.equal(result.status, 200);
		assert.equal(result.data.stored.file, `wup/idbe/${WUP_TITLE}-16.idbe`);

		// 3DS file whose English slot is empty: names come from the first filled language
		result = await admin.put(`idbe/ctr/${CTR_TITLE}`, buildIdbe('ctr', { names: [{ language: 0, shortName: 'ピクロス', longName: 'ピクロスe', publisher: '任天堂' }] }));
		assert.equal(result.status, 200);

		result = await admin.get('idbe');
		assert.equal(result.status, 200);
		assert.equal(result.data.total, 3);
		const [ctrItem, wupItem, wupV16] = result.data.items;
		assert.deepEqual(
			{ platform: ctrItem.platform, titleId: ctrItem.titleId, version: ctrItem.version, size: ctrItem.size, name: ctrItem.names.shortName, publisher: ctrItem.publisher },
			{ platform: 'ctr', titleId: CTR_TITLE, version: null, size: CTR_FILE_SIZE, name: 'ピクロス', publisher: '任天堂' });
		assert.equal(wupItem.version, null);
		assert.equal(wupItem.fileVersion, 32);
		assert.equal(wupItem.names.longName, 'Super Mario\n3D World');
		assert.equal(wupItem.publisher, 'Nintendo');
		assert.equal(wupItem.valid, true);
		assert.equal(wupV16.version, 16);

		assert.equal((await admin.get('idbe', { query: { platform: 'ctr' } })).data.total, 1);
		assert.equal((await admin.get('idbe', { query: { search: 'super mario' } })).data.total, 1);

		result = await admin.get(`idbe/wup/${WUP_TITLE}`);
		assert.equal(result.status, 200);
		assert.equal(result.data.titleId, WUP_TITLE);
		assert.equal(result.data.version, 32);
		assert.equal(result.data.hashOk, true);
		assert.equal(result.data.names.length, 16);
		assert.equal(result.data.names[2].shortName, 'Mario FR');
		assert.equal(result.data.icon.width, 128);
		assert.equal(Buffer.from(result.data.icon.rgba, 'base64').length, 128 * 128 * 4);
		assert.equal(result.data.header.unknown34, '0'.repeat(32));
		assert.equal(result.data.trailing, '00000000');

		result = await admin.get(`idbe/wup/${WUP_TITLE}/icon.png`, { raw: true });
		assert.equal(result.status, 200);
		assert.equal(result.headers.get('content-type'), 'image/png');
		assert.equal(png.decodePng(result.body).width, 128);

		result = await admin.get(`idbe/ctr/${CTR_TITLE}/icon.png`, { raw: true, query: { size: 'small' } });
		assert.equal(png.decodePng(result.body).width, 24);

		result = await admin.get(`idbe/wup/${WUP_TITLE}/download`, { raw: true, query: { version: 16 } });
		assert.equal(result.status, 200);
		assert.match(result.headers.get('content-disposition'), /attachment; filename="0005000010137D00-16.idbe"/);
		assert.equal(idbeModule.parseFile(result.body).version, 16);

		// Names -> title database (row created, then updated)
		result = await admin.post(`idbe/wup/${WUP_TITLE}/apply-names`);
		assert.equal(result.status, 200);
		assert.equal(result.data.created, true);
		let row = t.app.db.get('SELECT * FROM titles WHERE platform = ? AND title_id = ?', ['wup', WUP_TITLE]);
		assert.equal(row.name, 'Super Mario 3D World');
		assert.equal(row.publisher, 'Nintendo');
		assert.equal(row.category, 'title');

		t.app.db.run('UPDATE titles SET name = ?, publisher = NULL WHERE id = ?', ['Old name', row.id]);
		result = await admin.post(`idbe/wup/${WUP_TITLE}/apply-names`, { overwrite: false });
		row = t.app.db.get('SELECT * FROM titles WHERE id = ?', [row.id]);
		assert.equal(row.name, 'Old name', 'overwrite: false keeps existing names');
		assert.equal(row.publisher, 'Nintendo', 'but fills empty ones');
		await admin.post(`idbe/wup/${WUP_TITLE}/apply-names`);
		assert.equal(t.app.db.get('SELECT name FROM titles WHERE id = ?', [row.id]).name, 'Super Mario 3D World');

		result = await admin.post(`idbe/ctr/${CTR_TITLE}/apply-names`);
		assert.equal(result.data.name, 'ピクロスe');
		assert.equal((await admin.post(`idbe/wup/${WUP_TITLE_2}/apply-names`)).status, 404);

		// The contract used by other areas
		const service = t.app.services.idbe;
		assert.equal(service.filePath('wup', WUP_TITLE.toLowerCase(), 16), path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE}-16.idbe`));
		const parsed = service.parse(fs.readFileSync(service.filePath('wup', WUP_TITLE)), 'wup');
		assert.equal(parsed.titleId, WUP_TITLE);
		assert.ok(png.isPng(parsed.iconPng));

		result = await admin.del(`idbe/wup/${WUP_TITLE}`, { query: { version: 16 } });
		assert.equal(result.status, 200);
		assert.equal((await admin.get('idbe', { query: { platform: 'wup' } })).data.total, 1);

		// Parse without storing (editor: open a local .idbe file)
		result = await admin.call('POST', 'idbe/parse', buildIdbe('ctr', { version: 9 }));
		assert.equal(result.status, 200);
		assert.equal(result.data.platform, 'ctr');
		assert.equal(result.data.version, 9);
		assert.equal(result.data.smallIcon.width, 24);
		assert.equal((await admin.call('POST', 'idbe/parse', Buffer.alloc(40))).status, 400);
	} finally {
		await t.close();
	}
});

test('API: the editor build path (canvas RGBA, PNG, base file preservation, download without storing)', async () => {
	const t = await startTestApp();

	try {
		const admin = await t.admin();
		const canvas = gradient(128, 128, 220);

		// Wii U: raw RGBA at the platform size, from the editor's canvas
		let result = await admin.post('idbe/build', {
			platform: 'wup',
			titleId: WUP_TITLE,
			version: 80,
			keyType: 1,
			names: [{ language: 1, shortName: 'Canvas', longName: 'Canvas game', publisher: 'Me' }, { language: 3, shortName: 'Leinwand' }],
			iconRgba: canvas.data.toString('base64'),
			iconWidth: 128,
			iconHeight: 128
		});
		assert.equal(result.status, 200, JSON.stringify(result.data));
		assert.equal(result.data.stored.file, `wup/idbe/${WUP_TITLE}.idbe`);
		assert.equal(result.data.item.names.shortName, 'Canvas');
		assert.equal(result.data.file, undefined);

		let detail = (await admin.get(`idbe/wup/${WUP_TITLE}`)).data;
		assert.equal(detail.version, 80);
		assert.equal(detail.keyType, 1);
		assert.equal(detail.names[3].shortName, 'Leinwand');
		assert.ok(Buffer.from(detail.icon.rgba, 'base64').equals(canvas.data), 'pixels stored exactly');

		// 3DS: 48x48 RGBA; the 24x24 icon is derived automatically; versioned storage
		result = await admin.post('idbe/build', {
			platform: 'ctr',
			titleId: CTR_TITLE,
			version: 3,
			storeVersion: 3,
			names: englishNames('3DS', '3DS game', 'Pub'),
			iconRgba: png.createImage(48, 48, [255, 0, 0, 255]).data.toString('base64'),
			iconWidth: 48,
			iconHeight: 48
		});
		assert.equal(result.status, 200, JSON.stringify(result.data));
		assert.equal(result.data.stored.file, `ctr/idbe/${CTR_TITLE}-3.idbe`);
		detail = (await admin.get(`idbe/ctr/${CTR_TITLE}`, { query: { version: 3 } })).data;
		assert.equal(detail.smallIcon.width, 24);
		assert.deepEqual([...Buffer.from(detail.smallIcon.rgba, 'base64').subarray(0, 4)], [255, 0, 0, 255]);

		// PNG of any size is fitted (letterboxed) to the platform size
		result = await admin.post('idbe/build', {
			platform: 'wup',
			titleId: WUP_TITLE_2,
			iconPng: png.encodePng(png.createImage(300, 150, [0, 0, 255, 255])).toString('base64'),
			fit: 'fit'
		});
		assert.equal(result.status, 200, JSON.stringify(result.data));
		detail = (await admin.get(`idbe/wup/${WUP_TITLE_2}`)).data;
		const pixels = Buffer.from(detail.icon.rgba, 'base64');
		assert.equal(pixels[3], 0, 'letterbox area transparent on the Wii U');
		assert.deepEqual([...pixels.subarray((64 * 128 + 64) * 4, (64 * 128 + 64) * 4 + 4)], [0, 0, 255, 255]);

		// Editing a file with unknown bytes through the API keeps them
		const original = buildIdbe('wup', { keyType: 2 });
		const data = idbeModule.decryptFile(original).data;
		data.fill(0xAB, 0x2C, 0x50);
		data.writeUInt32BE(0x12345678, 0x1207C);
		const nintendo = reseal(data, 2);

		result = await admin.post('idbe/build', {
			platform: 'wup',
			baseFile: nintendo.toString('base64'),
			names: [{ language: 1, shortName: 'Renamed' }],
			store: false
		});
		assert.equal(result.status, 200, JSON.stringify(result.data));
		assert.equal(result.data.stored, null);
		const built = Buffer.from(result.data.file, 'base64');
		const builtData = idbeModule.decryptFile(built).data;
		assert.equal(built[1], 2);
		assert.ok(builtData.subarray(0x2C, 0x50).equals(data.subarray(0x2C, 0x50)));
		assert.equal(builtData.readUInt32BE(0x1207C), 0x12345678);
		assert.ok(builtData.subarray(0x2050, 0x1207C).equals(data.subarray(0x2050, 0x1207C)), 'icon untouched');
		assert.equal(idbeModule.parseFile(built).names[1].shortName, 'Renamed');
		assert.ok(!fs.existsSync(path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE}-0.idbe`)));

		// Unchanged editor round trip through the API -> identical bytes
		const parsedBack = (await admin.call('POST', 'idbe/parse', nintendo)).data;
		result = await admin.post('idbe/build', {
			platform: 'wup',
			baseFile: nintendo.toString('base64'),
			titleId: parsedBack.titleId,
			version: parsedBack.version,
			keyType: parsedBack.keyType,
			names: parsedBack.names.map(entry => ({ language: entry.language, shortName: entry.shortName, longName: entry.longName, publisher: entry.publisher })),
			store: false
		});
		assert.ok(Buffer.from(result.data.file, 'base64').equals(nintendo));
	} finally {
		await t.close();
	}
});

// ---- Downloads from the upstream server ----------------------------------------------------

test('Mirror: single title (store / preview), errors, timeouts and the generic User-Agent', async () => {
	const t = await startTestApp();
	const good = buildIdbe('wup', { version: 7 });
	const upstream = await startMockUpstream(serveFiles({
		[`/icondata/7D/${WUP_TITLE}.idbe`]: good,
		[`/icondata/7D/${WUP_TITLE}-7.idbe`]: good,
		[`/icondata/1A/${WUP_TITLE_2}.idbe`]: (() => {
			const bad = buildIdbe('wup', { titleId: WUP_TITLE_2 });
			bad[300] ^= 1;
			return bad;
		})()
	}));

	try {
		const admin = await t.admin();
		t.app.settings.set('idbe.upstreamWup', upstream.url);

		let result = await admin.post(`idbe/wup/${WUP_TITLE}/mirror`, { store: false });
		assert.equal(result.status, 200, JSON.stringify(result.data));
		assert.equal(result.data.detail.titleId, WUP_TITLE);
		assert.equal(result.data.detail.icon.width, 128);
		assert.ok(Buffer.from(result.data.file, 'base64').equals(good));
		assert.ok(!fs.existsSync(path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE}.idbe`)), 'preview does not store');

		result = await admin.post(`idbe/wup/${WUP_TITLE}/mirror`, { version: 7 });
		assert.equal(result.status, 200);
		assert.equal(result.data.stored.file, `wup/idbe/${WUP_TITLE}-7.idbe`);
		assert.equal(result.data.url, `${upstream.url}/icondata/7D/${WUP_TITLE}-7.idbe`);

		// The service contract used by other areas
		const mirrored = await t.app.services.idbe.mirror('wup', WUP_TITLE, null);
		assert.equal(mirrored.path, path.join(t.titlesDir, 'wup', 'idbe', `${WUP_TITLE}.idbe`));
		assert.equal(mirrored.size, WUP_FILE_SIZE);

		result = await admin.post('idbe/wup/0005000010FFFF00/mirror');
		assert.equal(result.status, 404);
		assert.equal(result.data.code, 'not-found');

		result = await admin.post(`idbe/wup/${WUP_TITLE_2}/mirror`);
		assert.equal(result.status, 502);
		assert.match(result.data.error, /not return a valid IDBE file: SHA-256/);

		upstream.setHandler((request, response) => {
			response.writeHead(500);
			response.end();
		});
		result = await admin.post(`idbe/wup/${WUP_TITLE}/mirror`);
		assert.equal(result.status, 502);
		assert.match(result.data.error, /HTTP 500/);

		// Never answers -> timeout
		upstream.setHandler(() => {});
		t.app.settings.set('idbe.upstreamTimeoutSeconds', 1);
		result = await admin.post(`idbe/wup/${WUP_TITLE}/mirror`);
		assert.equal(result.status, 502);
		assert.match(result.data.error, /did not answer in time/);

		// Too large
		upstream.setHandler((request, response) => {
			response.writeHead(200);
			response.end(Buffer.alloc(2 * 1024 * 1024));
		});
		result = await admin.post(`idbe/wup/${WUP_TITLE}/mirror`);
		assert.equal(result.status, 502);
		assert.match(result.data.error, /more than/);

		// Connection refused
		t.app.settings.set('idbe.upstreamWup', 'http://127.0.0.1:1');
		result = await admin.post(`idbe/wup/${WUP_TITLE}/mirror`);
		assert.equal(result.status, 502);
		assert.match(result.data.error, /refused/);

		// Custom User-Agent only when configured
		upstream.setHandler(serveFiles({ [`/icondata/7D/${WUP_TITLE}.idbe`]: good }));
		t.app.settings.set('idbe.upstreamWup', upstream.url);
		t.app.settings.set('idbe.userAgent', 'Custom/2.0');
		await t.app.services.idbe.mirror('wup', WUP_TITLE, null);
		assert.equal(upstream.requests.at(-1).headers['user-agent'], 'Custom/2.0');
	} finally {
		await upstream.close();
		await t.close();
	}
});

test('Mirror: HTTPS keeps certificate verification on; extra CA setting trusts a private CA', async t => {
	let openssl = true;

	try {
		execFileSync('openssl', ['version'], { stdio: 'ignore' });
	} catch {
		openssl = false;
	}

	if (!openssl) {
		t.skip('openssl is not installed');
		return;
	}

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbe-tls-'));
	const app = await startTestApp();
	let server = null;

	try {
		execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
			'-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' });

		const good = buildIdbe('wup');
		server = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, serveFiles({ [`/icondata/7D/${WUP_TITLE}.idbe`]: good }));
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		app.app.settings.set('idbe.upstreamWup', `https://127.0.0.1:${server.address().port}`);

		await assert.rejects(app.app.services.idbe.mirror('wup', WUP_TITLE), error => /not trusted/.test(error.message) && /idbe\.upstreamCaCertificates/.test(error.message));

		// Path to a PEM file (relative to the data directory or absolute)
		fs.copyFileSync(path.join(dir, 'cert.pem'), path.join(app.dataDir, 'ca.pem'));
		app.app.settings.set('idbe.upstreamCaCertificates', 'ca.pem');
		assert.equal((await app.app.services.idbe.mirror('wup', WUP_TITLE)).size, WUP_FILE_SIZE);

		// DER files (as dumped from a console) work too
		const der = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'cert.pem'))).raw;
		fs.writeFileSync(path.join(dir, 'ca.der'), der);
		app.app.settings.set('idbe.upstreamCaCertificates', path.join(dir, 'ca.der'));
		assert.equal((await app.app.services.idbe.mirror('wup', WUP_TITLE)).size, WUP_FILE_SIZE);

		// PEM text pasted into the setting
		app.app.settings.set('idbe.upstreamCaCertificates', fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8'));
		assert.equal((await app.app.services.idbe.mirror('wup', WUP_TITLE)).size, WUP_FILE_SIZE);

		app.app.settings.set('idbe.upstreamCaCertificates', 'missing.pem');
		await assert.rejects(app.app.services.idbe.mirror('wup', WUP_TITLE), /Cannot read the CA certificate/);

		// There is no way to turn verification off: without the CA the self-signed server is refused
		app.app.settings.set('idbe.upstreamCaCertificates', '');
		await assert.rejects(app.app.services.idbe.mirror('wup', WUP_TITLE), /not trusted/);
	} finally {
		if (server) {
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		}

		await app.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('Mirror: batch download of a pasted list with progress, per-title results and cancel', async () => {
	const t = await startTestApp();
	const files = {
		[`/icondata/7D/${WUP_TITLE}.idbe`]: buildIdbe('wup'),
		[`/icondata/1A/${WUP_TITLE_2}.idbe`]: buildIdbe('wup', { titleId: WUP_TITLE_2 }),
		[`/icondata/5D/${CTR_TITLE}.idbe`]: buildIdbe('ctr')
	};
	const upstream = await startMockUpstream(serveFiles(files, { delayMs: 60 }));

	try {
		const admin = await t.admin();
		t.app.settings.set('idbe.upstreamWup', upstream.url);
		t.app.settings.set('idbe.upstreamCtr', upstream.url);
		t.app.settings.set('idbe.batchConcurrency', 1);

		const text = `${WUP_TITLE}  Super Mario 3D World\n0x${WUP_TITLE_2.toLowerCase()}, 00050000101FFF00\n${CTR_TITLE}\n${WUP_TITLE}`;
		let result = await admin.post('idbe/mirror', { text, applyNames: true });
		assert.equal(result.status, 202, JSON.stringify(result.data));
		const { job } = result.data;
		assert.equal(job.total, 4, 'duplicates removed');
		assert.equal(job.status, 'running');

		// Only one batch at a time
		result = await admin.post('idbe/mirror', { titleIds: [WUP_TITLE] });
		assert.equal(result.status, 409);

		const seen = new Set();
		const finished = await waitFor(async () => {
			const current = (await admin.get(`idbe/jobs/${job.id}`)).data.job;
			seen.add(current.completed);
			return current.status !== 'running' ? current : null;
		});

		assert.equal(finished.status, 'done');
		assert.equal(finished.completed, 4);
		assert.equal(finished.progress, 1);
		assert.deepEqual(finished.counts, { ok: 3, notFound: 1, failed: 0, skipped: 0 });
		assert.ok([...seen].some(value => value > 0 && value < 4), `intermediate progress observed (${[...seen]})`);

		const byTitle = Object.fromEntries(finished.results.map(entry => [entry.titleId, entry]));
		assert.equal(byTitle[WUP_TITLE].status, 'ok');
		assert.equal(byTitle[WUP_TITLE].name, 'Test Game Deluxe');
		assert.equal(byTitle['00050000101FFF00'].status, 'not-found');
		assert.equal(byTitle[CTR_TITLE].platform, 'ctr');
		assert.ok(fs.existsSync(path.join(t.titlesDir, 'ctr', 'idbe', `${CTR_TITLE}.idbe`)));
		assert.equal(t.app.db.get('SELECT name FROM titles WHERE title_id = ?', [WUP_TITLE_2]).name, 'Test Game Deluxe', 'applyNames filled the title database');

		result = await admin.get('idbe/jobs');
		assert.equal(result.data.items[0].id, job.id);
		assert.equal(result.data.items[0].results, undefined);

		// Cancel a running batch
		result = await admin.post('idbe/mirror', { titleIds: ['0005000010000100', '0005000010000200', '0005000010000300', '0005000010000400'] });
		const second = result.data.job;
		result = await admin.post(`idbe/jobs/${second.id}/cancel`);
		assert.equal(result.status, 200);
		const cancelled = await t.app.services.idbe.waitForJob(second.id);
		assert.equal(cancelled.status, 'cancelled');
		assert.ok(cancelled.completed < 4);
	} finally {
		await upstream.close();
		await t.close();
	}
});

test('Mirror: "every title" batch uses the title database and title folders, skipping stored icons', async () => {
	const t = await startTestApp();
	const files = {
		[`/icondata/7D/${WUP_TITLE}.idbe`]: buildIdbe('wup'),
		[`/icondata/1A/${WUP_TITLE_2}.idbe`]: buildIdbe('wup', { titleId: WUP_TITLE_2, names: englishNames('Two', 'Second game', 'Pub 2') }),
		[`/icondata/5D/${CTR_TITLE}.idbe`]: buildIdbe('ctr')
	};
	const upstream = await startMockUpstream(serveFiles(files));

	try {
		const admin = await t.admin();
		t.app.settings.set('idbe.upstreamWup', upstream.url);
		t.app.settings.set('idbe.upstreamCtr', upstream.url);

		const now = Date.now();
		t.app.db.run('INSERT INTO titles (platform, title_id, category, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['wup', WUP_TITLE, 'title', null, now, now]);
		t.app.db.run('INSERT INTO titles (platform, title_id, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['wup', '0005001010040100', 'system', now, now]);
		// An update folder on disk maps to its base title
		fs.mkdirSync(path.join(t.titlesDir, 'wup', 'patch', '0005000E10101A00'), { recursive: true });
		fs.mkdirSync(path.join(t.titlesDir, 'ctr', 'title', CTR_TITLE), { recursive: true });
		// Already stored -> skipped
		storeIdbe(t, 'ctr', CTR_TITLE);

		const targets = t.app.services.idbe.titlesForBatch();
		assert.deepEqual(targets.map(entry => `${entry.platform}:${entry.titleId}`).sort(), [`ctr:${CTR_TITLE}`, `wup:${WUP_TITLE_2}`, `wup:${WUP_TITLE}`].sort());
		assert.deepEqual(t.app.services.idbe.titlesForBatch('ctr').map(entry => entry.titleId), [CTR_TITLE]);

		const result = await admin.post('idbe/mirror', { all: true, applyNames: true });
		assert.equal(result.status, 202);
		const job = await t.app.services.idbe.waitForJob(result.data.job.id);

		assert.equal(job.status, 'done');
		assert.deepEqual(job.counts, { ok: 2, notFound: 0, failed: 0, skipped: 1 });
		assert.equal(t.app.db.get('SELECT name FROM titles WHERE title_id = ?', [WUP_TITLE]).name, 'Test Game Deluxe');
		assert.ok(!upstream.requests.some(entry => entry.url.includes(CTR_TITLE)));
	} finally {
		await upstream.close();
		await t.close();
	}
});

test('Web UI: the IDBE page modules are listed and served', async () => {
	const t = await startTestApp();

	try {
		const admin = await t.admin();
		const pages = (await admin.get('ui/pages')).data.pages;
		assert.ok(pages.includes('idbe.js'));

		for (const file of ['idbe.js', 'idbe-editor.js', 'idbe.css']) {
			const response = await t.fetch(`/admin/static/pages/${file}`);
			assert.equal(response.status, 200, file);
		}

		const config = (await admin.get('idbe/config')).data;
		assert.equal(config.languages.length, 16);
		assert.deepEqual(config.platforms.map(entry => [entry.platform, entry.icon.width, entry.fileSize]), [['wup', 128, WUP_FILE_SIZE], ['ctr', 48, CTR_FILE_SIZE]]);
		assert.equal(config.platforms[0].upstream, 'https://idbe-wup.cdn.nintendo.net');
		assert.equal(config.platforms[1].upstream, 'https://idbe-ctr.cdn.nintendo.net');
		assert.match(config.platforms[0].publicUrl, /^https:\/\/idbe-wup\.cdn\.nintendo\.net\/icondata\//);
		assert.ok(config.settings.some(entry => entry.key === 'idbe.proxyUpstream'));
	} finally {
		await t.close();
	}
});

