// Shared front-end toolkit for the admin pages (plain ES modules, no build step).
//
// Pages live in ./pages/<name>.js and export default:
//   { id: 'titles', title: 'Titles', group: 'Content', order: 20, async render(root, route) {} }
// route = { id, path: [extra path segments], query: URLSearchParams }
// Navigate with navigate('#/titles/123?x=1').
//
// Always build DOM with h() (text is never parsed as HTML).

const state = {
	csrfToken: null,
	onUnauthorized: null
};

export function setCsrfToken(token) {
	state.csrfToken = token;
}

export function setUnauthorizedHandler(handler) {
	state.onUnauthorized = handler;
}

// ---- API -------------------------------------------------------------------------

export class ApiError extends Error {
	constructor(status, message, details) {
		super(message);
		this.status = status;
		this.details = details;
	}
}

function apiUrl(path, query) {
	const clean = String(path).replace(/^\/+/, '');
	let url = `api/${clean}`;

	if (query) {
		const params = new URLSearchParams();

		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined && value !== null && value !== '') {
				params.set(key, value);
			}
		}

		const text = params.toString();

		if (text) {
			url += (url.includes('?') ? '&' : '?') + text;
		}
	}

	return url;
}

/** Absolute URL for an API path (for links/downloads). */
export function apiHref(path, query) {
	return new URL(apiUrl(path, query), document.baseURI).toString();
}

/**
 * Call the admin API. Returns parsed JSON (or null for empty responses).
 * @param {string} method GET/POST/PUT/PATCH/DELETE
 * @param {string} path relative to /api, e.g. "titles/12"
 * @param {object} [body] JSON body
 * @param {object} [query] query string values
 */
export async function api(method, path, body, query) {
	const headers = { Accept: 'application/json' };
	const options = { method, headers, credentials: 'same-origin' };

	if (body !== undefined) {
		headers['Content-Type'] = 'application/json';
		options.body = JSON.stringify(body);
	}

	if (method !== 'GET' && state.csrfToken) {
		headers['X-CSRF-Token'] = state.csrfToken;
	}

	const response = await fetch(apiUrl(path, query), options);
	const text = await response.text();
	let data = null;

	if (text) {
		try {
			data = JSON.parse(text);
		} catch {
			data = { error: text };
		}
	}

	if (!response.ok) {
		if (response.status === 401 && state.onUnauthorized && !path.startsWith('auth/')) {
			state.onUnauthorized();
		}

		throw new ApiError(response.status, (data && data.error) || `${response.status} ${response.statusText}`, data && data.details);
	}

	return data;
}

api.get = (path, query) => api('GET', path, undefined, query);
api.post = (path, body, query) => api('POST', path, body === undefined ? {} : body, query);
api.put = (path, body, query) => api('PUT', path, body === undefined ? {} : body, query);
api.patch = (path, body, query) => api('PATCH', path, body === undefined ? {} : body, query);
api.del = (path, query) => api('DELETE', path, undefined, query);

/**
 * Upload a File/Blob as the raw request body (streams on the server; fine for multi-GB files).
 * Resolves with the parsed JSON response.
 * @param {string} path API path, e.g. "cdn/file"
 * @param {Blob} blob
 * @param {object} [options] { method = 'PUT', query, onProgress(fraction) }
 */
export function upload(path, blob, options = {}) {
	return new Promise((resolve, reject) => {
		const request = new XMLHttpRequest();

		request.open(options.method || 'PUT', apiUrl(path, options.query));
		request.setRequestHeader('Content-Type', 'application/octet-stream');
		request.setRequestHeader('Accept', 'application/json');

		if (state.csrfToken) {
			request.setRequestHeader('X-CSRF-Token', state.csrfToken);
		}

		if (options.onProgress) {
			request.upload.onprogress = event => {
				if (event.lengthComputable) {
					options.onProgress(event.loaded / event.total);
				}
			};
		}

		request.onload = () => {
			let data = null;

			try {
				data = request.responseText ? JSON.parse(request.responseText) : null;
			} catch {
				data = { error: request.responseText };
			}

			if (request.status >= 200 && request.status < 300) {
				resolve(data);
			} else {
				if (request.status === 401 && state.onUnauthorized) {
					state.onUnauthorized();
				}

				reject(new ApiError(request.status, (data && data.error) || `Upload failed (${request.status})`));
			}
		};

		request.onerror = () => reject(new ApiError(0, 'Network error during upload'));
		request.send(blob);
	});
}

/** Download a file from the API (uses the session cookie). */
export function download(path, query) {
	const link = h('a', { href: apiHref(path, query), download: '' });
	document.body.append(link);
	link.click();
	link.remove();
}

// ---- DOM -------------------------------------------------------------------------

/**
 * Create an element.
 *   h('button', { class: 'primary', onClick: fn, disabled: true }, 'Save')
 * attrs: class (string or array), style (object), dataset (object), on<Event> handlers,
 * any other attribute (false/null/undefined skip it). Children: strings, numbers,
 * Nodes, arrays (flattened), null/undefined/false (skipped).
 */
export function h(tag, attrs, ...children) {
	const element = document.createElement(tag);

	if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
		children.unshift(attrs);
		attrs = null;
	}

	for (const [key, value] of Object.entries(attrs || {})) {
		if (value === undefined || value === null || value === false) {
			continue;
		}

		if (key === 'class') {
			element.className = Array.isArray(value) ? value.filter(Boolean).join(' ') : value;
		} else if (key === 'style' && typeof value === 'object') {
			Object.assign(element.style, value);
		} else if (key === 'dataset') {
			Object.assign(element.dataset, value);
		} else if (key.startsWith('on') && typeof value === 'function') {
			element.addEventListener(key.slice(2).toLowerCase(), value);
		} else if (key === 'value' && 'value' in element) {
			element.value = value;
		} else if (key === 'checked' || key === 'selected' || key === 'multiple' || key === 'indeterminate') {
			element[key] = Boolean(value);
		} else if (value === true) {
			element.setAttribute(key, '');
		} else {
			element.setAttribute(key, String(value));
		}
	}

	append(element, children);

	return element;
}

function append(parent, children) {
	for (const child of children) {
		if (child === null || child === undefined || child === false || child === true) {
			continue;
		}

		if (Array.isArray(child)) {
			append(parent, child);
		} else if (child instanceof Node) {
			parent.append(child);
		} else {
			parent.append(document.createTextNode(String(child)));
		}
	}
}

/** Replace an element's children. */
export function mount(parent, ...children) {
	parent.replaceChildren();
	append(parent, children);

	return parent;
}

// ---- Layout -----------------------------------------------------------------------

/** Page title bar with optional action buttons (Nodes). */
export function pageHeader(title, ...actions) {
	return h('div', { class: 'page-header' },
		h('h1', title),
		h('div', { class: 'actions' }, actions));
}

/** Titled card section. */
export function section(title, ...children) {
	return h('section', { class: 'card' }, title ? h('h2', title) : null, children);
}

/** Button helper: button('Save', onClick, 'primary') */
export function button(label, onClick, kind = '', attrs = {}) {
	return h('button', { type: 'button', class: ['btn', kind], onClick, ...attrs }, label);
}

/** Small coloured label. kind: ok | warn | error | info | muted */
export function badge(text, kind = 'muted') {
	return h('span', { class: ['badge', `badge-${kind}`] }, text);
}

/**
 * Tabs: tabs([{ id, label, render: async (panel) => {} }], activeId, onChange)
 */
export function tabs(items, activeId, onChange) {
	const bar = h('div', { class: 'tabs' });
	const panel = h('div', { class: 'tab-panel' });
	const show = async id => {
		const item = items.find(entry => entry.id === id) || items[0];

		for (const node of bar.children) {
			node.classList.toggle('active', node.dataset.id === item.id);
		}

		mount(panel, loading());

		try {
			mount(panel);
			await item.render(panel);
		} catch (error) {
			mount(panel, errorBox(error));
		}

		if (onChange) {
			onChange(item.id);
		}
	};

	for (const item of items) {
		bar.append(h('button', { type: 'button', class: 'tab', dataset: { id: item.id }, onClick: () => show(item.id) }, item.label));
	}

	show(activeId || (items[0] && items[0].id));

	return h('div', { class: 'tabs-wrap' }, bar, panel);
}

export function loading(text = 'Loading…') {
	return h('div', { class: 'loading' }, text);
}

export function errorBox(error) {
	return h('div', { class: 'error-box' }, error && error.message ? error.message : String(error));
}

export function emptyState(text) {
	return h('div', { class: 'empty' }, text);
}

/** Key/value list: definitionList([['Title ID', '0005...'], ...]) */
export function definitionList(pairs) {
	return h('dl', { class: 'deflist' }, pairs.filter(Boolean).map(([key, value]) => [h('dt', key), h('dd', value === null || value === undefined || value === '' ? '—' : value)]));
}

// ---- Tables -----------------------------------------------------------------------

/**
 * Render a table.
 * columns: [{ key, label, render(row) -> Node|string, class, sortable }]
 * options: { rows, empty, onRowClick(row), rowClass(row) }
 */
export function table(columns, rows, options = {}) {
	if (!rows || !rows.length) {
		return emptyState(options.empty || 'Nothing here yet.');
	}

	const head = h('thead', h('tr', columns.map(column => h('th', { class: column.class }, column.label))));
	const body = h('tbody', rows.map(row => {
		const tr = h('tr', {
			class: [options.onRowClick ? 'clickable' : '', options.rowClass ? options.rowClass(row) : ''],
			onClick: options.onRowClick ? event => {
				if (!event.target.closest('button, a, input, select, label')) {
					options.onRowClick(row);
				}
			} : null
		}, columns.map(column => {
			const value = column.render ? column.render(row) : row[column.key];

			return h('td', { class: column.class }, value === null || value === undefined || value === '' ? '—' : value);
		}));

		return tr;
	}));

	return h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, head, body));
}

/**
 * Simple pager: pager({ total, limit, offset, onChange(offset) })
 */
export function pager({ total, limit, offset, onChange }) {
	if (total <= limit) {
		return null;
	}

	const page = Math.floor(offset / limit) + 1;
	const pages = Math.ceil(total / limit);

	return h('div', { class: 'pager' },
		button('‹ Prev', () => onChange(Math.max(0, offset - limit)), '', { disabled: offset <= 0 }),
		h('span', `Page ${page} of ${pages} (${total} total)`),
		button('Next ›', () => onChange(offset + limit), '', { disabled: offset + limit >= total }));
}

// ---- Forms ------------------------------------------------------------------------

/**
 * Build form inputs from field specs.
 * field: { name, label, type, value, options, required, placeholder, help, min, max, step, rows, pattern, readonly }
 * type: text | number | password | textarea | select | checkbox | json | file | date | datetime
 * options (select): array of values or { value, label }
 * Returns { element, getValues(), setError(message) }
 */
export function formFields(fields, values = {}) {
	const inputs = new Map();
	const container = h('div', { class: 'form-fields' });

	for (const field of fields) {
		const value = values[field.name] !== undefined ? values[field.name] : field.value;
		let input;

		switch (field.type) {
			case 'textarea':
			case 'json':
				input = h('textarea', {
					name: field.name,
					rows: field.rows || (field.type === 'json' ? 8 : 4),
					placeholder: field.placeholder,
					required: field.required,
					readonly: field.readonly,
					class: field.type === 'json' ? 'mono' : null
				});
				input.value = field.type === 'json' && value !== undefined && value !== null && typeof value !== 'string'
					? JSON.stringify(value, null, 2)
					: (value === undefined || value === null ? '' : String(value));
				break;

			case 'select':
				input = h('select', { name: field.name, required: field.required, disabled: field.readonly },
					(field.options || []).map(option => {
						const optionValue = typeof option === 'object' ? option.value : option;
						const optionLabel = typeof option === 'object' ? option.label : option;

						return h('option', { value: optionValue === null ? '' : optionValue, selected: String(optionValue) === String(value) }, optionLabel);
					}));
				break;

			case 'checkbox':
				input = h('input', { type: 'checkbox', name: field.name, checked: Boolean(value), disabled: field.readonly });
				break;

			case 'file':
				input = h('input', { type: 'file', name: field.name, required: field.required, multiple: field.multiple, accept: field.accept });
				break;

			case 'datetime':
				input = h('input', { type: 'datetime-local', name: field.name, required: field.required, readonly: field.readonly });

				if (value) {
					const date = new Date(Number(value));
					input.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
				}

				break;

			default:
				input = h('input', {
					type: field.type || 'text',
					name: field.name,
					value: value === undefined || value === null ? '' : value,
					required: field.required,
					placeholder: field.placeholder,
					min: field.min,
					max: field.max,
					step: field.step,
					pattern: field.pattern,
					readonly: field.readonly,
					class: field.mono ? 'mono' : null,
					autocomplete: field.autocomplete || 'off'
				});
		}

		inputs.set(field.name, { field, input });

		const label = field.type === 'checkbox'
			? h('label', { class: 'field checkbox' }, input, h('span', field.label), field.help ? h('small', field.help) : null)
			: h('label', { class: 'field' }, h('span', field.label, field.required ? ' *' : ''), input, field.help ? h('small', field.help) : null);

		container.append(label);
	}

	const errorLine = h('div', { class: 'form-error', hidden: true });
	container.append(errorLine);

	return {
		element: container,
		inputs,
		setError(message) {
			errorLine.hidden = !message;
			errorLine.textContent = message || '';
		},
		getValues() {
			const out = {};

			for (const [name, { field, input }] of inputs) {
				if (field.readonly && field.type !== 'checkbox') {
					continue;
				}

				switch (field.type) {
					case 'checkbox':
						out[name] = input.checked;
						break;

					case 'number':
						out[name] = input.value === '' ? null : Number(input.value);
						break;

					case 'json':
						if (input.value.trim() === '') {
							out[name] = null;
						} else {
							try {
								out[name] = JSON.parse(input.value);
							} catch {
								throw new Error(`${field.label} is not valid JSON`);
							}
						}

						break;

					case 'file':
						out[name] = field.multiple ? [...input.files] : input.files[0] || null;
						break;

					case 'datetime':
						out[name] = input.value ? new Date(input.value).getTime() : null;
						break;

					default:
						out[name] = input.value;
				}
			}

			return out;
		}
	};
}

// ---- Dialogs ----------------------------------------------------------------------

/**
 * Show a modal. content: Node or array. actions: [{ label, kind, onClick(close) }]
 * Returns { close, element }.
 */
export function modal({ title, content, actions = [], wide = false, onClose }) {
	const backdrop = h('div', { class: 'modal-backdrop' });
	const close = () => {
		backdrop.remove();
		document.removeEventListener('keydown', onKey);

		if (onClose) {
			onClose();
		}
	};
	const onKey = event => {
		if (event.key === 'Escape') {
			close();
		}
	};

	const dialog = h('div', { class: ['modal', wide ? 'wide' : ''], role: 'dialog', 'aria-modal': 'true' },
		h('div', { class: 'modal-head' }, h('h2', title), h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onClick: close }, '×')),
		h('div', { class: 'modal-body' }, content),
		actions.length ? h('div', { class: 'modal-actions' }, actions.map(action => button(action.label, () => action.onClick(close), action.kind))) : null);

	backdrop.append(dialog);
	backdrop.addEventListener('mousedown', event => {
		if (event.target === backdrop) {
			close();
		}
	});
	document.addEventListener('keydown', onKey);
	document.body.append(backdrop);

	const focusable = dialog.querySelector('input, select, textarea, button.primary');

	if (focusable) {
		focusable.focus();
	}

	return { close, element: dialog };
}

/** Ask a yes/no question. Resolves true/false. */
export function confirmDialog(message, { title = 'Are you sure?', confirmLabel = 'Confirm', danger = false } = {}) {
	return new Promise(resolve => {
		let answered = false;

		modal({
			title,
			content: h('p', message),
			onClose: () => {
				if (!answered) {
					resolve(false);
				}
			},
			actions: [
				{ label: 'Cancel', onClick: close => close() },
				{ label: confirmLabel, kind: danger ? 'danger' : 'primary', onClick: close => {
					answered = true;
					close();
					resolve(true);
				} }
			]
		});
	});
}

/**
 * Show a form in a modal. onSubmit(values) may be async; throw to show an error and keep the dialog open.
 * Resolves with onSubmit's result, or null if cancelled.
 */
export function formDialog({ title, fields, values = {}, submitLabel = 'Save', onSubmit, wide = false, intro }) {
	return new Promise(resolve => {
		const form = formFields(fields, values);
		let done = false;
		const formElement = h('form', { class: 'form', onSubmit: event => {
			event.preventDefault();
			submit();
		} }, intro ? h('p', { class: 'muted' }, intro) : null, form.element, h('button', { type: 'submit', hidden: true }));

		let dialog = null;
		const submit = async () => {
			form.setError(null);

			try {
				const result = onSubmit ? await onSubmit(form.getValues()) : form.getValues();
				done = true;
				dialog.close();
				resolve(result === undefined ? true : result);
			} catch (error) {
				form.setError(error.message);
			}
		};

		dialog = modal({
			title,
			wide,
			content: formElement,
			onClose: () => {
				if (!done) {
					resolve(null);
				}
			},
			actions: [
				{ label: 'Cancel', onClick: close => close() },
				{ label: submitLabel, kind: 'primary', onClick: () => submit() }
			]
		});
	});
}

/** Show a block of text (e.g. XML) in a modal with a copy button. */
export function showText(title, text) {
	modal({
		title,
		wide: true,
		content: h('pre', { class: 'code' }, text || ''),
		actions: [
			{ label: 'Copy', onClick: () => copyText(text) },
			{ label: 'Close', kind: 'primary', onClick: close => close() }
		]
	});
}

// ---- Notifications ----------------------------------------------------------------

let toastHost = null;

/** Brief notification. kind: ok | error | info */
export function toast(message, kind = 'ok') {
	if (!toastHost) {
		toastHost = h('div', { class: 'toasts', 'aria-live': 'polite' });
		document.body.append(toastHost);
	}

	const element = h('div', { class: ['toast', `toast-${kind}`] }, message);
	toastHost.append(element);
	setTimeout(() => element.remove(), kind === 'error' ? 7000 : 3500);
}

/** Run an async action, toasting success/failure. Returns the action's result or undefined. */
export async function act(promiseOrFn, successMessage) {
	try {
		const result = await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);

		if (successMessage) {
			toast(successMessage, 'ok');
		}

		return result;
	} catch (error) {
		toast(error.message, 'error');
		return undefined;
	}
}

export async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		toast('Copied');
	} catch {
		toast('Could not copy', 'error');
	}
}

// ---- Formatting -------------------------------------------------------------------

export const fmt = {
	bytes(value) {
		if (value === null || value === undefined || value === '') {
			return '—';
		}

		const number = Number(value);
		const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
		let index = 0;
		let scaled = number;

		while (scaled >= 1024 && index < units.length - 1) {
			scaled /= 1024;
			index++;
		}

		return `${index === 0 ? scaled : scaled.toFixed(scaled >= 100 ? 0 : 1)} ${units[index]}`;
	},
	date(ms) {
		if (!ms) {
			return '—';
		}

		return new Date(Number(ms)).toLocaleString();
	},
	ago(ms) {
		if (!ms) {
			return '—';
		}

		const seconds = Math.round((Date.now() - Number(ms)) / 1000);

		if (seconds < 60) {
			return `${seconds}s ago`;
		}

		if (seconds < 3600) {
			return `${Math.floor(seconds / 60)}m ago`;
		}

		if (seconds < 86400) {
			return `${Math.floor(seconds / 3600)}h ago`;
		}

		return `${Math.floor(seconds / 86400)}d ago`;
	},
	platform(id) {
		return { wup: 'Wii U', ctr: '3DS' }[id] || id || '—';
	},
	number(value) {
		return value === null || value === undefined ? '—' : Number(value).toLocaleString();
	},
	/**
	 * Format an amount stored in the smallest currency unit (cents, yen...).
	 * Same zero-decimal currencies as the ECS service (src/services/ecs.js).
	 */
	money(minor, currency) {
		if (minor === null || minor === undefined || minor === '') {
			return '—';
		}

		const code = String(currency || '').toUpperCase();
		const digits = moneyDigits(code);
		const value = Number(minor) / (10 ** digits);

		try {
			return new Intl.NumberFormat(undefined, { style: 'currency', currency: code, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
		} catch {
			return `${value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}${code ? ` ${code}` : ''}`;
		}
	}
};

/** Decimal places of a currency's smallest unit (same list as src/services/ecs.js). */
export function moneyDigits(currency) {
	return ['JPY', 'KRW', 'TWD', 'CLP', 'CREDIT', 'POINTS'].includes(String(currency || '').toUpperCase()) ? 0 : 2;
}

/**
 * Parse a money amount typed by the admin ("0.01", "25", "-3.5", "1,234.56") into the
 * smallest currency unit, exactly (string arithmetic, no floating point).
 * Throws an Error with a readable message when the text is not a valid amount.
 */
export function parseMoney(text, currency, { allowNegative = false, allowZero = false } = {}) {
	const digits = moneyDigits(currency);
	const value = String(text === null || text === undefined ? '' : text).trim().replace(/,/g, '');
	const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(value);

	if (!match) {
		throw new Error(`"${text}" is not an amount (examples: ${digits ? '0.01, 5, 12.50' : '1, 500'})`);
	}

	const [, sign, whole, fraction = ''] = match;

	if (fraction.length > digits) {
		throw new Error(digits ? `Use at most ${digits} decimal places` : `${currency || 'This currency'} has no decimal places`);
	}

	const minor = Number(whole) * (10 ** digits) + Number(fraction.padEnd(digits, '0') || 0);

	if (!Number.isSafeInteger(minor)) {
		throw new Error('Amount is too large');
	}

	const result = sign ? -minor : minor;

	if (result < 0 && !allowNegative) {
		throw new Error('Amount cannot be negative');
	}

	if (result === 0 && !allowZero) {
		throw new Error('Amount cannot be zero');
	}

	return result;
}

/** An amount in the smallest unit as editable text ("25.00", "0.01", "1200"). */
export function moneyInput(minor, currency) {
	if (minor === null || minor === undefined || minor === '') {
		return '';
	}

	const digits = moneyDigits(currency);
	const value = Math.trunc(Number(minor));

	if (!digits) {
		return String(value);
	}

	const scale = 10 ** digits;
	const abs = Math.abs(value);

	return `${value < 0 ? '-' : ''}${Math.floor(abs / scale)}.${String(abs % scale).padStart(digits, '0')}`;
}

/** Platform badge. */
export function platformBadge(id) {
	return badge(fmt.platform(id), id === 'wup' ? 'info' : id === 'ctr' ? 'warn' : 'muted');
}

/** Monospace span (title IDs, ticket IDs...). */
export function mono(text) {
	return h('code', { class: 'mono' }, text === null || text === undefined ? '—' : String(text));
}

export const PLATFORM_OPTIONS = [
	{ value: 'wup', label: 'Wii U' },
	{ value: 'ctr', label: '3DS' }
];

export function debounce(fn, ms = 250) {
	let timer = null;

	return (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), ms);
	};
}

/** Search box that calls onSearch(text) as the user types. */
export function searchBox(placeholder, value, onSearch) {
	const input = h('input', { type: 'search', class: 'search', placeholder, value: value || '' });
	input.addEventListener('input', debounce(() => onSearch(input.value.trim())));

	return input;
}

/** Read a File as a Uint8Array. */
export async function readFileBytes(file) {
	return new Uint8Array(await file.arrayBuffer());
}

// ---- Routing ----------------------------------------------------------------------

export function navigate(hash) {
	if (location.hash === hash) {
		window.dispatchEvent(new HashChangeEvent('hashchange'));
	} else {
		location.hash = hash;
	}
}

/** Parse the current hash: #/<id>/<path...>?<query> */
export function currentRoute() {
	const raw = location.hash.replace(/^#\/?/, '');
	const [pathPart, queryPart] = raw.split('?');
	const segments = pathPart.split('/').filter(Boolean).map(decodeURIComponent);

	return {
		id: segments[0] || '',
		path: segments.slice(1),
		query: new URLSearchParams(queryPart || '')
	};
}

/**
 * Load a page-specific stylesheet once, e.g. loadStyles('static/pages/idbe.css').
 * (Pages keep their own CSS next to their module instead of editing styles.css.)
 */
export function loadStyles(href) {
	if (document.querySelector(`link[data-page-styles="${href}"]`)) {
		return;
	}

	document.head.append(h('link', { rel: 'stylesheet', href, dataset: { pageStyles: href } }));
}

/** Build a hash link: link('#/titles/5', 'Open') */
export function link(hash, text) {
	return h('a', { href: hash }, text);
}
