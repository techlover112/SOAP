// Minimal PNG decoder/encoder and RGBA image helpers (no dependencies besides node:zlib).
//
// Images are plain objects: { width, height, data } where data is a Buffer of
// width * height * 4 bytes, RGBA, rows top to bottom, not premultiplied.
//
// Decoder: every non-interlaced colour type (greyscale, RGB, palette,
// greyscale+alpha, RGBA) at bit depth 8, plus 1/2/4-bit greyscale/palette and
// 16-bit samples (reduced to 8 bits). tRNS transparency is honoured. Interlaced
// (Adam7) images are rejected with a clear error.
// Encoder: 8-bit RGBA, one IDAT chunk.
// Reference: PNG specification (ISO/IEC 15948, W3C "Portable Network Graphics").

const zlib = require('zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

// Refuse absurd images (a 4096x4096 RGBA image is already 64 MiB)
const MAX_PIXELS = 4096 * 4096;

class PngError extends Error {}

// ---- CRC-32 (ISO 3309, as used by PNG) ------------------------------------------------

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);

	for (let n = 0; n < 256; n++) {
		let c = n;

		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
		}

		table[n] = c >>> 0;
	}

	return table;
})();

function crc32(buffer, start = 0, end = buffer.length) {
	let crc = 0xFFFFFFFF;

	for (let i = start; i < end; i++) {
		crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8);
	}

	return (crc ^ 0xFFFFFFFF) >>> 0;
}

// ---- Decoder --------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ALLOWED_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const COLOR_TYPE_NAMES = { 0: 'greyscale', 2: 'RGB', 3: 'palette', 4: 'greyscale+alpha', 6: 'RGBA' };

function isPng(buffer) {
	return Buffer.isBuffer(buffer) && buffer.length >= 8 && buffer.subarray(0, 8).equals(SIGNATURE);
}

function paeth(a, b, c) {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);

	if (pa <= pb && pa <= pc) {
		return a;
	}

	return pb <= pc ? b : c;
}

/** Undo the per-row filters in place; returns the unfiltered rows (without filter bytes). */
function unfilter(raw, height, stride, bytesPerPixel) {
	const out = Buffer.alloc(height * stride);
	let previous = Buffer.alloc(stride);

	for (let y = 0; y < height; y++) {
		const rowStart = y * (stride + 1);
		const filter = raw[rowStart];
		const line = raw.subarray(rowStart + 1, rowStart + 1 + stride);
		const current = out.subarray(y * stride, (y + 1) * stride);

		for (let x = 0; x < stride; x++) {
			const left = x >= bytesPerPixel ? current[x - bytesPerPixel] : 0;
			const up = previous[x];
			const upLeft = x >= bytesPerPixel ? previous[x - bytesPerPixel] : 0;
			let value;

			switch (filter) {
				case 0: value = line[x]; break;
				case 1: value = line[x] + left; break;
				case 2: value = line[x] + up; break;
				case 3: value = line[x] + ((left + up) >> 1); break;
				case 4: value = line[x] + paeth(left, up, upLeft); break;
				default: throw new PngError(`Invalid PNG row filter ${filter}`);
			}

			current[x] = value & 0xFF;
		}

		previous = current;
	}

	return out;
}

/**
 * Decode a PNG file.
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number, data: Buffer }} RGBA image
 */
function decodePng(buffer) {
	if (!isPng(buffer)) {
		throw new PngError('Not a PNG file');
	}

	let offset = 8;
	let header = null;
	let palette = null;
	let transparency = null;
	const idat = [];
	let ended = false;

	while (offset + 12 <= buffer.length) {
		const length = buffer.readUInt32BE(offset);
		const type = buffer.toString('latin1', offset + 4, offset + 8);
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;

		if (length > 0x7FFFFFFF || dataEnd + 4 > buffer.length) {
			throw new PngError(`PNG chunk ${type} is truncated`);
		}

		if (crc32(buffer, offset + 4, dataEnd) !== buffer.readUInt32BE(dataEnd)) {
			throw new PngError(`PNG chunk ${type} has a bad CRC`);
		}

		const data = buffer.subarray(dataStart, dataEnd);

		if (type === 'IHDR') {
			if (length !== 13) {
				throw new PngError('Invalid PNG header');
			}

			header = {
				width: data.readUInt32BE(0),
				height: data.readUInt32BE(4),
				bitDepth: data[8],
				colorType: data[9],
				compression: data[10],
				filter: data[11],
				interlace: data[12]
			};
		} else if (type === 'PLTE') {
			palette = data;
		} else if (type === 'tRNS') {
			transparency = data;
		} else if (type === 'IDAT') {
			idat.push(data);
		} else if (type === 'IEND') {
			ended = true;
			break;
		} else if (!(type.charCodeAt(0) & 0x20)) {
			// Upper-case first letter = critical chunk we do not understand
			throw new PngError(`Unsupported critical PNG chunk ${type}`);
		}

		offset = dataEnd + 4;
	}

	if (!header) {
		throw new PngError('PNG header (IHDR) missing');
	}

	if (!ended) {
		throw new PngError('PNG file is truncated (no IEND chunk)');
	}

	const { width, height, bitDepth, colorType, interlace } = header;

	if (!CHANNELS[colorType]) {
		throw new PngError(`Unsupported PNG colour type ${colorType}`);
	}

	if (!ALLOWED_DEPTHS[colorType].includes(bitDepth)) {
		throw new PngError(`Unsupported PNG bit depth ${bitDepth} for ${COLOR_TYPE_NAMES[colorType]} images`);
	}

	if (header.compression !== 0 || header.filter !== 0) {
		throw new PngError('Unsupported PNG compression or filter method');
	}

	if (interlace !== 0) {
		throw new PngError('Interlaced (Adam7) PNG images are not supported; save the image without interlacing');
	}

	if (!width || !height || width * height > MAX_PIXELS) {
		throw new PngError(`PNG dimensions ${width}x${height} are not supported (at most ${MAX_PIXELS} pixels)`);
	}

	if (colorType === 3 && !palette) {
		throw new PngError('Palette PNG without a PLTE chunk');
	}

	if (!idat.length) {
		throw new PngError('PNG has no image data');
	}

	const channels = CHANNELS[colorType];
	const bitsPerPixel = channels * bitDepth;
	const stride = Math.ceil((width * bitsPerPixel) / 8);
	const bytesPerPixel = Math.max(1, bitsPerPixel >> 3);
	const expected = height * (stride + 1);
	let raw;

	try {
		raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
	} catch (error) {
		throw new PngError(`PNG image data is corrupt: ${error.message}`);
	}

	if (raw.length < expected) {
		throw new PngError('PNG image data is truncated');
	}

	const pixels = unfilter(raw, height, stride, bytesPerPixel);
	const out = Buffer.alloc(width * height * 4);
	const maxSample = (1 << bitDepth) - 1;

	// Sample n of a row (any bit depth), scaled to 0..255
	const sample = (row, index) => {
		if (bitDepth === 8) {
			return row[index];
		}

		if (bitDepth === 16) {
			return row[index * 2];
		}

		const bitOffset = index * bitDepth;
		const byte = row[bitOffset >> 3];
		const shift = 8 - bitDepth - (bitOffset & 7);

		return (byte >> shift) & maxSample;
	};
	// Raw sample value (for tRNS comparisons, which use the image's own bit depth)
	const rawSample = (row, index) => (bitDepth === 16 ? row.readUInt16BE(index * 2) : sample(row, index));
	const scale = value => (bitDepth >= 8 ? value : Math.round((value * 255) / maxSample));

	const keyGrey = transparency && colorType === 0 && transparency.length >= 2 ? transparency.readUInt16BE(0) : null;
	const keyRgb = transparency && colorType === 2 && transparency.length >= 6
		? [transparency.readUInt16BE(0), transparency.readUInt16BE(2), transparency.readUInt16BE(4)]
		: null;

	for (let y = 0; y < height; y++) {
		const row = pixels.subarray(y * stride, (y + 1) * stride);

		for (let x = 0; x < width; x++) {
			const o = (y * width + x) * 4;

			switch (colorType) {
				case 0: {
					const grey = scale(sample(row, x));
					out[o] = out[o + 1] = out[o + 2] = grey;
					out[o + 3] = keyGrey !== null && rawSample(row, x) === keyGrey ? 0 : 255;
					break;
				}

				case 2: {
					out[o] = sample(row, x * 3);
					out[o + 1] = sample(row, x * 3 + 1);
					out[o + 2] = sample(row, x * 3 + 2);
					out[o + 3] = keyRgb && rawSample(row, x * 3) === keyRgb[0] && rawSample(row, x * 3 + 1) === keyRgb[1] && rawSample(row, x * 3 + 2) === keyRgb[2] ? 0 : 255;
					break;
				}

				case 3: {
					const index = sample(row, x);

					if (index * 3 + 2 >= palette.length) {
						throw new PngError('PNG palette index out of range');
					}

					out[o] = palette[index * 3];
					out[o + 1] = palette[index * 3 + 1];
					out[o + 2] = palette[index * 3 + 2];
					out[o + 3] = transparency && index < transparency.length ? transparency[index] : 255;
					break;
				}

				case 4: {
					const grey = sample(row, x * 2);
					out[o] = out[o + 1] = out[o + 2] = grey;
					out[o + 3] = sample(row, x * 2 + 1);
					break;
				}

				default: {
					out[o] = sample(row, x * 4);
					out[o + 1] = sample(row, x * 4 + 1);
					out[o + 2] = sample(row, x * 4 + 2);
					out[o + 3] = sample(row, x * 4 + 3);
				}
			}
		}
	}

	return { width, height, data: out };
}

// ---- Encoder --------------------------------------------------------------------------

function chunk(type, data) {
	const out = Buffer.alloc(12 + data.length);

	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, 'latin1');
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);

	return out;
}

/**
 * Encode an RGBA image as an 8-bit RGBA PNG.
 * @param {{ width: number, height: number, data: Buffer }} image
 */
function encodePng(image) {
	const { width, height, data } = checkImage(image);
	const stride = width * 4;
	const raw = Buffer.alloc(height * (stride + 1));

	// Filter type 1 (Sub) on every row: cheap and compresses icons well
	for (let y = 0; y < height; y++) {
		const rowStart = y * (stride + 1);
		raw[rowStart] = 1;

		for (let x = 0; x < stride; x++) {
			const value = data[y * stride + x];
			const left = x >= 4 ? data[y * stride + x - 4] : 0;
			raw[rowStart + 1 + x] = (value - left) & 0xFF;
		}
	}

	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8; // bit depth
	header[9] = 6; // RGBA
	header[10] = 0; // deflate
	header[11] = 0; // adaptive filtering
	header[12] = 0; // no interlace

	return Buffer.concat([
		SIGNATURE,
		chunk('IHDR', header),
		chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
		chunk('IEND', Buffer.alloc(0))
	]);
}

// ---- Image helpers --------------------------------------------------------------------

function checkImage(image) {
	if (!image || !Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1) {
		throw new PngError('Invalid image dimensions');
	}

	if (!Buffer.isBuffer(image.data) && !(image.data instanceof Uint8Array)) {
		throw new PngError('Image data must be a Buffer');
	}

	if (image.data.length !== image.width * image.height * 4) {
		throw new PngError(`Image data must be ${image.width * image.height * 4} bytes (${image.width}x${image.height} RGBA), got ${image.data.length}`);
	}

	return { width: image.width, height: image.height, data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength) };
}

function createImage(width, height, rgba = [0, 0, 0, 0]) {
	const data = Buffer.alloc(width * height * 4);

	for (let i = 0; i < data.length; i += 4) {
		data[i] = rgba[0];
		data[i + 1] = rgba[1];
		data[i + 2] = rgba[2];
		data[i + 3] = rgba[3];
	}

	return { width, height, data };
}

/** Nearest-neighbour resize. */
function resizeNearest(image, width, height) {
	const source = checkImage(image);
	const out = Buffer.alloc(width * height * 4);

	for (let y = 0; y < height; y++) {
		const sy = Math.min(source.height - 1, Math.floor(((y + 0.5) * source.height) / height));

		for (let x = 0; x < width; x++) {
			const sx = Math.min(source.width - 1, Math.floor(((x + 0.5) * source.width) / width));
			source.data.copy(out, (y * width + x) * 4, (sy * source.width + sx) * 4, (sy * source.width + sx) * 4 + 4);
		}
	}

	return { width, height, data: out };
}

/**
 * Box (area-average) resize with alpha weighting: every destination pixel is the
 * coverage-weighted average of the source pixels under it. Good for downscaling;
 * upscaling degrades gracefully to nearest-neighbour with blended edges.
 */
function resizeBox(image, width, height) {
	const source = checkImage(image);
	const out = Buffer.alloc(width * height * 4);
	const scaleX = source.width / width;
	const scaleY = source.height / height;

	for (let y = 0; y < height; y++) {
		const y0 = y * scaleY;
		const y1 = y0 + scaleY;

		for (let x = 0; x < width; x++) {
			const x0 = x * scaleX;
			const x1 = x0 + scaleX;
			let r = 0;
			let g = 0;
			let b = 0;
			let a = 0;
			let area = 0;

			for (let sy = Math.floor(y0); sy < Math.min(source.height, Math.ceil(y1)); sy++) {
				const coverY = Math.min(y1, sy + 1) - Math.max(y0, sy);

				for (let sx = Math.floor(x0); sx < Math.min(source.width, Math.ceil(x1)); sx++) {
					const weight = coverY * (Math.min(x1, sx + 1) - Math.max(x0, sx));
					const o = (sy * source.width + sx) * 4;
					const alpha = source.data[o + 3] * weight;

					r += source.data[o] * alpha;
					g += source.data[o + 1] * alpha;
					b += source.data[o + 2] * alpha;
					a += alpha;
					area += weight;
				}
			}

			const o = (y * width + x) * 4;

			if (a > 0) {
				out[o] = Math.round(r / a);
				out[o + 1] = Math.round(g / a);
				out[o + 2] = Math.round(b / a);
			}

			out[o + 3] = area > 0 ? Math.round(a / area) : 0;
		}
	}

	return { width, height, data: out };
}

/** Resize with mode 'box' (default) or 'nearest'. */
function resize(image, width, height, mode = 'box') {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) {
		throw new PngError('Invalid target size');
	}

	if (image.width === width && image.height === height) {
		return checkImage(image);
	}

	return mode === 'nearest' ? resizeNearest(image, width, height) : resizeBox(image, width, height);
}

/** Copy a region of an image (clamped to its bounds). */
function crop(image, left, top, width, height) {
	const source = checkImage(image);
	const out = Buffer.alloc(width * height * 4);

	for (let y = 0; y < height; y++) {
		const sy = Math.min(source.height - 1, Math.max(0, top + y));

		for (let x = 0; x < width; x++) {
			const sx = Math.min(source.width - 1, Math.max(0, left + x));
			source.data.copy(out, (y * width + x) * 4, (sy * source.width + sx) * 4, (sy * source.width + sx) * 4 + 4);
		}
	}

	return { width, height, data: out };
}

/** Draw `top` over `bottom` at (left, y) with source-over alpha blending. Returns a new image. */
function composite(bottom, top, left = 0, y = 0) {
	const base = checkImage(bottom);
	const over = checkImage(top);
	const out = Buffer.from(base.data);

	for (let ty = 0; ty < over.height; ty++) {
		const by = y + ty;

		if (by < 0 || by >= base.height) {
			continue;
		}

		for (let tx = 0; tx < over.width; tx++) {
			const bx = left + tx;

			if (bx < 0 || bx >= base.width) {
				continue;
			}

			const s = (ty * over.width + tx) * 4;
			const d = (by * base.width + bx) * 4;
			const sa = over.data[s + 3] / 255;
			const da = out[d + 3] / 255;
			const oa = sa + da * (1 - sa);

			for (let c = 0; c < 3; c++) {
				out[d + c] = oa > 0 ? Math.round((over.data[s + c] * sa + out[d + c] * da * (1 - sa)) / oa) : 0;
			}

			out[d + 3] = Math.round(oa * 255);
		}
	}

	return { width: base.width, height: base.height, data: out };
}

/**
 * Scale an image into width x height.
 *   fit:  keep the aspect ratio, letterbox with `background`
 *   fill: keep the aspect ratio, centre-crop to cover the whole area
 *   stretch: ignore the aspect ratio
 * background: [r, g, b, a] (default transparent)
 */
function fitImage(image, width, height, { mode = 'fit', background = [0, 0, 0, 0] } = {}) {
	const source = checkImage(image);

	if (mode === 'stretch' || (source.width * height === source.height * width)) {
		return composite(createImage(width, height, background), resize(source, width, height));
	}

	if (mode === 'fill') {
		// Crop the source to the target aspect ratio, then scale
		const sourceRatio = source.width / source.height;
		const targetRatio = width / height;
		let cropWidth = source.width;
		let cropHeight = source.height;

		if (sourceRatio > targetRatio) {
			cropWidth = Math.max(1, Math.round(source.height * targetRatio));
		} else {
			cropHeight = Math.max(1, Math.round(source.width / targetRatio));
		}

		const cropped = crop(source, Math.floor((source.width - cropWidth) / 2), Math.floor((source.height - cropHeight) / 2), cropWidth, cropHeight);

		return composite(createImage(width, height, background), resize(cropped, width, height));
	}

	const scale = Math.min(width / source.width, height / source.height);
	const scaledWidth = Math.max(1, Math.round(source.width * scale));
	const scaledHeight = Math.max(1, Math.round(source.height * scale));
	const scaled = resize(source, scaledWidth, scaledHeight);

	return composite(createImage(width, height, background), scaled, Math.floor((width - scaledWidth) / 2), Math.floor((height - scaledHeight) / 2));
}

/** Parse "#rrggbb" / "#rrggbbaa" / "transparent" into [r, g, b, a]; null when invalid. */
function parseColor(text) {
	if (text === 'transparent') {
		return [0, 0, 0, 0];
	}

	const match = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(text || '').trim());

	if (!match) {
		return null;
	}

	const value = parseInt(match[1], 16);

	return [(value >> 16) & 0xFF, (value >> 8) & 0xFF, value & 0xFF, match[2] ? parseInt(match[2], 16) : 255];
}

module.exports = {
	PngError,
	MAX_PIXELS,
	crc32,
	isPng,
	decodePng,
	encodePng,
	createImage,
	resize,
	resizeBox,
	resizeNearest,
	crop,
	composite,
	fitImage,
	parseColor,
	checkImage
};
