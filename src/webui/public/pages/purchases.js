// Known tickets: purchase records (ticket ID -> title, owning device, ticket file)
// and the ticket IDs consoles asked for that the server could not serve.

import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, confirmDialog, toast, act, fmt, mono,
	platformBadge, PLATFORM_OPTIONS, searchBox, tabs, pager, download, definitionList, loading, errorBox, modal, debounce
} from '../lib.js';

const PAGE_SIZE = 50;
const STATUSES = ['active', 'revoked', 'deleted'];
const STATUS_KINDS = { active: 'ok', revoked: 'error', deleted: 'muted' };
const STATUS_HELP = {
	active: 'Listed in the console\'s TIVs and its ticket can be downloaded',
	revoked: 'Hidden from the console; the ticket is not served',
	deleted: 'Kept for reference only; hidden from the console and its purchase history'
};
// ECS LicenseKind values (seen in cleaninty); any other upper-case word is accepted by the API
const LICENSE_KINDS = ['PERMANENT', 'DEMO', 'TRIAL', 'RENTAL', 'SUBSCRIPT', 'SERVICE'];
const SORT_OPTIONS = [
	{ value: 'purchased', label: 'Newest purchases' },
	{ value: 'updated', label: 'Recently changed' },
	{ value: 'ticket', label: 'Ticket ID' },
	{ value: 'title', label: 'Title' },
	{ value: 'device', label: 'Device' }
];
const FLAG_FILTERS = [
	{ key: 'unassigned', label: 'Unassigned' },
	{ key: 'missing_ticket', label: 'No ticket file' },
	{ key: 'mismatch', label: 'Console mismatch' }
];

// ---- Small helpers -------------------------------------------------------------------

function selectBox(options, value, onChange, attrs = {}) {
	const select = h('select', { ...attrs, onChange: () => onChange(select.value) },
		options.map(option => h('option', { value: option.value, selected: String(option.value) === String(value || '') }, option.label)));

	return select;
}

function inlineCheckbox(label, checked, onChange) {
	const input = h('input', { type: 'checkbox', checked, onChange: () => onChange(input.checked) });

	return h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap', cursor: 'pointer' } }, input, label);
}

function small(text) {
	return h('div', { class: 'muted', style: { fontSize: '12px' } }, text);
}

function statusBadge(status) {
	return h('span', { title: STATUS_HELP[status] || '' }, badge(status, STATUS_KINDS[status] || 'muted'));
}

function ticketFileBadges(row) {
	return [
		row.ticket_present
			? h('span', { title: 'The ticket file served for this record is in the ticket library' }, badge(row.ticket_kind === 'common' ? 'Common' : 'Personal', 'ok'))
			: h('span', { title: 'Upload the ticket file in the Ticket library, or consoles cannot download this ticket' }, badge('Missing', 'error')),
		row.console_mismatch
			? [' ', h('span', { title: `The personal ticket was issued to console ${row.ticket_console_id}, but the record belongs to console ${row.device_console_id}. It will not work on that device.` }, badge('Console mismatch', 'warn'))]
			: null,
		row.shared_ticket_id
			? [' ', h('span', { title: `Another title of this console also has ticket ID ${row.ticket_id}. A console holds one ticket per ID, so only the newest record is delivered.` }, badge('Shared ticket ID', 'warn'))]
			: null
	];
}

function deviceCell(row) {
	if (!row.device_ref) {
		return badge('Unassigned', 'warn');
	}

	return [mono(row.device_id), small(`Account ${row.account_id || '—'} · console ${row.device_console_id || '?'}`)];
}

function titleCell(row) {
	return [
		row.title_name ? h('div', row.title_name) : null,
		h('div', mono(row.title_id), ' ', platformBadge(row.platform))
	];
}

function unknownTabLabel(stats) {
	return stats && stats.unknown ? `Unknown ticket requests (${stats.unknown})` : 'Unknown ticket requests';
}

function ticketCell(row) {
	return [mono(row.ticket_id), small([row.ticket_id_hex, row.tiv_version ? `TIV version ${row.tiv_version}` : null].filter(Boolean).join(' · '))];
}

// ---- Device picker -------------------------------------------------------------------
// The devices API (GET devices?q=) belongs to the Devices page; when it is not
// installed the field stays a plain DeviceId / AccountId text box.

let devicesApiMissing = false;
let datalistCounter = 0;

function markDevicesApiMissing() {
	devicesApiMissing = true;
}

async function fetchDeviceOptions(list, query) {
	if (devicesApiMissing) {
		return;
	}

	let result;

	try {
		result = await api.get('devices', { q: query || undefined, limit: 25 });
	} catch (error) {
		if (error.status === 404) {
			markDevicesApiMissing();
		}

		return;
	}

	mount(list, (result && result.items ? result.items : []).map(device => h('option', {
		value: device.device_id,
		label: [
			fmt.platform(device.platform),
			device.account_id ? `account ${device.account_id}` : 'no account',
			device.console_id ? `console ${device.console_id}` : null,
			device.serial_no || null
		].filter(Boolean).join(' · ')
	})));
}

/** Turn the "device" text input of the dialog that was just opened into a picker. */
function attachDevicePicker(name = 'device') {
	const dialogs = document.querySelectorAll('.modal');
	const dialog = dialogs[dialogs.length - 1];
	const input = dialog ? dialog.querySelector(`input[name="${name}"]`) : null;

	if (!input || devicesApiMissing) {
		return;
	}

	const list = h('datalist', { id: `purchase-devices-${++datalistCounter}` });
	input.setAttribute('list', list.id);
	input.after(list);
	fetchDeviceOptions(list, '');
	input.addEventListener('input', debounce(() => fetchDeviceOptions(list, input.value.trim()), 300));
}

// ---- Dialogs -------------------------------------------------------------------------

/**
 * Add or edit a purchase record. Resolves with the saved record or null.
 * preset: values for a new record (e.g. { ticket_id, title_id }).
 */
export async function editPurchase(existing, preset = {}) {
	const isNew = !existing;
	const values = existing ? {
		...existing,
		limits: existing.limits,
		device: existing.device_id || ''
	} : { status: 'active', license_kind: 'PERMANENT', tiv_version: 0, purchased_at: Date.now(), ...preset };
	const licenseKinds = values.license_kind && !LICENSE_KINDS.includes(values.license_kind) ? [...LICENSE_KINDS, values.license_kind] : LICENSE_KINDS;

	const promise = formDialog({
		title: isNew ? 'Add purchase record' : `Edit record for ticket ${existing.ticket_id}`,
		wide: true,
		submitLabel: isNew ? 'Create' : 'Save',
		intro: isNew
			? 'A record tells ECS that a console owns a ticket. A personal ticket has exactly one record. A common ticket can have a record for every console: give its title ID and the device, and leave the ticket ID empty.'
			: null,
		values,
		fields: [
			{ name: 'ticket_id', label: 'Ticket ID', required: !isNew, mono: true, placeholder: '1633213454495676 or 0x0005CD6623CC2FBC',
				help: (isNew ? 'Leave empty for a common ticket: the record takes the ID inside the file. ' : '') + 'Decimal (as in TIVs) or 16 hex digits. Write 0x first if the hex value has no letters.' },
			{ name: 'tiv_version', label: 'TIV version', type: 'number', min: 0, step: 1,
				help: 'The number after the dot in "<ticketId>.<version>"; usually 0.' },
			{ name: 'title_id', label: 'Title ID', mono: true, placeholder: '0005000010101A00',
				help: isNew ? 'Leave empty to take it from the ticket file in the library.' : null },
			{ name: 'platform', label: 'Platform', type: 'select', options: [{ value: '', label: 'Automatic (from the title ID)' }, ...PLATFORM_OPTIONS] },
			{ name: 'device', label: 'Device', mono: true, placeholder: 'DeviceId or AccountId',
				help: isNew
					? 'Leave empty to assign it to the console the personal ticket was issued to (when that console is known).'
					: 'Leave empty to unassign the record.' },
			{ name: 'status', label: 'Status', type: 'select', options: STATUSES.map(status => ({ value: status, label: `${status}: ${STATUS_HELP[status]}` })) },
			{ name: 'license_kind', label: 'License kind', type: 'select', options: licenseKinds },
			{ name: 'limits', label: 'Limits', type: 'json', rows: 3, placeholder: '[{ "Limits": 0, "LimitKind": "PR" }]',
				help: 'Optional ECS <Limits> list. Empty for an unlimited (permanent) license.' },
			{ name: 'price_amount', label: 'Price paid', placeholder: '0.00', help: 'Shown in the console\'s purchase history.' },
			{ name: 'currency', label: 'Currency', placeholder: 'USD' },
			{ name: 'item_id', label: 'CAS item ID', type: 'number', min: 0, step: 1 },
			{ name: 'purchased_at', label: 'Purchased', type: 'datetime' },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 3 }
		],
		onSubmit: async input => {
			const body = { ...input };

			for (const key of isNew ? ['ticket_id', 'title_id', 'platform'] : ['title_id', 'platform']) {
				if (body[key] === '') {
					delete body[key];
				}
			}

			if (isNew && !String(body.device || '').trim()) {
				delete body.device;
			}

			if (body.purchased_at === null) {
				delete body.purchased_at;
			}

			if (preset.ticket_ref && isNew) {
				body.ticket_ref = preset.ticket_ref;
			}

			return isNew ? api.post('purchases', body) : api.put(`purchases/${existing.id}`, body);
		}
	});

	attachDevicePicker();

	const saved = await promise;

	if (saved) {
		toast(isNew ? `Record for ticket ${saved.ticket_id} created` : 'Record saved');
	}

	return saved;
}

/**
 * Give consoles their own record of common tickets (the ticket is the template; its file stays unchanged).
 * preset: { titles: [title IDs] } or { ticket_refs: [ids], label }.
 */
export async function issueCommonTickets(preset = {}) {
	const fixed = Boolean(preset.ticket_refs);
	const result = await formDialog({
		title: 'Issue common tickets',
		wide: true,
		submitLabel: 'Create records',
		intro: `${fixed ? `${preset.label}. ` : ''}Each chosen console gets its own purchase record. All records serve the same unchanged ticket file.`,
		values: { titles: (preset.titles || []).join('\n'), all: false },
		fields: [
			fixed ? null : { name: 'titles', label: 'Title IDs', type: 'textarea', rows: 4, required: true, placeholder: '0005000010101A00', help: 'One per line. Each needs a common ticket in the Ticket library.' },
			{ name: 'all', label: 'All registered consoles', type: 'checkbox' },
			{ name: 'devices', label: 'Or these consoles', type: 'textarea', rows: 3, placeholder: 'DeviceId or AccountId, one per line' },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
		].filter(Boolean),
		onSubmit: values => {
			const split = text => String(text || '').split(/[\s,;]+/).filter(Boolean);
			const devices = split(values.devices);

			if (!values.all && !devices.length) {
				throw new Error('Choose at least one console');
			}

			return api.post('purchases/issue', {
				...(fixed ? { ticket_refs: preset.ticket_refs } : { titles: split(values.titles) }),
				devices: values.all ? 'all' : devices,
				notes: values.notes || null
			});
		}
	});

	if (result) {
		toast([
			`${result.created} record(s) created`,
			result.reactivated ? `${result.reactivated} restored` : null,
			result.existing ? `${result.existing} already there` : null,
			result.skipped ? `${result.skipped} skipped (other platform)` : null
		].filter(Boolean).join(', '));
	}

	return result;
}

function importDialog() {
	return formDialog({
		title: 'Import purchase records',
		wide: true,
		submitLabel: 'Import',
		intro: 'Use a file exported from this page (CSV or JSON), or paste one. Records are matched by ticket ID and title; devices by DeviceId, then AccountId.',
		values: { format: '', mode: 'upsert' },
		fields: [
			{ name: 'file', label: 'File', type: 'file', accept: '.csv,.json,text/csv,application/json' },
			{ name: 'data', label: 'Or paste CSV / JSON', type: 'textarea', rows: 8, placeholder: 'ticket_id,title_id,device_id,status\n1633213454495676,0005000010101A00,21781050744,active' },
			{ name: 'format', label: 'Format', type: 'select', options: [{ value: '', label: 'Detect' }, { value: 'csv', label: 'CSV' }, { value: 'json', label: 'JSON' }] },
			{ name: 'mode', label: 'Existing records', type: 'select', options: [
				{ value: 'upsert', label: 'Update them with the values in the file' },
				{ value: 'skip', label: 'Leave them unchanged' }
			] }
		],
		onSubmit: async values => {
			let text = values.data || '';
			let format = values.format;

			if (values.file) {
				text = await values.file.text();

				if (!format && /\.(csv|json)$/i.test(values.file.name)) {
					format = values.file.name.toLowerCase().endsWith('.json') ? 'json' : 'csv';
				}
			}

			if (!text.trim()) {
				throw new Error('Choose a file or paste the records to import');
			}

			return api.post('purchases/import', { data: text, format: format || undefined, mode: values.mode });
		}
	});
}

function showImportResult(result) {
	const problems = [
		...result.errors.map(entry => ({ row: entry.row, kind: 'error', text: entry.error })),
		...(result.warnings || []).map(entry => ({ row: entry.row, kind: 'warn', text: entry.warning }))
	].sort((a, b) => a.row - b.row);

	modal({
		title: 'Import finished',
		wide: problems.length > 0,
		content: [
			h('div', { class: 'stats' },
				[['Created', result.created], ['Updated', result.updated], ['Skipped', result.skipped], ['Failed', result.errors.length]]
					.map(([label, value]) => h('div', { class: 'stat' }, h('div', { class: 'value' }, fmt.number(value)), h('div', { class: 'label' }, label)))),
			problems.length ? table([
				{ key: 'row', label: 'Record', class: 'num' },
				{ key: 'kind', label: '', render: entry => badge(entry.kind === 'error' ? 'Not imported' : 'Warning', entry.kind) },
				{ key: 'text', label: 'Problem' }
			], problems) : h('p', { class: 'muted' }, 'Every record was processed without problems.')
		],
		actions: [{ label: 'Close', kind: 'primary', onClick: close => close() }]
	});
}

// ---- Page ----------------------------------------------------------------------------

export default {
	id: 'purchases',
	title: 'Known tickets',
	group: 'Tickets & accounts',
	order: 30,

	async render(root, route) {
		const query = route.query;
		const state = {
			tab: query.get('tab') === 'unknown' ? 'unknown' : 'records',
			filters: {
				q: query.get('q') || '',
				platform: query.get('platform') || '',
				status: query.get('status') || '',
				sort: query.get('sort') || '',
				device_ref: query.get('device_ref') || '',
				device_id: query.get('device_id') || '',
				account_id: query.get('account_id') || '',
				title_id: query.get('title_id') || '',
				unassigned: query.get('unassigned') === '1',
				missing_ticket: query.get('missing_ticket') === '1',
				mismatch: query.get('mismatch') === '1'
			},
			offset: Math.max(0, Number(query.get('offset')) || 0),
			unknown: { q: '', platform: '', offset: 0 },
			selected: new Set(),
			rows: []
		};

		const statsHost = h('div');
		let recordsPanel = null;
		let tabBar = null;

		const switchTab = id => {
			const tab = tabBar && tabBar.querySelector(`[data-id="${id}"]`);

			if (tab) {
				tab.click();
			}
		};

		/** Query values for the API (and the URL). */
		function filterQuery() {
			const out = {};

			for (const [key, value] of Object.entries(state.filters)) {
				if (value === true) {
					out[key] = '1';
				} else if (value) {
					out[key] = value;
				}
			}

			return out;
		}

		function syncUrl() {
			const params = new URLSearchParams(state.tab === 'unknown' ? { tab: 'unknown' } : filterQuery());

			if (state.tab === 'records' && state.offset) {
				params.set('offset', state.offset);
			}

			const text = params.toString();
			history.replaceState(null, '', `#/purchases${text ? `?${text}` : ''}`);
		}

		// ---- Stats -----------------------------------------------------------------------

		async function loadStats() {
			let stats;

			try {
				stats = await api.get('purchases/stats');
			} catch (error) {
				mount(statsHost, errorBox(error));
				return null;
			}

			const tile = (label, value, apply, kind) => h('div', {
				class: 'stat',
				style: apply ? { cursor: 'pointer' } : null,
				title: apply ? 'Show these records' : null,
				onClick: apply || null
			}, h('div', { class: 'value', style: kind && value ? { color: `var(--${kind})` } : null }, fmt.number(value)), h('div', { class: 'label' }, label));

			const only = changes => () => {
				state.filters = { ...state.filters, status: '', unassigned: false, missing_ticket: false, mismatch: false, ...changes };
				state.offset = 0;
				showRecords();
			};

			mount(statsHost, h('div', { class: 'stats' },
				tile('Records', stats.total, only({})),
				tile('Active', stats.active, only({ status: 'active' })),
				tile('Revoked', stats.revoked, only({ status: 'revoked' })),
				tile('Unassigned', stats.unassigned, only({ unassigned: true }), 'warn'),
				tile('No ticket file', stats.missing_ticket, only({ missing_ticket: true }), 'danger'),
				tile('Console mismatch', stats.console_mismatch, only({ mismatch: true }), 'warn'),
				tile('Unknown requests', stats.unknown, () => switchTab('unknown'), 'warn')));

			// The tab bar is built once; keep its count current
			const unknownTab = tabBar && tabBar.querySelector('[data-id="unknown"]');

			if (unknownTab) {
				unknownTab.textContent = unknownTabLabel(stats);
			}

			return stats;
		}

		// ---- Records tab -----------------------------------------------------------------

		function recordsToolbar() {
			const flag = (key, label) => inlineCheckbox(label, state.filters[key], checked => {
				state.filters[key] = checked;
				reloadRecords(true);
			});

			return h('div', { class: 'toolbar' },
				searchBox('Ticket ID, title, device, notes…', state.filters.q, q => {
					state.filters.q = q;
					reloadRecords(true);
				}),
				selectBox([{ value: '', label: 'All platforms' }, ...PLATFORM_OPTIONS], state.filters.platform, value => {
					state.filters.platform = value;
					reloadRecords(true);
				}, { 'aria-label': 'Platform' }),
				selectBox([{ value: '', label: 'Any status' }, ...STATUSES.map(status => ({ value: status, label: status }))], state.filters.status, value => {
					state.filters.status = value;
					reloadRecords(true);
				}, { 'aria-label': 'Status' }),
				FLAG_FILTERS.map(entry => flag(entry.key, entry.label)),
				selectBox(SORT_OPTIONS, state.filters.sort || 'purchased', value => {
					state.filters.sort = value === 'purchased' ? '' : value;
					reloadRecords(true);
				}, { 'aria-label': 'Sort' }),
				state.filters.device_ref || state.filters.device_id || state.filters.account_id || state.filters.title_id
					? button(`Clear filter: ${[
						state.filters.device_ref ? `device #${state.filters.device_ref}` : null,
						state.filters.device_id ? `device ${state.filters.device_id}` : null,
						state.filters.account_id ? `account ${state.filters.account_id}` : null,
						state.filters.title_id ? `title ${state.filters.title_id}` : null
					].filter(Boolean).join(', ')}`, () => {
						state.filters.device_ref = '';
						state.filters.device_id = '';
						state.filters.account_id = '';
						state.filters.title_id = '';
						showRecords();
					}, 'small')
					: null);
		}

		const bulkBar = h('div', { class: 'notice toolbar', hidden: true });
		const tableHost = h('div');
		const pagerHost = h('div');

		function updateBulkBar() {
			const count = state.selected.size;
			bulkBar.hidden = count === 0;

			if (!count) {
				return;
			}

			const run = async (action, extra = {}, message) => {
				const result = await act(api.post('purchases/bulk', { ids: [...state.selected], action, ...extra }));

				if (result) {
					toast(message(result), result.skipped ? 'info' : 'ok');
					state.selected.clear();
					await refresh();
				}
			};

			mount(bulkBar,
				h('strong', `${count} selected`),
				button('Assign to device…', async () => {
					const promise = formDialog({
						title: `Assign ${count} record(s)`,
						submitLabel: 'Assign',
						fields: [{ name: 'device', label: 'Device', required: true, mono: true, placeholder: 'DeviceId or AccountId' }],
						onSubmit: values => values
					});
					attachDevicePicker();
					const values = await promise;

					if (values) {
						await run('assign', { device: values.device }, result => `${result.changed} record(s) assigned`
							+ (result.skipped ? `, ${result.skipped} skipped (other platform, or already recorded for this device)` : ''));
					}
				}, 'small'),
				button('Unassign', () => run('unassign', {}, result => `${result.changed} record(s) unassigned`), 'small'),
				button('Revoke', () => run('revoke', {}, result => `${result.changed} record(s) revoked`), 'small'),
				button('Restore', () => run('activate', {}, result => `${result.changed} record(s) active again`), 'small'),
				button('Delete', async () => {
					if (await confirmDialog(`Delete ${count} purchase record(s)? The ticket files stay in the ticket library.`, { danger: true, confirmLabel: 'Delete' })) {
						await run('delete', {}, result => `${result.changed} record(s) deleted`);
					}
				}, 'small danger'),
				button('Clear selection', () => {
					state.selected.clear();
					renderTable();
				}, 'small'));
		}

		function renderTable() {
			const rows = state.rows;
			const pageIds = rows.map(row => row.id);
			const selectedOnPage = pageIds.filter(id => state.selected.has(id)).length;
			const all = h('input', {
				type: 'checkbox',
				'aria-label': 'Select all on this page',
				checked: rows.length > 0 && selectedOnPage === rows.length,
				indeterminate: selectedOnPage > 0 && selectedOnPage < rows.length,
				onChange: () => {
					for (const id of pageIds) {
						if (all.checked) {
							state.selected.add(id);
						} else {
							state.selected.delete(id);
						}
					}

					renderTable();
				}
			});

			mount(tableHost, table([
				{ key: 'select', label: all, render: row => h('input', {
					type: 'checkbox',
					'aria-label': `Select ticket ${row.ticket_id}`,
					checked: state.selected.has(row.id),
					onChange: event => {
						if (event.target.checked) {
							state.selected.add(row.id);
						} else {
							state.selected.delete(row.id);
						}

						renderTable();
					}
				}) },
				{ key: 'ticket_id', label: 'Ticket', render: ticketCell },
				{ key: 'title_id', label: 'Title', render: titleCell },
				{ key: 'device', label: 'Device / account', render: deviceCell },
				{ key: 'ticket_present', label: 'Ticket file', render: ticketFileBadges },
				{ key: 'status', label: 'Status', render: row => statusBadge(row.status) },
				{ key: 'purchased_at', label: 'Purchased', render: row => h('span', { title: fmt.date(row.purchased_at) }, new Date(row.purchased_at).toLocaleDateString()) },
				{ key: 'actions', label: '', class: 'actions', render: row => [
					button('Edit', () => editRecord(row), 'small'),
					row.status === 'active'
						? button('Revoke', () => setStatus(row, 'revoked'), 'small')
						: button('Restore', () => setStatus(row, 'active'), 'small'),
					button('Delete', () => deleteRecord(row), 'small danger')
				] }
			], rows, {
				empty: Object.values(filterQuery()).length ? 'No records match these filters.' : 'No purchase records yet. Upload personal tickets in the Ticket library, or add records here.',
				onRowClick: row => showDetail(row.id)
			}));

			updateBulkBar();
		}

		// Responses can arrive out of order while the user types; only the latest one is shown
		let recordsRequest = 0;

		function showRecordsPage(result) {
			if (!result.items.length && state.offset > 0 && result.total > 0) {
				// The page emptied (records deleted): go to the last page that has records
				state.offset = Math.max(0, Math.floor((result.total - 1) / PAGE_SIZE) * PAGE_SIZE);
				loadRecords();
				return;
			}

			state.rows = result.items;
			renderTable();
			mount(pagerHost, pager({
				total: result.total,
				limit: PAGE_SIZE,
				offset: state.offset,
				onChange: offset => {
					state.offset = offset;
					syncUrl();
					loadRecords();
				}
			}));
		}

		async function loadRecords() {
			const request = ++recordsRequest;
			mount(tableHost, loading());
			mount(pagerHost);

			try {
				const result = await api.get('purchases', { ...filterQuery(), limit: PAGE_SIZE, offset: state.offset });

				if (request === recordsRequest) {
					showRecordsPage(result);
				}
			} catch (error) {
				if (request === recordsRequest) {
					mount(tableHost, errorBox(error));
				}
			}
		}

		function reloadRecords(resetPage) {
			if (resetPage) {
				state.offset = 0;
				state.selected.clear();
			}

			syncUrl();
			return loadRecords();
		}

		/** Rebuild the records tab (filters changed from outside the toolbar). */
		function showRecords() {
			if (state.tab !== 'records') {
				switchTab('records');
				return;
			}

			state.selected.clear();
			renderRecordsPanel(recordsPanel);
		}

		function renderRecordsPanel(panel) {
			recordsPanel = panel;
			mount(panel, recordsToolbar(), bulkBar, tableHost, pagerHost);
			reloadRecords(false);
		}

		async function refresh() {
			await Promise.all([loadStats(), state.tab === 'records' ? loadRecords() : loadUnknown()]);
		}

		async function editRecord(row) {
			const full = row ? await act(api.get(`purchases/${row.id}`)) : null;

			if (row && !full) {
				return;
			}

			if (await editPurchase(full)) {
				await refresh();
			}
		}

		async function setStatus(row, status) {
			if (await act(api.put(`purchases/${row.id}`, { status }), status === 'active' ? 'Record restored' : 'Record revoked')) {
				await refresh();
			}
		}

		async function deleteRecord(row) {
			const ok = await confirmDialog(`Delete the purchase record for ticket ${row.ticket_id}? Consoles stop seeing it; the ticket file stays in the ticket library. To hide it temporarily, revoke it instead.`, {
				title: 'Delete record',
				danger: true,
				confirmLabel: 'Delete'
			});

			if (ok && await act(api.del(`purchases/${row.id}`), 'Record deleted')) {
				state.selected.delete(row.id);
				await refresh();
			}
		}

		async function showDetail(id) {
			const record = await act(api.get(`purchases/${id}`));

			if (!record) {
				return;
			}

			const ticket = record.ticket;
			const limits = Array.isArray(record.limits) && record.limits.length
				? record.limits.map(limit => `${limit.LimitKind} ${limit.Limits}`).join(', ')
				: 'None (unlimited)';

			// Links leave the page, so they close the dialog (modals live outside the page root)
			let dialog = null;
			const closeDialog = () => dialog && dialog.close();

			dialog = modal({
				title: `Ticket ${record.ticket_id}`,
				wide: true,
				content: [
					record.console_mismatch
						? h('div', { class: 'notice warn' }, `This personal ticket was issued to console ${record.ticket_console_id}, but the record belongs to a device with console ID ${record.device_console_id}. Consoles reject personal tickets of other consoles.`)
						: null,
					record.shared_ticket_id_records.length
						? h('div', { class: 'notice warn' }, `This console also has ticket ID ${record.ticket_id} for ${record.shared_ticket_id_records.map(entry => entry.title_id).join(', ')}. ECS asks for tickets by ID only, so just the newest of these records can be delivered. Revoke the others, or use a ticket with its own ID.`)
						: null,
					record.numbered && ticket && ticket.ticket_id !== record.ticket_id
						? h('div', { class: 'notice' }, `Sequential TIVs are on: this record advertises ticket ID ${record.ticket_id}, while the file it serves (unchanged) contains ID ${ticket.ticket_id}. That keeps every title distinct even when files share an ID. If the console re-requests or drops the ticket, turn off ecs.sequentialTicketIds in Settings to advertise ${ticket.ticket_id} instead.`)
						: null,
					record.ticket_id === '0'
						? h('div', { class: 'notice' }, 'This ticket has ticket ID 0. Delivery of an ID 0 ticket through ECS is not confirmed on hardware: in one test the console downloaded it and still reported no rights for the title (105-1706).')
						: null,
					!record.ticket_present
						? h('div', { class: 'notice warn' }, 'No ticket file with this ticket ID is in the ticket library, so consoles cannot download this ticket. Upload it on the Ticket library page.')
						: null,
					definitionList([
						['Ticket ID', [mono(record.ticket_id), ' ', h('span', { class: 'muted' }, `(hex ${record.ticket_id_hex})`)]],
						['TIV', mono(record.tiv)],
						['Title', [record.title_name ? `${record.title_name} ` : '', mono(record.title_id), ' ', platformBadge(record.platform)]],
						['Status', [statusBadge(record.status), ' ', h('span', { class: 'muted' }, STATUS_HELP[record.status] || '')]],
						['Device', record.device
							? [mono(record.device.device_id), h('span', { class: 'muted' }, ` · account ${record.device.account_id || '—'} · console ${record.device.console_id || '?'} · status ${record.device.status}`)]
							: badge('Unassigned', 'warn')],
						['Ticket file', ticket
							? [
								h('a', { href: `#/tickets/${ticket.id}`, title: 'Open the ticket file', onClick: closeDialog }, `#${ticket.id}`),
								` · ${ticket.kind} · console ${ticket.console_id} · ${fmt.bytes(ticket.size)}`,
								record.ticket_linked ? '' : ' (matched by ticket ID)'
							]
							: badge('Missing', 'error')],
						record.library_tickets.length > 1 ? ['Other files', `${record.library_tickets.length - 1} more ticket file(s) share this ticket ID`] : null,
						['License', record.license_kind],
						['Limits', limits],
						['Price', record.price_amount !== null && record.price_amount !== undefined ? `${record.price_amount} ${record.currency || ''}` : null],
						// Strings: definitionList()/h() drop a bare numeric 0
						['CAS item ID', record.item_id === null ? null : String(record.item_id)],
						['Transaction ID', record.transaction_id ? mono(record.transaction_id) : null],
						['Purchased', fmt.date(record.purchased_at)],
						['Source', record.source],
						['Notes', record.notes ? h('div', { style: { whiteSpace: 'pre-wrap' } }, record.notes) : null],
						['Created', fmt.date(record.created_at)],
						['Updated', fmt.date(record.updated_at)]
					])
				],
				actions: [
					ticket ? { label: 'Download ticket', onClick: () => download(`tickets/${ticket.id}/download`) } : null,
					{ label: 'Delete', kind: 'danger', onClick: close => {
						close();
						deleteRecord(record);
					} },
					{ label: 'Edit', kind: 'primary', onClick: async close => {
						close();
						if (await editPurchase(record)) {
							await refresh();
						}
					} }
				].filter(Boolean)
			});

			return dialog;
		}

		// ---- Unknown requests tab --------------------------------------------------------

		const unknownTable = h('div');
		const unknownPager = h('div');

		let unknownRequest = 0;

		async function loadUnknown() {
			const request = ++unknownRequest;
			mount(unknownTable, loading());
			mount(unknownPager);

			try {
				const result = await api.get('purchases/unknown', {
					q: state.unknown.q || undefined,
					platform: state.unknown.platform || undefined,
					limit: PAGE_SIZE,
					offset: state.unknown.offset
				});

				if (request !== unknownRequest) {
					return;
				}

				mount(unknownTable, table([
					{ key: 'ticket_id', label: 'Ticket ID', render: row => [mono(row.ticket_id), row.ticket_id_hex ? small(row.ticket_id_hex) : small('not a valid ticket ID')] },
					{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
					{ key: 'device_id', label: 'Asked by', render: row => {
						if (!row.device_id) {
							return h('span', { class: 'muted' }, 'unknown device');
						}

						return [mono(row.device_id), small(row.device_ref ? `Account ${row.account_id || '—'} · console ${row.device_console_id || '?'}` : 'device not in the database')];
					} },
					{ key: 'action', label: 'Request', render: row => mono(row.action) },
					{ key: 'request_count', label: 'Times', class: 'num', render: row => fmt.number(row.request_count) },
					{ key: 'last_seen_at', label: 'Last asked', render: row => h('span', { title: `First: ${fmt.date(row.first_seen_at)}\nLast: ${fmt.date(row.last_seen_at)}` }, fmt.ago(row.last_seen_at)) },
					{ key: 'state', label: 'Now', render: row => [
						row.purchase_id ? badge('Record exists', 'ok') : null,
						row.library_ticket_id ? [' ', badge('Ticket file in library', 'info')] : null,
						!row.purchase_id && !row.library_ticket_id ? badge('Unknown', 'warn') : null
					] },
					{ key: 'actions', label: '', class: 'actions', render: row => [
						row.ticket_id_hex ? button(row.purchase_id ? 'Mark resolved' : 'Create record', () => resolveUnknown(row), 'small primary') : null,
						button('Dismiss', () => dismissUnknown(row), 'small')
					] }
				], result.items, {
					empty: state.unknown.q || state.unknown.platform
						? 'No requests match.'
						: 'No unknown ticket requests. Consoles asking ECS for ticket IDs the server does not know are listed here.'
				}));

				mount(unknownPager, pager({
					total: result.total,
					limit: PAGE_SIZE,
					offset: state.unknown.offset,
					onChange: offset => {
						state.unknown.offset = offset;
						loadUnknown();
					}
				}));
			} catch (error) {
				mount(unknownTable, errorBox(error));
			}
		}

		async function resolveUnknown(row) {
			let result;

			if (row.purchase_id) {
				result = await act(api.post(`purchases/unknown/${row.id}/resolve`, {}));
			} else {
				const promise = formDialog({
					title: `Create a record for ticket ${row.ticket_id}`,
					submitLabel: 'Create record',
					intro: row.library_title_count > 1
						? `${row.library_title_count} titles in the library have this ticket ID, and the console did not say which one it wants: enter the title ID.`
						: row.library_ticket_id
							? 'A ticket file with this ticket ID is in the library; the record will serve it.'
							: 'Remember to upload the ticket file in the Ticket library, or the console still cannot download it.',
					values: { title_id: row.library_title_id || '', device: row.device_ref ? row.device_id : '' },
					fields: [
						{ name: 'title_id', label: 'Title ID', mono: true, required: !row.library_title_id, placeholder: '0005000010101A00',
							help: row.library_title_id ? 'Taken from the ticket file.' : 'The title this ticket unlocks (16 hex digits).' },
						{ name: 'device', label: 'Device', mono: true, placeholder: 'DeviceId or AccountId', help: 'Defaults to the console that asked. Empty: unassigned.' },
						{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
					],
					onSubmit: values => api.post(`purchases/unknown/${row.id}/resolve`, {
						title_id: values.title_id || undefined,
						device: values.device,
						notes: values.notes || undefined
					})
				});
				attachDevicePicker();
				result = await promise;
			}

			if (result) {
				toast(result.created ? `Record for ticket ${result.purchase.ticket_id} created` : 'Marked as resolved');
				await refresh();
			}
		}

		async function dismissUnknown(row) {
			if (await act(api.del(`purchases/unknown/${row.id}`), 'Dismissed')) {
				await refresh();
			}
		}

		function renderUnknownPanel(panel) {
			mount(panel,
				h('p', { class: 'muted' }, 'Ticket IDs consoles asked ECS for (AccountGetETickets and similar) that have no purchase record and no ticket file. Create a record to answer them, then make sure the ticket file is in the library.'),
				h('div', { class: 'toolbar' },
					searchBox('Ticket ID or device…', state.unknown.q, q => {
						state.unknown.q = q;
						state.unknown.offset = 0;
						loadUnknown();
					}),
					selectBox([{ value: '', label: 'All platforms' }, ...PLATFORM_OPTIONS], state.unknown.platform, value => {
						state.unknown.platform = value;
						state.unknown.offset = 0;
						loadUnknown();
					}, { 'aria-label': 'Platform' }),
					button('Clear list', async () => {
						if (await confirmDialog('Remove every entry from the unknown ticket request list?', { danger: true, confirmLabel: 'Clear' })) {
							const result = await act(api.del('purchases/unknown'));

							if (result) {
								toast(`${result.removed} entr${result.removed === 1 ? 'y' : 'ies'} removed`);
								await refresh();
							}
						}
					}, 'small')),
				unknownTable,
				unknownPager);
			return loadUnknown();
		}

		// ---- Header actions --------------------------------------------------------------

		async function runImport() {
			const result = await importDialog();

			if (result) {
				showImportResult(result);
				await refresh();
			}
		}

		function exportAs(format) {
			download('purchases/export', { format, ...filterQuery(), sort: undefined });
		}

		async function claim() {
			const result = await act(api.post('purchases/claim'));

			if (!result) {
				return;
			}

			const parts = [result.claimed
				? `Assigned ${result.claimed} record(s) to ${result.per_device.length} device(s)`
				: 'No unassigned record matches a known console'];

			if (result.linked) {
				parts.push(`linked ${result.linked} record(s) to their ticket file`);
			}

			toast(`${parts.join('; ')}. ${result.unassigned} record(s) remain unassigned.`, result.claimed ? 'ok' : 'info');
			await refresh();
		}

		// ---- Layout ----------------------------------------------------------------------

		const header = pageHeader('Known tickets',
			button('Assign by console ID', claim, '', { title: 'Give unassigned records to the device whose console ID matches their personal ticket' }),
			button('Import…', runImport),
			button('Export CSV', () => exportAs('csv'), '', { title: 'Exports the records matching the current filters' }),
			button('Export JSON', () => exportAs('json')),
			button('Issue common tickets…', async () => {
				if (await issueCommonTickets()) {
					await refresh();
				}
			}),
			button('Add record', () => editRecord(null), 'primary'));

		mount(root, header, loading());

		const stats = await loadStats();
		const tabView = tabs([
			{ id: 'records', label: 'Purchase records', render: panel => renderRecordsPanel(panel) },
			{ id: 'unknown', label: unknownTabLabel(stats), render: panel => renderUnknownPanel(panel) }
		], state.tab, id => {
			state.tab = id;
			syncUrl();
		});
		tabBar = tabView.querySelector('.tabs');

		mount(root,
			header,
			h('p', { class: 'muted' }, 'Each record tells ECS that a console owns a ticket: active records appear in the console\'s ticket list (TIVs) and their ticket file, from the Ticket library, is sent when the console downloads it.'),
			statsHost,
			section(null, tabView));

		// #/purchases/<id> (links from the Devices and Ticket library pages) opens that record
		if (/^\d+$/.test(route.path[0] || '')) {
			showDetail(Number(route.path[0]));
		}
	}
};
