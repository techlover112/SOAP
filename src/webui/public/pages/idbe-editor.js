// Graphical IDBE editor, used by the Icons (IDBE) page (./idbe.js).
//
// Opens a stored icon, one freshly fetched from the upstream (Nintendo) server,
// a local .idbe file, or starts from scratch. Edits title ID, version, key type
// and the 16 language slots (short name, long name, publisher); replaces the
// icon with any image the browser can decode, drawn on a <canvas> and fitted
// (letterbox) or filled (centre-crop) to the platform size; previews it at 1x,
// zoomed and as a HOME Menu-style tile; then saves through POST /api/idbe/build
// (raw RGBA pixels from the canvas) or downloads the .idbe without saving.
//
// Existing files are always sent back as "baseFile": the server keeps their
// unknown header fields, trailing bytes, unchanged strings and (unless replaced)
// the icon byte-for-byte.
//
// This module has no default export, so the page loader does not list it as a page.

import { api, upload, h, modal, button, badge, mono, toast, confirmDialog, errorBox, loading, mount, fmt } from '../lib.js';

const USED_LANGUAGES = 12;
const FIELD_LIMITS = { shortName: 63, longName: 127, publisher: 63 };
const PLATFORM_NAMES = { wup: 'Wii U', ctr: '3DS' };
const FALLBACK_SIZES = {
	wup: { icon: { width: 128, height: 128 }, smallIcon: null },
	ctr: { icon: { width: 48, height: 48 }, smallIcon: { width: 24, height: 24 } }
};
const TITLE_PREFIX = { wup: '0005', ctr: '0004' };

// ---- Byte helpers --------------------------------------------------------------------------

export function bytesToBase64(bytes) {
	let text = '';

	for (let i = 0; i < bytes.length; i += 0x8000) {
		text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	}

	return btoa(text);
}

export function base64ToBytes(text) {
	const binary = atob(text);
	const out = new Uint8Array(binary.length);

	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}

	return out;
}

/** Draw raw RGBA ({ width, height, rgba: base64 | Uint8Array }) onto a canvas of the same size. */
export function drawRgba(canvas, image) {
	const bytes = typeof image.rgba === 'string' ? base64ToBytes(image.rgba) : image.rgba;

	canvas.width = image.width;
	canvas.height = image.height;
	canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength), image.width, image.height), 0, 0);

	return canvas;
}

/** Save bytes as a download (no server round trip). */
export function saveBytes(bytes, fileName) {
	const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
	const link = h('a', { href: url, download: fileName });

	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * Decode any image file the browser understands (PNG, JPEG, GIF, WebP, BMP, AVIF, SVG...).
 * createImageBitmap first; falls back to an <img> loaded from a data: URL (allowed by the CSP).
 */
async function decodeImageFile(file) {
	try {
		return await createImageBitmap(file);
	} catch {
		const url = await new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(reader.result);
			reader.onerror = () => reject(new Error('Could not read the file'));
			reader.readAsDataURL(file);
		});
		const image = new Image();

		await new Promise((resolve, reject) => {
			image.onload = resolve;
			image.onerror = () => reject(new Error(`${file.name || 'This file'} is not an image your browser can decode`));
			image.src = url;
		});

		if (!image.naturalWidth || !image.naturalHeight) {
			throw new Error('The image has no size (SVG files need width and height attributes)');
		}

		return image;
	}
}

function sourceSize(source) {
	return { width: source.naturalWidth || source.width, height: source.naturalHeight || source.height };
}

/**
 * Draw `source` into a width x height canvas.
 * mode: fit (letterbox), fill (centre-crop) or stretch. background: CSS colour or null (transparent).
 */
function renderSource(canvas, source, width, height, { mode, background }) {
	canvas.width = width;
	canvas.height = height;

	const context = canvas.getContext('2d');
	const size = sourceSize(source);
	let sx = 0;
	let sy = 0;
	let sw = size.width;
	let sh = size.height;
	let dx = 0;
	let dy = 0;
	let dw = width;
	let dh = height;

	if (mode === 'fit') {
		const scale = Math.min(width / size.width, height / size.height);
		dw = Math.max(1, Math.round(size.width * scale));
		dh = Math.max(1, Math.round(size.height * scale));
		dx = Math.floor((width - dw) / 2);
		dy = Math.floor((height - dh) / 2);
	} else if (mode === 'fill') {
		const scale = Math.max(width / size.width, height / size.height);
		sw = width / scale;
		sh = height / scale;
		sx = (size.width - sw) / 2;
		sy = (size.height - sh) / 2;
	}

	context.clearRect(0, 0, width, height);

	if (background) {
		context.fillStyle = background;
		context.fillRect(0, 0, width, height);
	}

	context.imageSmoothingEnabled = true;
	context.imageSmoothingQuality = 'high';
	context.drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh);

	return canvas;
}

function blank(canvas, width, height, background) {
	canvas.width = width;
	canvas.height = height;

	const context = canvas.getContext('2d');
	context.clearRect(0, 0, width, height);

	if (background) {
		context.fillStyle = background;
		context.fillRect(0, 0, width, height);
	}
}

/** Copy a canvas into a bigger one with pixelated scaling (the zoomed preview). */
function zoomInto(target, source, zoom) {
	target.width = source.width * zoom;
	target.height = source.height * zoom;

	const context = target.getContext('2d');
	context.imageSmoothingEnabled = false;
	context.clearRect(0, 0, target.width, target.height);
	context.drawImage(source, 0, 0, target.width, target.height);
}

function canvasRgba(canvas) {
	const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;

	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

// ---- Loading the document ----------------------------------------------------------------

function emptyNames() {
	return Array.from({ length: 16 }, () => ({ shortName: '', longName: '', publisher: '' }));
}

/** Editor document from an API detail response ({ platform, titleId, version, names, icon, ... }). */
function documentFromDetail(detail, rawBase64, origin) {
	return {
		platform: detail.platform,
		titleId: detail.titleId,
		version: detail.version,
		keyType: detail.keyType,
		names: detail.names.map(entry => ({ shortName: entry.shortName, longName: entry.longName, publisher: entry.publisher })),
		header: detail.header,
		trailing: detail.trailing,
		hashOk: detail.hashOk,
		iconError: detail.iconError,
		original: detail.icon ? { icon: detail.icon, smallIcon: detail.smallIcon } : null,
		baseFile: rawBase64 || null,
		origin
	};
}

async function loadDocument(source) {
	switch (source.kind) {
		case 'stored': {
			const detail = await api.get(`idbe/${source.platform}/${source.titleId}`, { version: source.version, raw: 1 });

			return documentFromDetail(detail, detail.raw, { kind: 'stored', platform: source.platform, titleId: source.titleId, version: source.version, label: detail.file });
		}

		case 'nintendo': {
			const result = await api.post(`idbe/${source.platform}/${source.titleId}/mirror`, { version: source.version, store: false });

			return documentFromDetail(result.detail, result.file, { kind: 'nintendo', label: result.url });
		}

		case 'file': {
			const detail = await upload('idbe/parse', source.file, { method: 'POST', query: { platform: source.platform } });
			const bytes = new Uint8Array(await source.file.arrayBuffer());

			return documentFromDetail(detail, bytesToBase64(bytes), { kind: 'file', label: source.file.name });
		}

		default: {
			const platform = source.platform || 'wup';

			return {
				platform,
				titleId: source.titleId || '',
				version: 0,
				keyType: 0,
				names: emptyNames(),
				header: null,
				trailing: null,
				hashOk: true,
				iconError: null,
				original: null,
				baseFile: null,
				origin: { kind: 'new', label: 'New icon' }
			};
		}
	}
}

// ---- Editor ---------------------------------------------------------------------------------

/**
 * Open the editor.
 * @param {object} options
 * @param {object} options.config GET /api/idbe/config
 * @param {object} options.source { kind: 'new' | 'stored' | 'nintendo' | 'file', platform, titleId, version, file }
 * @param {function} [options.onSaved] called after a successful save
 */
export async function openIdbeEditor({ config, source, onSaved }) {
	const languages = config.languages;
	const sizes = Object.fromEntries(config.platforms.map(entry => [entry.platform, { icon: entry.icon, smallIcon: entry.smallIcon }]));
	const sizeOf = platform => sizes[platform] || FALLBACK_SIZES[platform];

	// Show the dialog at once with a loading state; the actions work once the file is loaded
	const body = h('div', { class: 'idbe-editor' }, loading(source.kind === 'nintendo' ? 'Downloading from the upstream server…' : 'Loading…'));
	const editor = { save: null, downloadOnly: null, cleanup: () => {} };
	const busy = { saving: false };
	const dialog = modal({
		title: 'IDBE editor',
		wide: true,
		content: body,
		onClose: () => editor.cleanup(),
		actions: [
			{ label: 'Cancel', onClick: close => close() },
			{ label: 'Download .idbe', onClick: () => editor.downloadOnly && editor.downloadOnly() },
			{ label: 'Save', kind: 'primary', onClick: () => editor.save && editor.save() }
		]
	});

	dialog.element.classList.add('idbe-editor-modal');

	let doc;

	try {
		doc = await loadDocument(source);
	} catch (error) {
		mount(body, errorBox(error));
		return dialog;
	}

	const state = {
		...doc,
		versioned: source.kind === 'stored' && source.version !== null && source.version !== undefined,
		language: 1,
		image: null, // decoded replacement image (ImageBitmap or <img>)
		imageName: null,
		mode: 'fit',
		transparent: doc.platform === 'wup',
		background: '#ffffff'
	};

	// ---- Canvases ----
	const iconCanvas = h('canvas', { class: 'idbe-canvas checker', title: 'Icon at 1x' });
	const smallCanvas = h('canvas', { class: 'idbe-canvas checker', title: '3DS small icon (24x24) at 1x' });
	const zoomCanvas = h('canvas', { class: 'idbe-canvas checker zoom', title: 'Zoomed' });
	const smallZoomCanvas = h('canvas', { class: 'idbe-canvas checker zoom', title: 'Small icon, zoomed' });
	const tileCanvas = h('canvas', { class: 'idbe-tile-icon' });

	// ---- Form controls ----
	const platformSelect = h('select', { disabled: state.origin.kind !== 'new' },
		config.platforms.map(entry => h('option', { value: entry.platform, selected: entry.platform === state.platform }, entry.name)));
	const titleIdInput = h('input', { type: 'text', class: 'mono', value: state.titleId, maxlength: 16, placeholder: `${TITLE_PREFIX[state.platform]}0000XXXXXXXX`, spellcheck: 'false' });
	const versionInput = h('input', { type: 'number', min: 0, max: 4294967295, step: 1, value: state.version });
	const keySelect = h('select', {}, config.keyTypes.map(type => h('option', { value: type, selected: type === state.keyType }, `Key ${type}`)));
	const versionedInput = h('input', { type: 'checkbox', checked: state.versioned });
	const storeName = h('code', { class: 'mono' });

	const languageList = h('div', { class: 'idbe-languages', role: 'tablist' });
	const shortInput = h('input', { type: 'text', maxlength: FIELD_LIMITS.shortName });
	const longInput = h('textarea', { rows: 2, maxlength: FIELD_LIMITS.longName });
	const publisherInput = h('input', { type: 'text', maxlength: FIELD_LIMITS.publisher });
	const counters = { shortName: h('small'), longName: h('small'), publisher: h('small') };
	const languageTitle = h('h3');

	const fileInput = h('input', { type: 'file', accept: 'image/*', hidden: true });
	const dropzone = h('div', { class: 'dropzone idbe-drop', tabindex: 0 },
		h('strong', 'Drop an image here'), ' or ', h('button', { type: 'button', class: 'btn small', onClick: () => fileInput.click() }, 'choose a file'),
		h('div', { class: 'muted' }, 'PNG, JPEG, GIF, WebP… any image your browser can open. You can also paste an image.'));
	const imageInfo = h('div', { class: 'muted idbe-image-info' });
	const modeInputs = ['fit', 'fill', 'stretch'].map(mode => h('input', { type: 'radio', name: 'idbe-fit', value: mode, checked: mode === state.mode }));
	const backgroundInput = h('input', { type: 'color', value: state.background });
	const transparentInput = h('input', { type: 'checkbox', checked: state.transparent });
	const transparentLabel = h('label', { class: 'idbe-inline' }, transparentInput, ' Transparent background');
	const revertButton = button('Keep the original icon', () => {
		state.image = null;
		state.imageName = null;
		renderIcon();
	}, 'small');

	const tileShort = h('div', { class: 'idbe-tile-short' });
	const tileLong = h('div', { class: 'idbe-tile-long' });
	const tilePublisher = h('div', { class: 'idbe-tile-publisher' });
	const tileLanguage = h('div', { class: 'idbe-tile-language muted' });
	const errorLine = h('div', { class: 'form-error', hidden: true });

	// ---- Behaviour ----
	const currentSize = () => sizeOf(state.platform);
	const backgroundColour = () => (state.platform === 'ctr' || !state.transparent ? state.background : null);

	function renderIcon() {
		const { icon, smallIcon } = currentSize();

		if (state.image) {
			renderSource(iconCanvas, state.image, icon.width, icon.height, { mode: state.mode, background: backgroundColour() });

			if (smallIcon) {
				renderSource(smallCanvas, state.image, smallIcon.width, smallIcon.height, { mode: state.mode, background: backgroundColour() });
			}

			const size = sourceSize(state.image);
			imageInfo.textContent = `New icon from ${state.imageName || 'image'} (${size.width}×${size.height}) → ${icon.width}×${icon.height}${smallIcon ? ` + ${smallIcon.width}×${smallIcon.height}` : ''}`;
		} else if (state.original && state.original.icon && state.original.icon.width === icon.width) {
			drawRgba(iconCanvas, state.original.icon);

			if (smallIcon && state.original.smallIcon) {
				drawRgba(smallCanvas, state.original.smallIcon);
			}

			imageInfo.textContent = 'Original icon (kept byte-for-byte unless you choose a new image).';
		} else {
			blank(iconCanvas, icon.width, icon.height, state.platform === 'ctr' ? '#ffffff' : null);

			if (smallIcon) {
				blank(smallCanvas, smallIcon.width, smallIcon.height, '#ffffff');
			}

			imageInfo.textContent = state.iconError ? `The original icon could not be decoded (${state.iconError}); choose an image.` : 'No icon yet: choose an image.';
		}

		zoomInto(zoomCanvas, iconCanvas, state.platform === 'wup' ? 2 : 4);
		smallCanvas.hidden = !smallIcon;
		smallZoomCanvas.hidden = !smallIcon;

		if (smallIcon) {
			zoomInto(smallZoomCanvas, smallCanvas, 4);
		}

		zoomInto(tileCanvas, iconCanvas, 1);
		tileCanvas.className = `idbe-tile-icon ${state.platform}`;
		revertButton.hidden = !(state.image && state.original);
		transparentLabel.hidden = state.platform !== 'wup';
		backgroundInput.disabled = state.platform === 'wup' && state.transparent;
	}

	function renderLanguages() {
		mount(languageList, languages.map(language => {
			const entry = state.names[language.index];
			const filled = entry.shortName || entry.longName || entry.publisher;
			const unused = language.index >= USED_LANGUAGES;

			return h('button', {
				type: 'button',
				role: 'tab',
				class: ['idbe-language', language.index === state.language ? 'active' : '', unused ? 'unused' : ''],
				onClick: () => {
					state.language = language.index;
					renderLanguages();
					renderFields();
				}
			}, h('span', { class: ['dot', filled ? 'filled' : ''] }), unused ? `Slot ${language.index} (unused)` : language.name);
		}));
	}

	function renderFields() {
		const entry = state.names[state.language];
		const language = languages[state.language];

		languageTitle.textContent = `${language.name}${language.code ? ` (${language.code})` : ''} — slot ${language.index}`;
		shortInput.value = entry.shortName;
		longInput.value = entry.longName;
		publisherInput.value = entry.publisher;
		renderCounters();
		renderTile();
	}

	function renderCounters() {
		for (const key of Object.keys(FIELD_LIMITS)) {
			counters[key].textContent = `${state.names[state.language][key].length} / ${FIELD_LIMITS[key]}`;
		}
	}

	function renderTile() {
		const entry = state.names[state.language];

		tileShort.textContent = entry.shortName || '(no short name)';
		tileLong.textContent = entry.longName || '(no long name)';
		tilePublisher.textContent = entry.publisher || '(no publisher)';
		tileLanguage.textContent = languages[state.language].name;
		tileShort.classList.toggle('muted', !entry.shortName);
		tileLong.classList.toggle('muted', !entry.longName);
		tilePublisher.classList.toggle('muted', !entry.publisher);
	}

	function renderStoreName() {
		const id = titleIdInput.value.trim().toUpperCase() || 'TITLEID';
		const version = versionInput.value === '' ? '0' : versionInput.value;
		storeName.textContent = `titles/${state.platform}/idbe/${id}${versionedInput.checked ? `-${version}` : ''}.idbe`;
	}

	const updateField = key => event => {
		state.names[state.language][key] = event.target.value;
		renderCounters();
		renderTile();
		renderLanguages();
	};

	shortInput.addEventListener('input', updateField('shortName'));
	longInput.addEventListener('input', updateField('longName'));
	publisherInput.addEventListener('input', updateField('publisher'));

	platformSelect.addEventListener('change', () => {
		state.platform = platformSelect.value;
		state.transparent = state.platform === 'wup';
		transparentInput.checked = state.transparent;
		titleIdInput.placeholder = `${TITLE_PREFIX[state.platform]}0000XXXXXXXX`;
		renderIcon();
		renderStoreName();
	});
	titleIdInput.addEventListener('input', renderStoreName);
	versionInput.addEventListener('input', renderStoreName);
	versionedInput.addEventListener('change', renderStoreName);

	for (const input of modeInputs) {
		input.addEventListener('change', () => {
			state.mode = input.value;
			renderIcon();
		});
	}

	backgroundInput.addEventListener('input', () => {
		state.background = backgroundInput.value;
		renderIcon();
	});
	transparentInput.addEventListener('change', () => {
		state.transparent = transparentInput.checked;
		renderIcon();
	});

	async function useImageFile(file) {
		if (!file) {
			return;
		}

		try {
			state.image = await decodeImageFile(file);
			state.imageName = file.name || 'pasted image';
			renderIcon();
		} catch (error) {
			toast(error.message, 'error');
		}
	}

	fileInput.addEventListener('change', () => {
		useImageFile(fileInput.files[0]);
		fileInput.value = '';
	});
	dropzone.addEventListener('dragover', event => {
		event.preventDefault();
		dropzone.classList.add('over');
	});
	dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'));
	dropzone.addEventListener('drop', event => {
		event.preventDefault();
		dropzone.classList.remove('over');
		const file = [...(event.dataTransfer.files || [])].find(entry => entry.type.startsWith('image/')) || event.dataTransfer.files[0];
		useImageFile(file);
	});
	dropzone.addEventListener('keydown', event => {
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			fileInput.click();
		}
	});

	const onPaste = event => {
		const item = [...(event.clipboardData ? event.clipboardData.items : [])].find(entry => entry.kind === 'file' && entry.type.startsWith('image/'));

		if (item) {
			event.preventDefault();
			useImageFile(item.getAsFile());
		}
	};
	document.addEventListener('paste', onPaste);

	const copyLanguage = async onlyEmpty => {
		const from = state.names[state.language];
		const name = languages[state.language].name;

		if (!onlyEmpty && !await confirmDialog(`Copy the ${name} names to all ${USED_LANGUAGES} languages? Their current text is replaced.`, { title: 'Copy to all languages', confirmLabel: 'Copy' })) {
			return;
		}

		let count = 0;

		for (let index = 0; index < USED_LANGUAGES; index++) {
			const entry = state.names[index];

			if (index === state.language || (onlyEmpty && (entry.shortName || entry.longName || entry.publisher))) {
				continue;
			}

			state.names[index] = { ...from };
			count++;
		}

		renderLanguages();
		toast(`Copied to ${count} language(s)`, 'info');
	};

	const clearLanguage = () => {
		state.names[state.language] = { shortName: '', longName: '', publisher: '' };
		renderFields();
		renderLanguages();
	};

	// ---- Build request ----
	function buildBody(store) {
		const titleId = titleIdInput.value.trim().replace(/^0x/i, '').toUpperCase();
		const version = versionInput.value === '' ? 0 : Number(versionInput.value);

		if (!/^[0-9A-F]{16}$/.test(titleId)) {
			throw new Error('The title ID must be 16 hex digits');
		}

		if (!Number.isInteger(version) || version < 0 || version > 4294967295) {
			throw new Error('The version must be a whole number from 0 to 4294967295');
		}

		for (const [index, entry] of state.names.entries()) {
			for (const [key, limit] of Object.entries(FIELD_LIMITS)) {
				if (entry[key].length > limit) {
					throw new Error(`${languages[index].name}: ${key} is longer than ${limit} characters`);
				}
			}
		}

		const body = {
			platform: state.platform,
			titleId,
			version,
			keyType: Number(keySelect.value),
			names: state.names.map((entry, language) => ({ language, ...entry })),
			store,
			storeVersion: versionedInput.checked ? version : null
		};

		if (state.baseFile) {
			body.baseFile = state.baseFile;
		}

		// Only send pixels for a new image: an existing file keeps its icon bytes, and a
		// new file without an image gets a blank icon from the server
		const { icon, smallIcon } = currentSize();

		if (state.image) {
			body.iconRgba = bytesToBase64(canvasRgba(iconCanvas));
			body.iconWidth = icon.width;
			body.iconHeight = icon.height;

			if (smallIcon) {
				body.smallIconRgba = bytesToBase64(canvasRgba(smallCanvas));
				body.smallIconWidth = smallIcon.width;
				body.smallIconHeight = smallIcon.height;
			}
		}

		return body;
	}

	const fileNameFor = body => `${body.titleId}${body.storeVersion !== null ? `-${body.storeVersion}` : ''}.idbe`;

	// One save at a time (the Save button can be clicked again while a request runs)
	function save() {
		if (busy.saving) {
			return;
		}

		busy.saving = true;
		saveNow().finally(() => {
			busy.saving = false;
		});
	}

	async function saveNow() {
		errorLine.hidden = true;

		try {
			const body = buildBody(true);
			// Updates and DLC use the base title's icon (the server stores it there too)
			body.titleId = body.titleId.replace(/^(0005|0004)(000E|000C|008C)/i, '$10000');
			const origin = state.origin;
			const sameFile = origin.kind === 'stored' && origin.platform === body.platform && origin.titleId === body.titleId
				&& (origin.version === null || origin.version === undefined ? null : Number(origin.version)) === body.storeVersion;

			if (!sameFile) {
				const { items } = await api.get('idbe', { platform: body.platform, search: body.titleId });
				const exists = items.some(item => item.titleId === body.titleId && item.version === body.storeVersion);

				if (exists && !await confirmDialog(`${fileNameFor(body)} already exists for the ${PLATFORM_NAMES[body.platform]}. Replace it?`, { title: 'Replace icon?', confirmLabel: 'Replace', danger: true })) {
					return;
				}
			}

			const result = await api.post('idbe/build', body);
			toast(`Saved ${result.stored.file}`);
			dialog.close();

			if (onSaved) {
				onSaved(result);
			}
		} catch (error) {
			errorLine.textContent = error.message;
			errorLine.hidden = false;
		}
	}

	async function downloadOnly() {
		errorLine.hidden = true;

		try {
			const body = buildBody(false);
			const result = await api.post('idbe/build', body);
			saveBytes(base64ToBytes(result.file), fileNameFor(body));
		} catch (error) {
			errorLine.textContent = error.message;
			errorLine.hidden = false;
		}
	}

	// The modal calls this however it closes (Cancel, Esc, ×, backdrop)
	editor.cleanup = () => document.removeEventListener('paste', onPaste);
	editor.save = save;
	editor.downloadOnly = downloadOnly;

	// ---- Layout ----
	const headerInfo = state.header ? h('details', { class: 'idbe-header-info' },
		h('summary', 'Header fields (kept as they are)'),
		h('dl', { class: 'deflist' },
			h('dt', 'SHA-256'), h('dd', state.hashOk ? badge('valid', 'ok') : badge('mismatch', 'error')),
			Object.entries(state.header).map(([key, value]) => [h('dt', key), h('dd', mono(value))]),
			state.trailing ? [h('dt', 'Trailing bytes'), h('dd', mono(state.trailing))] : null)) : null;

	const field = (label, input, extra) => h('label', { class: 'field' }, h('span', label), input, extra || null);

	mount(body,
		h('div', { class: 'idbe-editor-source muted' },
			badge({ new: 'New', stored: 'Stored', nintendo: 'From upstream', file: 'Local file' }[state.origin.kind] || state.origin.kind, state.origin.kind === 'nintendo' ? 'info' : 'muted'),
			' ', state.origin.label || ''),
		h('div', { class: 'idbe-editor-grid' },
			h('div', { class: 'idbe-editor-main' },
				h('div', { class: 'idbe-row' },
					field('Platform', platformSelect),
					field('Title ID', titleIdInput),
					field('Title version', versionInput),
					field('Key type', keySelect, h('small', 'AES key used to encrypt the file (0-3)'))),
				h('label', { class: 'field checkbox' }, versionedInput, h('span', 'Save as a version-specific file'),
					h('small', 'Consoles ask for <TITLEID>-<version>.idbe first; ', storeName)),
				h('h3', 'Names'),
				h('div', { class: 'idbe-names' },
					languageList,
					h('div', { class: 'idbe-name-fields' },
						languageTitle,
						field('Short name', shortInput, counters.shortName),
						field('Long name', longInput, h('small', 'Line breaks are kept. ', counters.longName)),
						field('Publisher', publisherInput, counters.publisher),
						h('div', { class: 'toolbar' },
							button('Copy this language to all', () => copyLanguage(false), 'small'),
							button('Copy to empty languages', () => copyLanguage(true), 'small'),
							button('Clear', clearLanguage, 'small')))),
				headerInfo),
			h('div', { class: 'idbe-editor-side' },
				h('h3', 'Icon'),
				dropzone,
				fileInput,
				h('div', { class: 'idbe-fit' },
					h('label', { class: 'idbe-inline' }, modeInputs[0], ' Fit (letterbox)'),
					h('label', { class: 'idbe-inline' }, modeInputs[1], ' Fill (crop)'),
					h('label', { class: 'idbe-inline' }, modeInputs[2], ' Stretch')),
				h('div', { class: 'idbe-fit' },
					transparentLabel,
					h('label', { class: 'idbe-inline' }, 'Background ', backgroundInput)),
				imageInfo,
				revertButton,
				h('div', { class: 'idbe-previews' },
					h('figure', iconCanvas, h('figcaption', '1x')),
					h('figure', smallCanvas, h('figcaption', '24×24')),
					h('figure', zoomCanvas, h('figcaption', 'zoomed')),
					h('figure', smallZoomCanvas, h('figcaption', '24×24 zoomed'))),
				h('h3', 'Preview'),
				h('div', { class: 'idbe-tile' },
					tileCanvas,
					h('div', { class: 'idbe-tile-text' }, tileShort, tileLong, tilePublisher, tileLanguage)))),
		errorLine);

	renderLanguages();
	renderFields();
	renderIcon();
	renderStoreName();
	titleIdInput.focus();

	return dialog;
}

/** Small helper for the page: when a file was last changed. */
export function describeItem(item) {
	return `${fmt.bytes(item.size)} · ${fmt.date(item.modifiedAt)}`;
}
