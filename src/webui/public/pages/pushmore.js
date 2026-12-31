// Pushmore (automatic title delivery, Wii U): delivery-task lists per console (device lists)
// and per country (country lists), their published revisions, the consoles that poll them,
// the request log, settings and help.
// Data comes from /api/pushmore/... (src/webui/api/pushmore.js).
//
//   #/pushmore?tab=lists|countries|consoles|log|help
//   #/pushmore/list/<id>        list editor (tasks, publish, revisions)
//   #/pushmore/console/<id>     console detail (revision record, assignment, link, trace)

import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, formFields, confirmDialog, toast, act, fmt, mono,
	searchBox, tabs, pager, download, apiHref, navigate, definitionList, showText, loading, errorBox, emptyState, modal,
	copyText, loadStyles, link
} from '../lib.js';

const NOT_ADVERTISED = 0xFFFFFFFF;
const MAX_TASKS = 64;
const KIND_LABEL = { device: 'Device list', country: 'Country list' };
const SOURCE_LABEL = {
	console: 'assigned to the console',
	default: 'default list',
	country: 'by country'
};
const ROUTE_KIND = { revision: 'info', device: 'ok', country: 'ok', other: 'muted' };
const DUMMY_KEYS = ['execMode', 'initialState', 'idbePath', 'installTitlePath', 'totalDownloadSize', 'totalInstallSize', 'downloadDuration', 'installDuration', 'intentionalErrorDuration'];

// titleType / taskType definitions (GET pushmore/types), loaded before the page renders
let types = { title_types: [], task_types: [], status_conditions: [], results: [] };

function typeName(list, value) {
	const known = list.find(entry => entry.value === value);

	return `${value}: ${known ? known.label : 'no known meaning'}${known && !known.verified && known.label !== 'Unknown' ? ' (inferred)' : ''}`;
}

function typeCell(list, value) {
	const known = list.find(entry => entry.value === value);

	return h('span', { title: known ? known.description : 'No known meaning' }, typeName(list, value));
}

/** Select options: the documented values, plus the current value when it is another one. */
function typeOptions(list, current) {
	const values = list.map(entry => entry.value);

	if (current !== undefined && current !== null && !values.includes(current)) {
		values.push(current);
	}

	return [...values.map(value => ({ value, label: typeName(list, value) })), { value: 'other', label: 'Other value (0-255)…' }];
}

function typeHelp(list) {
	return list.map(entry => `${entry.value} = ${entry.description}`).join(' ');
}

/** The value chosen in a type select, or the number typed next to it. */
function typeValue(choice, other) {
	if (choice !== 'other') {
		return Number(choice);
	}

	if (other === null || other === undefined || !Number.isInteger(other) || other < 0 || other > 255) {
		throw new Error('Enter the other type value (0-255)');
	}

	return other;
}

// ---- Small helpers ----------------------------------------------------------------------

function idTile(label, value, sub, kind = '') {
	return h('div', { class: ['pm-id', kind] },
		h('div', { class: 'value' }, value === null || value === undefined ? '—' : String(value)),
		h('div', { class: 'label' }, label),
		sub ? h('div', { class: 'sub' }, sub) : null);
}

/** "ID 1 · rev 9999" pill for an advertised (list ID, revision) pair. */
function pairPill(listId, revision) {
	if (listId === null || listId === undefined || listId === NOT_ADVERTISED) {
		return h('span', { class: 'pm-pill none' }, 'not advertised (0xFFFFFFFF)');
	}

	return h('span', { class: 'pm-pill' }, 'ID ', h('b', String(listId)), ' · rev ', h('b', revision === null || revision === undefined ? '—' : String(revision)));
}

function draftBadge(list) {
	switch (list.draft_state) {
		case 'in-sync':
			return badge('published = draft', 'ok');
		case 'changed':
			return badge('draft changed', 'warn');
		case 'unpublished':
			return badge('never published', 'muted');
		case 'invalid':
			return badge('draft invalid', 'error');
		default:
			return null;
	}
}

function hex16(titleId) {
	return mono(titleId);
}

function select(options, value, onChange, attrs = {}) {
	const element = h('select', { ...attrs, onChange: () => onChange(element.value) },
		options.map(option => h('option', { value: option.value, selected: String(option.value) === String(value === null || value === undefined ? '' : value) }, option.label)));

	return element;
}

function listOptions(lists, emptyLabel) {
	return [
		...(emptyLabel ? [{ value: '', label: emptyLabel }] : []),
		...lists.map(list => ({ value: list.id, label: `#${list.list_id} ${list.name}${list.current_revision === null ? ' (unpublished)' : ` · rev ${list.current_revision}`}` }))
	];
}

function warningsToast(result) {
	const warnings = result && Array.isArray(result.warnings) ? result.warnings : [];

	for (const warning of [...new Set(warnings)].slice(0, 4)) {
		toast(warning, 'info');
	}
}

function settingField(setting) {
	const base = { name: setting.key, label: setting.key.replace(/^pushmore\./, ''), help: setting.description };

	if (setting.options) {
		return { ...base, type: 'select', options: setting.options };
	}

	switch (setting.type) {
		case 'boolean':
			return { ...base, type: 'checkbox' };
		case 'number':
			return { ...base, type: 'number', step: 1 };
		case 'json':
			return { ...base, type: 'json', rows: 3 };
		default:
			return { ...base, type: 'text' };
	}
}

// ---- Overview header --------------------------------------------------------------------

async function overviewHeader() {
	const overview = await api.get('pushmore/overview');
	const counts = overview.counts;

	return h('div',
		!overview.enabled ? h('div', { class: 'notice warn' }, 'Pushmore is turned off (setting pushmore.enabled): all three console routes answer 404. Turn it on in the Help & settings tab.') : null,
		h('div', { class: 'stats' },
			h('div', { class: 'stat' }, h('div', { class: 'value' }, overview.enabled ? badge('on', 'ok') : badge('off', 'error')), h('div', { class: 'label' }, 'Console routes')),
			h('div', { class: 'stat' }, h('div', { class: 'value' }, `${counts.deviceListsPublished}/${counts.deviceLists}`), h('div', { class: 'label' }, 'Device lists published')),
			h('div', { class: 'stat' }, h('div', { class: 'value' }, `${counts.countryListsPublished}/${counts.countryLists}`), h('div', { class: 'label' }, 'Country lists published')),
			h('div', { class: 'stat' }, h('div', { class: 'value' }, String(counts.consoles)), h('div', { class: 'label' }, `Consoles (${counts.linkedConsoles} linked to a device)`)),
			h('div', { class: 'stat' }, h('div', { class: 'value' }, String(counts.countryAssignments)), h('div', { class: 'label' }, 'Countries with a list')),
			h('div', { class: 'stat' }, h('div', { class: 'value' }, String(counts.requests)), h('div', { class: 'label' }, `Logged requests (${counts.failedRequests} failed)`))));
}

// ---- Lists tab -----------------------------------------------------------------------------

async function createListDialog(kind) {
	const next = await act(api.get('pushmore/lists/next-id', { kind }));

	if (!next) {
		return;
	}

	const result = await formDialog({
		title: `New ${KIND_LABEL[kind].toLowerCase()}`,
		intro: kind === 'device'
			? 'A device list is assigned to console tokens (or used as the default for every console). Its ID and revision go into the revision record; the console fetches it from /pushmo/d/<token>/<revision>.'
			: 'A country list is assigned to countries (or used as the default). Its ID and revision go into the revision record; consoles fetch it from /pushmo/c/<list ID>/<revision>.',
		fields: [
			{ name: 'list_id', label: 'List ID', type: 'number', min: 0, max: 4294967294, step: 1, value: next.list_id, required: true, help: 'Unsigned 32-bit number written in the revision record and <taskList listId>. Suggested: the next free ID. 4294967295 (0xFFFFFFFF) means "not advertised" and cannot be used.' },
			{ name: 'name', label: 'Name', placeholder: kind === 'device' ? 'e.g. Living room Wii U' : 'e.g. North America', required: true },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 },
			{ name: 'addTitles', label: 'Add titles right away', type: 'checkbox', value: true }
		],
		submitLabel: 'Create list',
		onSubmit: async values => {
			const list = await api.post('pushmore/lists', { kind, list_id: values.list_id, name: values.name, notes: values.notes || null });

			return { list, addTitles: values.addTitles };
		}
	});

	if (result) {
		toast(`${KIND_LABEL[kind]} ${result.list.list_id} created`);
		navigate(`#/pushmore/list/${result.list.id}${result.addTitles ? '?add=1' : ''}`);
	}
}

async function importListDialog(kind) {
	const result = await formDialog({
		title: `Import a ${KIND_LABEL[kind].toLowerCase()}`,
		wide: true,
		intro: 'Paste a JSON export from this page or an autoTitleDelivery XML document (for example a published revision or a console\'s saved device_download_task_list.xml). Task IDs are kept. The import becomes the draft of a new list; publish it to advertise it.',
		fields: [
			{ name: 'file', label: 'File', type: 'file', accept: '.json,.xml,application/json,application/xml,text/xml' },
			{ name: 'data', label: '…or paste the content', type: 'textarea', rows: 10 },
			{ name: 'list_id', label: 'List ID (empty = from the file, else the next free ID)', type: 'number', min: 0, max: 4294967294, step: 1 },
			{ name: 'name', label: 'Name (empty = from the file)' }
		],
		submitLabel: 'Import',
		onSubmit: async values => {
			let data = values.data;

			if (values.file) {
				data = await values.file.text();
			}

			if (!data || !data.trim()) {
				throw new Error('Choose a file or paste the content');
			}

			return api.post('pushmore/lists/import', { data, kind, list_id: values.list_id === null ? undefined : values.list_id, name: values.name || undefined });
		}
	});

	if (result) {
		warningsToast(result);
		toast(`Imported ${result.imported} task(s)`);
		navigate(`#/pushmore/list/${result.list.id}`);
	}
}

async function publishDialog(list, onDone) {
	const preview = await act(api.get(`pushmore/lists/${list.id}/preview`, { format: 'json' }));

	if (!preview) {
		return;
	}

	const diff = preview.diff;
	const result = await formDialog({
		title: `Publish ${KIND_LABEL[list.kind].toLowerCase()} ${list.list_id}`,
		wide: true,
		intro: [
			'Publishing stores the draft as an immutable snapshot (the exact XML bytes) and then advertises it in the revision record. Older revisions stay available for in-flight polls. ',
			`The draft has ${preview.diff.draft_tasks} enabled task(s) and serializes to ${fmt.bytes(preview.bytes)}.`,
			diffSummary(diff),
			diffDetails(diff)
		],
		fields: [
			{ name: 'revision', label: 'Revision', type: 'number', min: 0, max: 4294967295, step: 1, value: preview.revision, required: true, help: list.current_revision === null ? 'First publication. Any unsigned 32-bit number works (the spec\'s trials use 10000+).' : `Must be higher than the advertised revision ${list.current_revision}; revisions only increase.` },
			{ name: 'note', label: 'Note', placeholder: 'What changed (shown in the revision history)' }
		],
		submitLabel: 'Publish',
		onSubmit: values => api.post(`pushmore/lists/${list.id}/publish`, { revision: values.revision, note: values.note || undefined })
	});

	if (result) {
		toast(`Published revision ${result.revision} (${result.task_count} task(s), ${fmt.bytes(result.bytes)})`);
		await onDone();
	}

	return diff;
}

async function renderLists(panel) {
	const data = await api.get('pushmore/lists');
	const lists = data.items;

	const publish = list => publishDialog(list, () => renderLists(panel));

	const listTable = kind => table([
		{ key: 'list_id', label: 'List ID', render: row => h('span', { class: 'pm-listid' }, String(row.list_id)) },
		{ key: 'name', label: 'Name', render: row => h('span', row.name, ' ', row.is_default ? badge('default', 'info') : null, ' ', row.enabled ? null : badge('disabled', 'error')) },
		{ key: 'advertised', label: 'Advertised (ID · revision)', render: row => (row.advertised_revision === null ? h('span', { class: 'muted' }, 'not published') : pairPill(row.advertised_list_id, row.advertised_revision)) },
		{ key: 'draft', label: 'Draft', render: draftBadge },
		{ key: 'tasks', label: 'Tasks', render: row => h('span', { class: row.enabled_task_count > MAX_TASKS ? 'form-error' : '' }, `${row.enabled_task_count}/${MAX_TASKS}`, row.task_count !== row.enabled_task_count ? h('span', { class: 'muted' }, ` (+${row.task_count - row.enabled_task_count} off)`) : null) },
		{ key: 'used', label: 'Used by', render: row => (kind === 'device'
			? [`${row.console_count} console(s)`, row.is_default ? h('span', { class: 'muted' }, ' + every console without its own') : null]
			: [`${row.country_count} countr${row.country_count === 1 ? 'y' : 'ies'}`, row.countries.length ? h('span', { class: 'muted' }, ` (${row.countries.slice(0, 6).join(', ')}${row.countries.length > 6 ? '…' : ''})`) : null, row.console_count ? ` + ${row.console_count} console override(s)` : null, row.is_default ? h('span', { class: 'muted' }, ' + default') : null]) },
		{ key: 'published_at', label: 'Last published', render: row => (row.published_at ? fmt.ago(row.published_at) : '—') },
		{ key: 'actions', label: '', render: row => h('div', { class: 'pm-actions' },
			button('Open', () => navigate(`#/pushmore/list/${row.id}`), 'small'),
			button(row.next_revision === null ? 'Publish' : `Publish rev ${row.next_revision}`, () => publish(row), row.draft_changed ? 'small primary' : 'small')) }
	], lists.filter(list => list.kind === kind), {
		empty: kind === 'device' ? 'No device lists yet. Create one, add titles and publish it.' : 'No country lists yet.',
		onRowClick: row => navigate(`#/pushmore/list/${row.id}`),
		rowClass: row => (row.enabled ? '' : 'pm-disabled')
	});

	mount(panel,
		section('How to deliver titles automatically',
			h('ol', { class: 'pm-steps' },
				h('li', h('strong', 'Create a list'), ': a device list (per console token) and/or a country list (per country).'),
				h('li', h('strong', 'Add titles'), ' from the title database (task IDs are assigned automatically and stay stable).'),
				h('li', h('strong', 'Publish'), ' a revision: the server stores the exact XML and advertises the list ID + revision in the 24-byte revision record.'),
				h('li', h('strong', 'Assign'), ' device lists to consoles (Consoles tab) and country lists to countries (Countries tab), or make them the defaults.'),
				h('li', 'The console fetches the lists on its next poll (at boot and when returning to the Wii U Menu). The titles\' content and tickets must be available from this server as usual.')),
			h('div', { class: 'toolbar' },
				button('New device list…', () => createListDialog('device'), 'primary'),
				button('New country list…', () => createListDialog('country'), 'primary'),
				button('Import device list…', () => importListDialog('device')),
				button('Import country list…', () => importListDialog('country')))),
		section('Device lists', h('p', { class: 'muted' }, 'Fetched with the console token: GET /pushmo/d/<token>/<revision>.'), listTable('device')),
		section('Country lists', h('p', { class: 'muted' }, 'Fetched without a token: GET /pushmo/c/<list ID>/<revision>.'), listTable('country')));
}

// ---- Title picker -----------------------------------------------------------------------------

function openTitlePicker(list, existingTitleIds, onDone) {
	const state = { q: '', category: '', offset: 0, limit: 50, selected: new Map() };
	const results = h('div', { class: 'pm-picker-results' }, loading());
	const summary = h('span', { class: 'muted' }, 'Nothing selected');
	const options = formFields([
		{ name: 'version_mode', label: 'Title version', type: 'select', value: 'zero', options: [
			{ value: 'zero', label: '0 (as in the spec\'s fixtures)' },
			{ value: 'catalog', label: 'Version from the title database' }
		] },
		{ name: 'title_type', label: 'Title type', type: 'select', value: 'category', help: typeHelp(types.title_types), options: [
			{ value: 'category', label: 'Automatic from the title ID (update 1, DLC 2, others 0)' },
			...typeOptions(types.title_types)
		] },
		{ name: 'title_type_other', label: 'Other title type', type: 'number', min: 0, max: 255, step: 1 },
		{ name: 'task_type', label: 'Task type', type: 'select', value: 0, help: typeHelp(types.task_types), options: typeOptions(types.task_types) },
		{ name: 'task_type_other', label: 'Other task type', type: 'number', min: 0, max: 255, step: 1 },
		{ name: 'manual', label: 'Or paste title IDs (16 hex digits, one per line)', type: 'textarea', rows: 3, placeholder: '000500021012BD01' }
	]);

	const updateSummary = () => {
		summary.textContent = state.selected.size ? `${state.selected.size} title(s) selected` : 'Nothing selected';
	};

	const load = async () => {
		try {
			const data = await api.get('pushmore/titles', { q: state.q, category: state.category, limit: state.limit, offset: state.offset });

			mount(results,
				data.total === 0 && !state.q && !state.category
					? emptyState('The title database has no Wii U titles yet. Add titles on the Titles page, or paste title IDs below.')
					: table([
						{ key: 'pick', label: '', render: row => {
							const already = existingTitleIds.has(row.title_id);
							const box = h('input', { type: 'checkbox', checked: already || state.selected.has(row.title_id), disabled: already, onChange: () => {
								if (box.checked) {
									state.selected.set(row.title_id, row);
								} else {
									state.selected.delete(row.title_id);
								}

								updateSummary();
							} });

							return box;
						} },
						{ key: 'name', label: 'Title', render: row => h('div', { class: 'pm-title' }, h('span', row.name || h('span', { class: 'muted' }, 'unnamed'), existingTitleIds.has(row.title_id) ? [' ', badge('in list', 'muted')] : null), h('span', { class: 'ids' }, `${row.title_id} · ${row.title_id_dec}`)) },
						{ key: 'category', label: 'Category', render: row => badge(row.category || '?', 'info') },
						{ key: 'region', label: 'Region' },
						{ key: 'version', label: 'Version', render: row => (row.version === null ? '—' : `v${row.version}`) }
					], data.items, { empty: 'No titles match.' }),
				pager({ total: data.total, limit: state.limit, offset: state.offset, onChange: offset => {
					state.offset = offset;
					load();
				} }));
		} catch (error) {
			mount(results, errorBox(error));
		}
	};

	const submit = async close => {
		const values = options.getValues();
		const manual = String(values.manual || '').split(/[\s,;]+/).map(text => text.trim().replace(/^0x/i, '')).filter(Boolean);
		const titles = [...state.selected.keys(), ...manual.map(text => text.toUpperCase())];

		if (!titles.length) {
			options.setError('Select titles or paste title IDs');
			return;
		}

		options.setError(null);

		try {
			const result = await api.post(`pushmore/lists/${list.id}/tasks/bulk`, {
				titles: [...new Set(titles)],
				version_mode: values.version_mode,
				title_type: values.title_type === 'category' ? 0 : typeValue(values.title_type, values.title_type_other),
				task_type: typeValue(values.task_type, values.task_type_other),
				title_type_mode: values.title_type === 'category' ? 'category' : 'fixed'
			});

			close();
			toast(`Added ${result.added.length} task(s)${result.skipped.length ? `, skipped ${result.skipped.length} already in the list` : ''}`);
			warningsToast(result);
			await onDone();
		} catch (error) {
			options.setError(error.message);
		}
	};

	modal({
		title: `Add titles to ${KIND_LABEL[list.kind].toLowerCase()} ${list.list_id}`,
		wide: true,
		content: [
			h('p', { class: 'muted' }, 'Pick Wii U titles from the title database. Each one becomes a task with a new task ID (unique across all lists). The manifest only advertises the title ID: content and tickets must be available from this server\'s CDN and ticket library.'),
			h('div', { class: 'toolbar' },
				searchBox('Search name, title ID or publisher', '', text => {
					state.q = text;
					state.offset = 0;
					load();
				}),
				select([{ value: '', label: 'Any category' }, { value: 'title', label: 'Games / apps' }, { value: 'demo', label: 'Demos' }, { value: 'patch', label: 'Updates' }, { value: 'aoc', label: 'DLC' }, { value: 'system', label: 'System' }], '', value => {
					state.category = value;
					state.offset = 0;
					load();
				}),
				summary),
			results,
			h('div', { class: 'pm-picker-options' }, options.element)
		],
		actions: [
			{ label: 'Cancel', onClick: close => close() },
			{ label: 'Add selected titles', kind: 'primary', onClick: close => submit(close) }
		]
	});

	load();
}

// ---- Task dialog ------------------------------------------------------------------------------

function taskFields(task) {
	const dummy = (task && task.dummy_info) || {};
	const error = dummy.intentionalResultError || {};

	return {
		fields: [
			{ name: 'title_id', label: 'Title ID (hex)', required: true, mono: true, placeholder: '000500021012BD01', help: task ? `Written in decimal: ${task.title_id_dec}` : 'The XML carries the decimal form; the server converts it.' },
			{ name: 'task_id', label: 'Task ID', mono: true, placeholder: 'automatic', help: 'Identifies this delivery task: not a title or ticket ID. Unsigned 64-bit. Use a new one to retry a failed task, else keep it stable: NIM matches its per-task state by list ID + task ID.' },
			{ name: 'title_version', label: 'Title version', type: 'number', step: 1, min: -2147483648, max: 2147483647, help: 'Signed 32-bit.' },
			{ name: 'title_type', label: 'Title type', type: 'select', options: typeOptions(types.title_types, task && task.title_type), help: typeHelp(types.title_types) },
			{ name: 'title_type_other', label: 'Other title type', type: 'number', step: 1, min: 0, max: 255, help: 'Only for "Other value".' },
			{ name: 'task_type', label: 'Task type', type: 'select', options: typeOptions(types.task_types, task && task.task_type), help: typeHelp(types.task_types) },
			{ name: 'task_type_other', label: 'Other task type', type: 'number', step: 1, min: 0, max: 255, help: 'Only for "Other value".' },
			{ name: 'is_dummy', label: 'isDummy', type: 'checkbox' },
			{ name: 'enabled', label: 'Enabled (disabled tasks are left out when publishing)', type: 'checkbox' },
			{ name: 'account_type', label: '<account> type', type: 'select', options: [{ value: '', label: 'omit <account>' }, { value: 'none', label: 'none (0)' }, { value: 'network', label: 'network (1)' }, { value: 'device', label: 'device (2)' }] },
			{ name: 'account_id', label: '<account> id', mono: true, placeholder: '0', help: 'Unsigned 64-bit decimal.' },
			{ name: 'add_on_indices', label: '<addOnContents> indices', mono: true, placeholder: 'e.g. 0, 1', help: 'Up to 64 unsigned 16-bit values; title-specific. Empty = omit.' },
			{ name: 'title_tag', label: '<titleTag> (CDATA)', type: 'textarea', rows: 2, help: 'Shorter than 1024 bytes, no "]]>". Empty = omit.' },
			{ name: 'has_dummy', label: 'Include <dummyInfo> (dummy task configuration; omit for ordinary delivery)', type: 'checkbox' },
			{ name: 'execMode', label: 'dummyInfo execMode', type: 'number', step: 1, min: 0, max: 255 },
			{ name: 'initialState', label: 'dummyInfo initialState', type: 'number', step: 1, min: 0, max: 255 },
			{ name: 'idbePath', label: 'dummyInfo idbePath', mono: true, help: 'Shorter than 256 bytes.' },
			{ name: 'installTitlePath', label: 'dummyInfo installTitlePath', mono: true, help: 'Shorter than 256 bytes.' },
			{ name: 'totalDownloadSize', label: 'totalDownloadSize', mono: true, help: 'Signed 64-bit.' },
			{ name: 'totalInstallSize', label: 'totalInstallSize', mono: true, help: 'Signed 64-bit.' },
			{ name: 'downloadDuration', label: 'downloadDuration', mono: true, help: 'Signed 64-bit; unit unverified.' },
			{ name: 'installDuration', label: 'installDuration', mono: true, help: 'Signed 64-bit; unit unverified.' },
			{ name: 'intentionalErrorDuration', label: 'intentionalErrorDuration', mono: true, help: 'Signed 64-bit.' },
			{ name: 'result', label: 'intentionalResultError Result', mono: true, help: 'Unsigned 32-bit.' },
			{ name: 'error_code', label: 'intentionalResultError ErrorCode', mono: true, help: 'Signed 32-bit.' },
			{ name: 'notes', label: 'Notes (not sent to consoles)', type: 'textarea', rows: 2 }
		],
		values: {
			title_id: task ? task.title_id : '',
			task_id: task ? task.task_id : '',
			title_version: task ? task.title_version : 0,
			title_type: task ? task.title_type : 0,
			task_type: task ? task.task_type : 0,
			is_dummy: task ? task.is_dummy : false,
			enabled: task ? task.enabled : true,
			account_type: task && task.account ? task.account.type : '',
			account_id: task && task.account ? task.account.id : '',
			add_on_indices: task && task.add_on_indices ? task.add_on_indices.join(', ') : '',
			title_tag: task && task.title_tag !== null ? task.title_tag : '',
			has_dummy: Boolean(task && task.dummy_info),
			execMode: dummy.execMode !== undefined ? dummy.execMode : 0,
			initialState: dummy.initialState !== undefined ? dummy.initialState : 0,
			idbePath: dummy.idbePath || '',
			installTitlePath: dummy.installTitlePath || '',
			totalDownloadSize: dummy.totalDownloadSize !== undefined ? dummy.totalDownloadSize : '0',
			totalInstallSize: dummy.totalInstallSize !== undefined ? dummy.totalInstallSize : '0',
			downloadDuration: dummy.downloadDuration !== undefined ? dummy.downloadDuration : '0',
			installDuration: dummy.installDuration !== undefined ? dummy.installDuration : '0',
			intentionalErrorDuration: dummy.intentionalErrorDuration !== undefined ? dummy.intentionalErrorDuration : '0',
			result: error.Result !== undefined ? error.Result : 0,
			error_code: error.ErrorCode !== undefined ? error.ErrorCode : 0,
			notes: task && task.notes ? task.notes : ''
		}
	};
}

function taskPayload(values) {
	const payload = {
		title_id: values.title_id,
		task_id: values.task_id === '' ? null : values.task_id,
		title_version: values.title_version === null ? 0 : values.title_version,
		title_type: typeValue(values.title_type, values.title_type_other),
		task_type: typeValue(values.task_type, values.task_type_other),
		is_dummy: values.is_dummy,
		enabled: values.enabled,
		account: values.account_type ? { type: values.account_type, id: values.account_id || '0' } : null,
		add_on_indices: values.add_on_indices.trim() ? values.add_on_indices : null,
		title_tag: values.title_tag === '' ? null : values.title_tag,
		notes: values.notes || null,
		dummy_info: null
	};

	if (values.has_dummy) {
		payload.dummy_info = Object.fromEntries(DUMMY_KEYS.map(key => [key, values[key] === null ? 0 : values[key]]));
		payload.dummy_info.intentionalResultError = { Result: values.result || 0, ErrorCode: values.error_code || 0 };
	}

	return payload;
}

async function fillDlcPackIndexes(titleIdInput, indexesInput) {
	const titleId = titleIdInput.value.trim();

	if (!/^0005000c[0-9a-f]{8}$/i.test(titleId)) {
		toast('Enter a 16-digit Wii U DLC title ID (0005000C…) first.', 'error');
		return;
	}

	try {
		const { packs } = await api.get(`cas/dlc/${titleId.toUpperCase()}`);

		if (!packs.length) {
			toast(`No DLC packs have been added for ${titleId.toUpperCase()}.`, 'error');
			return;
		}

		let selected = packs[0];

		if (packs.length > 1) {
			const choice = await formDialog({
				title: 'Choose a DLC pack',
				fields: [{
					name: 'pack',
					label: 'DLC pack',
					type: 'select',
					options: packs.map(pack => ({
						value: pack.item_id,
						label: `${pack.name} — indexes ${pack.content_indexes.join(', ')}`
					}))
				}],
				values: { pack: packs[0].item_id },
				submitLabel: 'Use pack'
			});

			if (!choice) {
				return;
			}

			selected = packs.find(pack => String(pack.item_id) === choice.pack);
		}

		indexesInput.value = selected.content_indexes.join(', ');
	} catch (error) {
		toast(error.message, 'error');
	}
}

function taskDialog(list, task, onDone) {
	const { fields, values } = taskFields(task);
	const form = formFields(fields, values);
	const titleIdInput = form.inputs.get('title_id').input;
	const indexesInput = form.inputs.get('add_on_indices').input;
	const indexesField = indexesInput.closest('.field');
	const fillButton = button('Fill from DLC pack…', () => fillDlcPackIndexes(titleIdInput, indexesInput), 'small');
	let done = false;

	indexesField.after(h('div', { class: 'toolbar' },
		fillButton,
		h('span', { class: 'muted' }, 'Replaces the current indexes.')));

	const submit = async () => {
		form.setError(null);
		let result;

		try {
			const payload = taskPayload(form.getValues());
			result = task
				? await api.patch(`pushmore/lists/${list.id}/tasks/${task.id}`, payload)
				: await api.post(`pushmore/lists/${list.id}/tasks`, payload);
		} catch (error) {
			form.setError(error.message);
			return;
		}

		done = true;
		dialog.close();
		toast(task ? 'Task saved' : `Task ${result.task.task_id} added`);
		warningsToast(result);
		await onDone();
	};

	const formElement = h('form', {
		class: 'form',
		onSubmit: event => {
			event.preventDefault();
			submit();
		}
	},
	h('p', { class: 'muted' }, 'Required attributes are always written; optional children (account, addOnContents, titleTag, dummyInfo) only when set. The server never writes a status element.'),
	form.element,
	h('button', { type: 'submit', hidden: true }));

	const dialog = modal({
		title: task ? `Task ${task.task_id}` : `New task in ${KIND_LABEL[list.kind].toLowerCase()} ${list.list_id}`,
		wide: true,
		content: formElement,
		onClose: () => {
			if (!done) {
				done = true;
			}
		},
		actions: [
			{ label: 'Cancel', onClick: close => close() },
			{ label: task ? 'Save task' : 'Add task', kind: 'primary', onClick: submit }
		]
	});
}

// ---- List editor -------------------------------------------------------------------------------

function diffSummary(diff) {
	if (!diff) {
		return null;
	}

	if (diff.base_revision === null) {
		return h('div', { class: 'pm-diff' }, badge('never published', 'muted'), h('span', { class: 'muted' }, `${diff.draft_tasks} task(s) in the draft.`));
	}

	if (!diff.changed) {
		return h('div', { class: 'pm-diff' }, badge('published = draft', 'ok'), h('span', { class: 'muted' }, `The draft matches revision ${diff.base_revision}.`));
	}

	return h('div', { class: 'pm-diff' },
		badge(`draft differs from revision ${diff.base_revision}`, 'warn'),
		diff.added.length ? h('span', { class: 'added' }, `+${diff.added.length} added`) : null,
		diff.removed.length ? h('span', { class: 'removed' }, `−${diff.removed.length} removed`) : null,
		diff.modified.length ? h('span', { class: 'modified' }, `~${diff.modified.length} changed`) : null,
		diff.reordered ? h('span', { class: 'modified' }, 'reordered') : null,
		diff.list_id_changed ? h('span', { class: 'modified' }, `list ID ${diff.base_list_id} → new ID`) : null,
		h('span', { class: 'muted' }, `${diff.unchanged} unchanged`),
		diff.error ? h('span', { class: 'form-error' }, diff.error) : null);
}

/** Per-task lines of a diff (added / removed / changed tasks). */
function diffDetails(diff) {
	if (!diff || diff.base_revision === null || !diff.changed) {
		return null;
	}

	const lines = [
		...diff.added.map(task => h('li', { class: 'added' }, `+ task ${task.task_id} (${task.title_id})`)),
		...diff.removed.map(task => h('li', { class: 'removed' }, `− task ${task.task_id} (${task.title_id})`)),
		...diff.modified.map(task => h('li', { class: 'modified' }, `~ task ${task.task_id} (${task.title_id}): ${task.fields.join(', ')}`))
	];

	if (!lines.length) {
		return null;
	}

	return h('ul', { class: 'pm-diff-lines' }, lines.slice(0, 30), lines.length > 30 ? h('li', { class: 'muted' }, `… ${lines.length - 30} more`) : null);
}

async function renderListEditor(root, id, route) {
	mount(root, loading());

	let detail;

	try {
		detail = await api.get(`pushmore/lists/${id}`);
	} catch (error) {
		mount(root, pageHeader('Pushmore list'), errorBox(error), h('p', link('#/pushmore', '‹ Back to Pushmore')));
		return;
	}

	const { list, tasks, diff, revisions, consoles } = detail;
	const reload = () => renderListEditor(root, id, { ...route, query: new URLSearchParams() });
	const existing = new Set(tasks.map(task => task.title_id));

	const editList = async () => {
		const result = await formDialog({
			title: `Edit ${KIND_LABEL[list.kind].toLowerCase()} ${list.list_id}`,
			fields: [
				{ name: 'list_id', label: 'List ID', type: 'number', min: 0, max: 4294967294, step: 1, required: true, help: 'Changing the ID is an "ID change" for consoles: they fetch the list again. The new ID is advertised after the next publish.' },
				{ name: 'name', label: 'Name', required: true },
				{ name: 'enabled', label: 'Enabled (disabled lists are not advertised and their XML is not served)', type: 'checkbox' },
				{ name: 'notes', label: 'Notes', type: 'textarea', rows: 3 }
			],
			values: { list_id: list.list_id, name: list.name, enabled: list.enabled, notes: list.notes || '' },
			onSubmit: values => api.patch(`pushmore/lists/${list.id}`, { ...values, notes: values.notes || null })
		});

		if (result) {
			toast('List saved');
			await reload();
		}
	};

	const removeList = async () => {
		if (await confirmDialog(`Delete ${KIND_LABEL[list.kind].toLowerCase()} ${list.list_id} (${list.name}) with its ${tasks.length} task(s) and ${revisions.length} published revision(s)? Consoles that were advertised this list get 404 for it.`, { danger: true, confirmLabel: 'Delete list' })) {
			if (await act(api.del(`pushmore/lists/${list.id}`), 'List deleted')) {
				navigate('#/pushmore?tab=lists');
			}
		}
	};

	const toggleTask = async task => {
		if (await act(api.patch(`pushmore/lists/${list.id}/tasks/${task.id}`, { enabled: !task.enabled }))) {
			await reload();
		}
	};

	const removeTask = async task => {
		if (await confirmDialog(`Remove task ${task.task_id} (${task.title_name || task.title_id})? Its task ID is not reused.`, { danger: true, confirmLabel: 'Remove' })) {
			if (await act(api.del(`pushmore/lists/${list.id}/tasks/${task.id}`), 'Task removed')) {
				await reload();
			}
		}
	};

	const move = async (task, delta) => {
		if (await act(api.post(`pushmore/lists/${list.id}/tasks/${task.id}/move`, { delta }))) {
			await reload();
		}
	};

	const previewXml = async () => {
		const preview = await act(api.get(`pushmore/lists/${list.id}/preview`, { format: 'json' }));

		if (preview) {
			showText(`Draft as revision ${preview.revision} (${fmt.bytes(preview.bytes)})`, preview.xml);
		}
	};

	const viewRevision = async revision => {
		const data = await act(api.get(`pushmore/lists/${list.id}/revisions/${revision.revision}`, { format: 'json' }));

		if (data) {
			showText(`Revision ${data.revision} · list ID ${data.list_id} · ${fmt.bytes(data.bytes)} · sha256 ${data.sha256.slice(0, 16)}…`, data.xml);
		}
	};

	const deleteRevision = async revision => {
		if (await confirmDialog(`Delete revision ${revision.revision}? A console that still asks for it gets 404.`, { danger: true, confirmLabel: 'Delete revision' })) {
			if (await act(api.del(`pushmore/lists/${list.id}/revisions/${revision.revision}`), 'Revision deleted')) {
				await reload();
			}
		}
	};

	const importDraft = async () => {
		const result = await formDialog({
			title: 'Replace the draft',
			wide: true,
			intro: 'Paste a JSON export or an autoTitleDelivery XML document. The current draft tasks are replaced (published revisions are not touched).',
			fields: [
				{ name: 'file', label: 'File', type: 'file', accept: '.json,.xml,application/json,application/xml,text/xml' },
				{ name: 'data', label: '…or paste the content', type: 'textarea', rows: 10 }
			],
			submitLabel: 'Replace draft',
			onSubmit: async values => {
				const data = values.file ? await values.file.text() : values.data;

				if (!data || !data.trim()) {
					throw new Error('Choose a file or paste the content');
				}

				return api.post(`pushmore/lists/${list.id}/import`, { data });
			}
		});

		if (result) {
			warningsToast(result);
			toast(`Imported ${result.imported} task(s)`);
			await reload();
		}
	};

	const kindHelp = list.kind === 'device'
		? ['Console URL: ', mono(`/pushmo/d/<token>/${list.current_revision === null ? '<revision>' : list.current_revision}`), ' for every console whose device list this is.']
		: ['Console URL: ', mono(`/pushmo/c/${list.advertised_list_id === null ? list.list_id : list.advertised_list_id}/${list.current_revision === null ? '<revision>' : list.current_revision}`)];
	const overLimit = list.enabled_task_count > MAX_TASKS;

	mount(root,
		h('div', { class: 'crumbs' }, link('#/pushmore?tab=lists', 'Pushmore'), ' › ', `${KIND_LABEL[list.kind]}s`, ' › ', list.name),
		pageHeader(`${KIND_LABEL[list.kind]} ${list.list_id}: ${list.name}`,
			button('Add titles…', () => openTitlePicker(list, existing, reload), 'primary'),
			button('Add task…', () => taskDialog(list, null, reload)),
			button(list.next_revision === null ? 'Publish' : `Publish revision ${list.next_revision}…`, () => publishDialog(list, reload), list.draft_changed ? 'primary' : '')),
		h('div', { class: 'pm-ids' },
			idTile('List ID', list.list_id, list.advertised_list_id !== null && list.advertised_list_id !== list.list_id ? `advertised: ${list.advertised_list_id}` : `0x${Number(list.list_id).toString(16).toUpperCase().padStart(8, '0')}`, 'accent'),
			idTile('Advertised revision', list.current_revision === null ? 'none' : list.current_revision, list.published_at ? `published ${fmt.ago(list.published_at)}` : 'not published yet', list.current_revision === null ? 'warn' : 'accent'),
			idTile('Next revision', list.next_revision === null ? '—' : list.next_revision, 'or any higher number'),
			idTile('Tasks', `${list.enabled_task_count}/${MAX_TASKS}`, list.task_count !== list.enabled_task_count ? `${list.task_count - list.enabled_task_count} disabled` : 'enabled / maximum', overLimit ? 'warn' : ''),
			idTile('Used by', list.kind === 'device' ? `${list.console_count}` : `${list.country_count}`, list.kind === 'device' ? `console(s)${list.is_default ? ' + default' : ''}` : `countr${list.country_count === 1 ? 'y' : 'ies'}${list.is_default ? ' + default' : ''}`)),
		!list.enabled ? h('div', { class: 'notice warn' }, 'This list is disabled: it is not advertised and its XML is not served.') : null,
		overLimit ? h('div', { class: 'notice warn' }, `The draft has ${list.enabled_task_count} enabled tasks; a list holds at most ${MAX_TASKS}. Disable or remove some before publishing.`) : null,
		section('Draft',
			diffSummary(diff),
			h('p', { class: 'muted' }, kindHelp),
			h('div', { class: 'toolbar' },
				button('Preview XML', previewXml, 'small'),
				button('Export JSON', () => download(`pushmore/lists/${list.id}/export`), 'small'),
				button('Replace from file…', importDraft, 'small'),
				button('Edit list…', editList, 'small'),
				button('Delete list', removeList, 'small danger')),
			table([
				{ key: 'order', label: '#', render: row => h('span', { class: 'pm-order' },
					button('▲', () => move(row, -1), 'small', { disabled: tasks[0] === row, title: 'Move up' }),
					button('▼', () => move(row, 1), 'small', { disabled: tasks[tasks.length - 1] === row, title: 'Move down' })) },
				{ key: 'task_id', label: 'Task ID', render: row => mono(row.task_id) },
				{ key: 'title', label: 'Title', render: row => h('div', { class: 'pm-title' },
					h('span', row.title_name || h('span', { class: 'muted' }, 'not in the title database'), ' ', badge(row.title_category || '?', 'info')),
					h('span', { class: 'ids' }, `${row.title_id} · ${row.title_id_dec}`)) },
				{ key: 'title_version', label: 'Version', render: row => [String(row.title_version), row.catalog_version !== null && row.catalog_version !== row.title_version ? h('span', { class: 'muted' }, ` (db v${row.catalog_version})`) : null] },
				{ key: 'title_type', label: 'Title type', render: row => typeCell(types.title_types, row.title_type) },
				{ key: 'task_type', label: 'Task type', render: row => typeCell(types.task_types, row.task_type) },
				{ key: 'is_dummy', label: 'Dummy', render: row => (row.is_dummy ? badge('dummy', 'warn') : 'no') },
				{ key: 'extras', label: 'Optional', render: row => [
					row.account ? [badge(`account ${row.account.type}/${row.account.id}`, 'muted'), ' '] : null,
					row.add_on_indices ? [badge(`add-ons ${row.add_on_indices.join(',')}`, 'muted'), ' '] : null,
					row.title_tag !== null ? [badge(`tag "${row.title_tag.length > 20 ? `${row.title_tag.slice(0, 20)}…` : row.title_tag}"`, 'muted'), ' '] : null,
					row.dummy_info ? badge('dummyInfo', 'warn') : null,
					row.warnings.length ? [' ', h('span', { class: 'form-error', title: row.warnings.join('\n') }, '⚠')] : null
				] },
				{ key: 'enabled', label: 'On', render: row => h('input', { type: 'checkbox', checked: row.enabled, title: 'Include when publishing', onChange: () => toggleTask(row) }) },
				{ key: 'actions', label: '', render: row => h('div', { class: 'pm-actions' },
					button('Edit…', () => taskDialog(list, row, reload), 'small'),
					button('Remove', () => removeTask(row), 'small danger')) }
			], tasks, {
				empty: 'No tasks yet. Use "Add titles…" to pick titles from the title database. An empty list is still valid: it publishes a complete document with an empty taskList.',
				rowClass: row => (row.enabled ? '' : 'pm-disabled')
			})),
		section('Revision history',
			h('p', { class: 'muted' }, 'Published revisions are immutable: the console receives exactly these bytes. Old revisions are kept (setting pushmore.revisionRetention) so in-flight polls still work.'),
			table([
				{ key: 'revision', label: 'Revision', render: row => h('span', pairPill(row.list_id, row.revision), ' ', row.revision === list.current_revision ? badge('advertised', 'ok') : null) },
				{ key: 'task_count', label: 'Tasks', render: row => String(row.task_count) },
				{ key: 'bytes', label: 'Size', render: row => fmt.bytes(row.bytes) },
				{ key: 'source', label: 'Source', render: row => badge(row.source, row.source === 'trial' ? 'warn' : 'muted') },
				{ key: 'note', label: 'Note' },
				{ key: 'published_at', label: 'Published', render: row => fmt.date(row.published_at) },
				{ key: 'actions', label: '', render: row => h('div', { class: 'pm-actions' },
					button('View XML', () => viewRevision(row), 'small'),
					h('a', { class: 'btn small', href: apiHref(`pushmore/lists/${list.id}/revisions/${row.revision}`, { download: 1 }), download: '' }, 'Download'),
					row.revision !== list.current_revision ? button('Delete', () => deleteRevision(row), 'small danger') : null) }
			], revisions, { empty: 'Not published yet.' })),
		list.kind === 'device'
			? section('Consoles using this list',
				list.is_default ? h('p', { class: 'muted' }, 'This is the default device list: every console without its own device list gets it.') : null,
				table([
					{ key: 'label', label: 'Console', render: row => link(`#/pushmore/console/${row.id}`, row.label || row.token) },
					{ key: 'token', label: 'Token', render: row => mono(row.token) }
				], consoles, { empty: 'No console has this list assigned (assign it on the Consoles tab).' }))
			: section('Countries and consoles using this list',
				list.is_default ? h('p', { class: 'muted' }, 'This is the default country list: consoles whose country has no list get it.') : null,
				h('p', list.countries.length ? ['Countries: ', list.countries.join(', ')] : h('span', { class: 'muted' }, 'No countries assigned (assign them on the Countries tab).')),
				consoles.length ? table([
					{ key: 'label', label: 'Console override', render: row => link(`#/pushmore/console/${row.id}`, row.label || row.token) },
					{ key: 'token', label: 'Token', render: row => mono(row.token) }
				], consoles) : null),
		list.notes ? section('Notes', h('p', list.notes)) : null);

	if (route && route.query && route.query.get('add') === '1') {
		history.replaceState(null, '', `#/pushmore/list/${list.id}`);
		openTitlePicker(list, existing, reload);
	}
}

// ---- Countries tab ---------------------------------------------------------------------------

async function renderCountries(panel) {
	const [data, listsData] = await Promise.all([api.get('pushmore/countries'), api.get('pushmore/lists')]);
	const countryLists = listsData.items.filter(list => list.kind === 'country');
	const deviceLists = listsData.items.filter(list => list.kind === 'device');
	const selected = new Set();
	const selectionLabel = h('span', { class: 'muted' }, 'No countries selected');
	const reload = () => renderCountries(panel);
	const options = listOptions(countryLists, 'no list (use the default)');
	let bulkList = countryLists.length ? String(countryLists[0].id) : '';

	const updateSelection = () => {
		selectionLabel.textContent = selected.size ? `${selected.size} selected: ${[...selected].sort().join(', ')}` : 'No countries selected';
	};

	const assign = async (payload, message) => {
		if (await act(api.put('pushmore/countries', payload), message)) {
			await reload();
		}
	};

	const saveDefaults = async (key, value) => {
		if (await act(api.put('pushmore/defaults', { [key]: value === '' ? null : Number(value) }), 'Default saved')) {
			await reload();
		}
	};

	const regions = [...data.regions, null];
	const byRegion = region => data.items.filter(item => (region === null ? !data.regions.includes(item.region) : item.region === region));

	mount(panel,
		section('Defaults',
			h('p', { class: 'muted' }, 'Which country list a console gets: its own country-list override (Consoles tab) → the list of its country (console country override, else the linked device\'s country, else the Country of its latest ECS request) → the default country list → not advertised (0xFFFFFFFF). Device lists: the console\'s own → the default device list → not advertised.'),
			h('div', { class: 'grid' },
				h('label', { class: 'field' }, h('span', 'Default country list'),
					select(listOptions(countryLists, 'none (not advertised)'), data.defaults.country.list_ref || '', value => saveDefaults('country_list_ref', value)),
					h('small', data.defaults.country.missing ? `Configured list ID ${data.defaults.country.list_id} does not exist.` : 'For consoles whose country has no list.')),
				h('label', { class: 'field' }, h('span', 'Default device list'),
					select(listOptions(deviceLists, 'none (not advertised)'), data.defaults.device.list_ref || '', value => saveDefaults('device_list_ref', value)),
					h('small', data.defaults.device.missing ? `Configured list ID ${data.defaults.device.list_id} does not exist.` : 'For consoles without their own device list.')))),
		section('Assign country lists',
			countryLists.length ? null : h('div', { class: 'notice' }, 'Create a country list on the Lists tab first.'),
			h('div', { class: 'toolbar' },
				select(listOptions(countryLists), bulkList, value => {
					bulkList = value;
				}),
				button('Assign to selected', () => {
					if (!selected.size) {
						toast('Select countries first', 'error');
						return;
					}

					assign({ countries: [...selected], list_ref: Number(bulkList) }, `Assigned ${selected.size} countr${selected.size === 1 ? 'y' : 'ies'}`);
				}, 'primary', { disabled: !countryLists.length }),
				button('Clear selected', () => {
					if (selected.size) {
						assign({ countries: [...selected], list_ref: null }, 'Assignments cleared');
					}
				}),
				selectionLabel),
			h('div', { class: 'pm-regions' }, regions.map(region => {
				const items = byRegion(region);

				if (!items.length) {
					return null;
				}

				const boxes = [];
				const regionLabel = region === null ? 'Other codes' : region;

				return h('div', { class: 'card pm-region' },
					h('h3',
						h('span', regionLabel, h('span', { class: 'muted' }, ` · ${items.length} countr${items.length === 1 ? 'y' : 'ies'}`)),
						h('span', { class: 'pm-inline' },
							button('Select all', () => {
								for (const box of boxes) {
									box.checked = true;
									selected.add(box.dataset.code);
								}

								updateSelection();
							}, 'small'), ' ',
							region !== null && countryLists.length ? button(`Assign ${region} to the chosen list`, () => assign({ region, list_ref: Number(bulkList) }, `Assigned region ${region}`), 'small') : null)),
					table([
						{ key: 'pick', label: '', render: row => {
							const box = h('input', { type: 'checkbox', dataset: { code: row.code }, onChange: () => {
								if (box.checked) {
									selected.add(row.code);
								} else {
									selected.delete(row.code);
								}

								updateSelection();
							} });
							boxes.push(box);

							return box;
						} },
						{ key: 'code', label: 'Code', render: row => mono(row.code) },
						{ key: 'name', label: 'Country', render: row => [row.name, row.known ? null : [' ', badge('not in the country table', 'muted')]] },
						{ key: 'list', label: 'Country list', render: row => h('span', { class: 'pm-inline' },
							select(options, row.list_ref || '', value => assign({ countries: [row.code], list_ref: value === '' ? null : Number(value) }, `${row.code} updated`)),
							row.list_ref ? [' ', pairPill(row.list_id, row.current_revision)] : null) },
						{ key: 'consoles', label: 'Consoles', render: row => (row.consoles ? String(row.consoles) : '—') }
					], items));
			})),
			h('div', { class: 'toolbar' },
				h('span', { class: 'muted' }, 'Country code not listed?'),
				button('Assign another code…', async () => {
					const result = await formDialog({
						title: 'Assign a country code',
						fields: [
							{ name: 'code', label: 'Country code (ISO 3166-1 alpha-2)', required: true, placeholder: 'e.g. NN' },
							{ name: 'list_ref', label: 'Country list', type: 'select', options: listOptions(countryLists), required: true }
						],
						onSubmit: values => api.put('pushmore/countries', { countries: [values.code], list_ref: Number(values.list_ref) })
					});

					if (result) {
						toast('Assigned');
						await reload();
					}
				}, 'small', { disabled: !countryLists.length }))));
}

// ---- Consoles tab ---------------------------------------------------------------------------

function effectiveCell(effective, kind) {
	if (!effective) {
		return '—';
	}

	if (!effective.advertised) {
		return h('div', { class: 'pm-title' }, pairPill(NOT_ADVERTISED, 0), h('span', { class: 'ids' }, effective.reason || ''));
	}

	return h('div', { class: 'pm-title' },
		h('span', pairPill(effective.list_id, effective.revision), ' ', effective.name),
		h('span', { class: 'ids' }, SOURCE_LABEL[effective.source] || effective.source,
			kind === 'country' && effective.country ? ` · country ${effective.country}${effective.country_source ? ` (${effective.country_source})` : ''}` : '',
			effective.skipped && effective.skipped.length ? ` · skipped: ${effective.skipped.join('; ')}` : ''));
}

function deviceCell(entry) {
	if (!entry.device) {
		return h('span', { class: 'muted' }, entry.link_mode === 'manual' ? 'not linked (manual)' : (entry.link_note || 'not linked yet'));
	}

	return h('div', { class: 'pm-title' },
		h('span', link(`#/devices/${entry.device.id}`, entry.device.device_id), ' ', badge(entry.link_mode === 'manual' ? 'manual' : 'auto', entry.link_mode === 'manual' ? 'info' : 'ok')),
		h('span', { class: 'ids' }, [entry.device.account_id ? `account ${entry.device.account_id}` : null, entry.device.country ? `country ${entry.device.country}` : null].filter(Boolean).join(' · ')));
}

async function addConsoleDialog(onDone) {
	const result = await formDialog({
		title: 'Add a console token',
		intro: 'Consoles are added automatically on their first revision poll. Add one by hand when you already know its token (from the request log).',
		fields: [
			{ name: 'token', label: 'Token', required: true, mono: true, placeholder: '32 lowercase hex digits' },
			{ name: 'label', label: 'Label', placeholder: 'e.g. Living room Wii U' }
		],
		submitLabel: 'Add console',
		onSubmit: values => api.post('pushmore/consoles', values)
	});

	if (result) {
		navigate(`#/pushmore/console/${result.id}`);
		await onDone();
	}
}

async function renderConsoles(panel) {
	const state = { q: '', offset: 0, limit: 50 };
	const host = h('div', loading());

	const load = async () => {
		const data = await api.get('pushmore/consoles', { q: state.q, limit: state.limit, offset: state.offset });

		mount(host,
			table([
				{ key: 'console', label: 'Console', render: row => h('div', { class: 'pm-title' },
					h('span', row.label || h('span', { class: 'muted' }, 'unlabelled'), ' ', row.enabled ? null : badge('disabled', 'error'), row.documented_token ? null : [' ', badge('unusual token', 'warn')]),
					h('span', { class: 'ids' }, row.token)) },
				{ key: 'device', label: 'Linked device', render: deviceCell },
				{ key: 'device_list', label: 'Device list (advertised)', render: row => effectiveCell(row.effective && row.effective.device, 'device') },
				{ key: 'country_list', label: 'Country list (advertised)', render: row => effectiveCell(row.effective && row.effective.country, 'country') },
				{ key: 'last_seen_at', label: 'Last poll', render: row => (row.last_seen_at ? h('div', { class: 'pm-title' }, fmt.ago(row.last_seen_at), h('span', { class: 'ids' }, row.last_ip || '')) : 'never') },
				{ key: 'poll_count', label: 'Polls', render: row => String(row.poll_count) },
				{ key: 'last_device_get', label: 'Last device GET', render: row => (row.last_device_get_at ? h('span', badge(String(row.last_device_get_status), row.last_device_get_status === 200 ? 'ok' : 'error'), ' rev ', String(row.last_device_get_revision), h('span', { class: 'muted' }, ` ${fmt.ago(row.last_device_get_at)}`)) : '—') }
			], data.items, {
				empty: 'No console has polled yet. Point pushmore.wup.shop.* and pushmo.wup.shop.* at this server (Domains page); consoles poll at boot and when returning to the Wii U Menu.',
				onRowClick: row => navigate(`#/pushmore/console/${row.id}`),
				rowClass: row => (row.enabled ? '' : 'pm-disabled')
			}),
			pager({ total: data.total, limit: state.limit, offset: state.offset, onChange: offset => {
				state.offset = offset;
				load();
			} }));
	};

	mount(panel,
		h('p', { class: 'muted' }, 'Each console polls with its own token. Unknown tokens are recorded automatically and linked to their device from the ECS GetAccountStatus (SYSTEM) call that follows the poll from the same IP address.'),
		h('div', { class: 'toolbar' },
			searchBox('Search token, label, IP or device ID', '', text => {
				state.q = text;
				state.offset = 0;
				load();
			}),
			button('Add console…', () => addConsoleDialog(load))),
		host);

	await load();
}

// ---- Console detail ----------------------------------------------------------------------------

async function linkDeviceDialog(entry, onDone) {
	const candidates = await act(api.get(`pushmore/consoles/${entry.id}/candidates`));
	const resultHost = h('div', loading());
	let dialog = null;

	const choose = async device => {
		if (await act(api.patch(`pushmore/consoles/${entry.id}`, { device_ref: device }), device ? 'Device linked' : 'Link removed')) {
			dialog.close();
			await onDone();
		}
	};

	const search = async q => {
		try {
			const data = await api.get('pushmore/devices', { q, limit: 20 });

			mount(resultHost, table([
				{ key: 'device_id', label: 'Device', render: row => mono(row.device_id) },
				{ key: 'account_id', label: 'Account' },
				{ key: 'country', label: 'Country' },
				{ key: 'serial_no', label: 'Serial' },
				{ key: 'last_seen_at', label: 'Last seen', render: row => fmt.ago(row.last_seen_at) },
				{ key: 'pick', label: '', render: row => button('Link', () => choose(row.id), 'small primary') }
			], data.items, { empty: 'No Wii U devices match.' }));
		} catch (error) {
			mount(resultHost, errorBox(error));
		}
	};

	dialog = modal({
		title: `Link ${entry.label || entry.token} to a device`,
		wide: true,
		content: [
			candidates && candidates.items.length ? [
				h('h3', 'Devices seen from this console\'s IP around its polls'),
				table([
					{ key: 'device_id', label: 'Device', render: row => mono(row.device_id) },
					{ key: 'account_id', label: 'Account' },
					{ key: 'country', label: 'Country' },
					{ key: 'system_calls', label: 'GetAccountStatus SYSTEM', render: row => String(row.system_calls) },
					{ key: 'closest_ms', label: 'Closest to a poll', render: row => `${(row.closest_ms / 1000).toFixed(1)} s` },
					{ key: 'pick', label: '', render: row => button('Link', () => choose(row.device_ref), 'small primary') }
				], candidates.items)
			] : h('p', { class: 'muted' }, 'No ECS request from this console\'s IP was seen around its polls.'),
			h('h3', 'All Wii U devices'),
			h('div', { class: 'toolbar' }, searchBox('Search device ID, account, serial', '', search)),
			resultHost
		],
		actions: [
			{ label: 'Remove link', onClick: () => choose(null) },
			{ label: 'Close', kind: 'primary', onClick: close => close() }
		]
	});

	search('');
}

function traceTable(trace) {
	return table([
		{ key: 'at', label: 'Time', render: row => new Date(row.at).toLocaleTimeString() + ` · ${new Date(row.at).toLocaleDateString()}` },
		{ key: 'source', label: 'Request', render: row => (row.source === 'ecs'
			? h('span', badge('ECS', 'info'), ' ', row.kind, row.service_level ? h('span', { class: 'muted' }, ` (${row.service_level})`) : null)
			: h('span', badge(row.kind, ROUTE_KIND[row.kind] || 'muted'), ' ', row.revision !== null && row.revision !== undefined ? pairPill(row.list_id, row.revision) : null)) },
		{ key: 'status', label: 'Result', render: row => (row.source === 'ecs'
			? badge(`HTTP ${row.status} · ErrorCode ${row.error_code === null ? '?' : row.error_code}`, row.ok ? 'ok' : 'error')
			: badge(`HTTP ${row.status}${row.bytes ? ` · ${row.bytes} B` : ''}`, row.ok ? 'ok' : 'error')) },
		{ key: 'ip', label: 'IP', render: row => row.ip || '—' },
		{ key: 'note', label: 'Details', class: 'note', render: row => row.note || row.path || '' }
	], trace.events, { empty: 'No requests from this console are in the logs.' });
}

async function renderConsoleDetail(root, id) {
	mount(root, loading());

	let entry;
	let record;

	try {
		[entry, record] = await Promise.all([api.get(`pushmore/consoles/${id}`), api.get(`pushmore/consoles/${id}/revision-record`)]);
	} catch (error) {
		mount(root, pageHeader('Pushmore console'), errorBox(error), h('p', link('#/pushmore?tab=consoles', '‹ Back to consoles')));
		return;
	}

	const [listsData, countriesData] = await Promise.all([api.get('pushmore/lists'), api.get('pushmore/countries')]);
	const deviceLists = listsData.items.filter(list => list.kind === 'device');
	const countryLists = listsData.items.filter(list => list.kind === 'country');
	const reload = () => renderConsoleDetail(root, id);
	const traceHost = h('div', loading());

	const form = formFields([
		{ name: 'label', label: 'Label' },
		{ name: 'device_list_ref', label: 'Device list', type: 'select', options: listOptions(deviceLists, 'default device list') },
		{ name: 'country_list_ref', label: 'Country list override', type: 'select', options: listOptions(countryLists, 'by country (no override)') },
		{ name: 'country', label: 'Country override', type: 'select', options: [{ value: '', label: 'from the linked device / ECS requests' }, ...countriesData.items.map(country => ({ value: country.code, label: `${country.code} ${country.name}` }))] },
		{ name: 'enabled', label: 'Enabled (a disabled console is advertised nothing)', type: 'checkbox' },
		{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
	], {
		label: entry.label || '',
		device_list_ref: entry.device_list_ref || '',
		country_list_ref: entry.country_list_ref || '',
		country: entry.country || '',
		enabled: entry.enabled,
		notes: entry.notes || ''
	});

	const save = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			const values = form.getValues();
			await api.patch(`pushmore/consoles/${entry.id}`, {
				label: values.label || null,
				device_list_ref: values.device_list_ref === '' ? null : Number(values.device_list_ref),
				country_list_ref: values.country_list_ref === '' ? null : Number(values.country_list_ref),
				country: values.country || null,
				enabled: values.enabled,
				notes: values.notes || null
			});
			toast('Console saved');
			await reload();
		} catch (error) {
			form.setError(error.message);
		}
	};

	const remove = async () => {
		if (await confirmDialog(`Delete console ${entry.label || entry.token}? It is recorded again on its next poll (when recording unknown consoles is on).`, { danger: true, confirmLabel: 'Delete' })) {
			if (await act(api.del(`pushmore/consoles/${entry.id}`), 'Console deleted')) {
				navigate('#/pushmore?tab=consoles');
			}
		}
	};

	const autoMode = async () => {
		const result = await act(api.patch(`pushmore/consoles/${entry.id}`, { link_mode: 'auto' }));

		if (result) {
			toast(result.device ? 'Linked automatically' : 'Automatic linking on (no matching ECS request yet)', result.device ? 'ok' : 'info');
			await reload();
		}
	};

	const loadTrace = async () => {
		mount(traceHost, loading());

		try {
			const trace = await api.get(`pushmore/consoles/${entry.id}/trace`, { limit: 200 });
			const diagnosis = trace.diagnosis;

			mount(traceHost,
				h('div', { class: ['notice', 'pm-diagnosis', diagnosis.stage === 'lists-fetched' ? '' : 'warn'] },
					h('strong', 'Last poll: '), diagnosis.summary,
					diagnosis.hints.length ? h('ul', diagnosis.hints.map(hint => h('li', hint))) : null),
				h('div', { class: 'pm-trace' }, traceTable(trace)),
				h('p', { class: 'muted' }, `IP addresses considered: ${trace.ips.join(', ') || 'none'}. Country list GETs carry no token, so they are matched by IP.`));
		} catch (error) {
			mount(traceHost, errorBox(error));
		}
	};

	mount(root,
		h('div', { class: 'crumbs' }, link('#/pushmore?tab=consoles', 'Pushmore consoles'), ' › ', entry.label || entry.token),
		pageHeader(entry.label || 'Console', button('Delete console', remove, 'danger')),
		h('div', { class: 'pm-ids' },
			idTile('Device list', entry.effective.device.advertised ? `ID ${entry.effective.device.list_id}` : 'none', entry.effective.device.advertised ? `revision ${entry.effective.device.revision}` : entry.effective.device.reason, entry.effective.device.advertised ? 'accent' : 'warn'),
			idTile('Country list', entry.effective.country.advertised ? `ID ${entry.effective.country.list_id}` : 'none', entry.effective.country.advertised ? `revision ${entry.effective.country.revision}` : entry.effective.country.reason, entry.effective.country.advertised ? 'accent' : 'warn'),
			idTile('Polls', entry.poll_count, entry.last_seen_at ? `last ${fmt.ago(entry.last_seen_at)}` : 'never polled'),
			idTile('Device', entry.device ? entry.device.device_id : 'not linked', entry.device ? `${entry.link_mode} link` : (entry.link_note || ''), entry.device ? '' : 'warn')),
		section('Revision record (what GET /pushmore/r/<token> returns now)',
			h('div', { class: 'pm-hex' }, record.hex),
			table([
				{ key: 'offset', label: 'Offset', render: row => mono(row.offset) },
				{ key: 'label', label: 'Word' },
				{ key: 'value', label: 'Value', render: row => [String(row.value), row.notAdvertised ? [' ', badge('not advertised', 'muted')] : null] },
				{ key: 'hex', label: 'Hex (big-endian)', render: row => mono(row.hex) }
			], record.words),
			definitionList([
				['Revision URL', mono(record.urls.revision)],
				['Device list URL', record.urls.device ? mono(record.urls.device) : h('span', { class: 'muted' }, `not fetched (${record.device.reason})`)],
				['Country list URL', record.urls.country ? mono(record.urls.country) : h('span', { class: 'muted' }, `not fetched (${record.country.reason})`)],
				['Device list', effectiveCell(record.device, 'device')],
				['Country list', effectiveCell(record.country, 'country')]
			]),
			h('div', { class: 'toolbar' }, button('Copy hex', () => copyText(record.hex), 'small'))),
		h('div', { class: 'grid' },
			section('Assignment',
				h('form', { class: 'form', onSubmit: save },
					form.element,
					h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Save')))),
			section('Console',
				definitionList([
					['Token', [mono(entry.token), entry.documented_token ? null : [' ', badge('not 32 hex digits', 'warn')]]],
					['Linked device', deviceCell(entry)],
					['Link', entry.link_note || '—'],
					['First seen', fmt.date(entry.first_seen_at)],
					['Last poll', entry.last_seen_at ? `${fmt.date(entry.last_seen_at)} from ${entry.last_ip || '?'}` : 'never'],
					['User-Agent', entry.last_user_agent ? mono(entry.last_user_agent) : '—'],
					['Last advertised', h('span', 'device ', pairPill(entry.last_device_list_id, entry.last_device_revision), ' country ', pairPill(entry.last_country_list_id, entry.last_country_revision))],
					['Last device GET', entry.last_device_get_at ? `HTTP ${entry.last_device_get_status} for revision ${entry.last_device_get_revision}, ${fmt.ago(entry.last_device_get_at)}` : '—'],
					['Added by', entry.created_by]
				]),
				h('div', { class: 'toolbar' },
					button(entry.device ? 'Change device link…' : 'Link to a device…', () => linkDeviceDialog(entry, reload), 'small'),
					entry.link_mode === 'manual' ? button('Back to automatic linking', autoMode, 'small') : null))),
		section('Request trace',
			h('p', { class: 'muted' }, 'This console\'s Pushmore requests and the ECS requests of its device / IP address, oldest first (spec section 6). Expected order: revision GET → ECS GetAccountStatus (SYSTEM) → device list GET → country list GET.'),
			h('div', { class: 'toolbar' }, button('Refresh', loadTrace, 'small')),
			traceHost));

	loadTrace();
}

// ---- Trials tab -----------------------------------------------------------------------------

function trialTaskTable(tasks) {
	return tasks.length
		? table([
			{ key: 'task_id', label: 'Task ID', render: row => mono(row.task_id) },
			{ key: 'name', label: 'Title' },
			{ key: 'title_id', label: 'Hex ID', render: row => hex16(row.title_id) },
			{ key: 'title_id_dec', label: 'Decimal in the XML', render: row => mono(row.title_id_dec) }
		], tasks)
		: h('p', { class: 'muted' }, 'Empty list (a complete document with an empty taskList).');
}

export async function renderTrials(panel) {
	const [data, consoles] = await Promise.all([api.get('pushmore/trials'), api.get('pushmore/consoles', { limit: 200 })]);
	const resultHost = h('div');
	const parseHost = h('div');

	const run = async (trial, values) => {
		const result = await act(api.post(`pushmore/trials/${trial.id}`, {
			device_list_ref: Number(values.device_list_ref),
			country_list_ref: Number(values.country_list_ref),
			console_ref: values.console_ref === '' ? null : Number(values.console_ref),
			revision: values.revision === null ? undefined : values.revision
		}));

		if (!result) {
			return;
		}

		toast(`Trial ${trial.id} published at revision ${result.revision}`);
		mount(resultHost, section(`Trial ${trial.id} published`,
			h('div', { class: 'pm-hex' }, result.expected_record.hex),
			definitionList([
				['Revision record', `(1, ${result.revision}) device list ${result.device.list_id}, (${result.country.list_id}, ${result.revision}) country list`],
				['Device list', `${result.device.name}: ${result.device.task_count} task(s), ${result.device.bytes} bytes`],
				['Country list', `${result.country.name}: ${result.country.task_count} task(s), ${result.country.bytes} bytes`],
				['Console', result.console ? `${result.console.label || result.console.token}: both lists assigned` : 'No console chosen: assign the lists on the Consoles / Countries tabs (or as defaults).']
			]),
			h('h3', 'Evidence to collect'),
			h('ul', { class: 'pm-evidence' }, result.evidence.map(item => h('li', item))),
			h('p', { class: 'muted' }, 'The drafts of both lists were not changed. Reboot the console or return to the Wii U Menu, then check the console\'s request trace.')));
		await renderTrials(panel);
		panel.prepend(resultHost);
	};

	const parseFile = async event => {
		event.preventDefault();
		const textarea = event.target.querySelector('textarea');

		try {
			const parsed = await api.post('pushmore/tools/parse', { xml: textarea.value });

			mount(parseHost,
				definitionList([
					['Root', `autoTitleDelivery formatVersion="${parsed.formatVersion}" type="${parsed.type}"`],
					['Task lists', parsed.lists.map(list => `listId ${list.list_id} revision ${list.revision} (${list.tasks.length} task(s))`).join('; ') || 'none'],
					['Warnings', parsed.warnings.join('; ') || 'none'],
					parsed.roundTrip ? ['Byte-identical to this server\'s output', parsed.roundTrip.identical ? badge('yes', 'ok') : badge('no (whitespace or attribute differences)', 'warn')] : null
				]),
				parsed.lists.map(list => h('div',
					h('h3', `listId ${list.list_id} · revision ${list.revision}`),
					table([
						{ key: 'task_id', label: 'Task ID', render: row => mono(row.task_id) },
						{ key: 'title_id', label: 'Title ID', render: row => hex16(row.title_id) },
						{ key: 'title_version', label: 'Version' },
						{ key: 'title_type', label: 'Title type', render: row => typeCell(types.title_types, row.title_type) },
						{ key: 'task_type', label: 'Task type', render: row => typeCell(types.task_types, row.task_type) },
						{ key: 'status', label: 'Status (condition / result / errorCode)', render: row => (row.status ? [
							h('div', `${row.status.condition} / ${row.status.result} / ${row.status.errorCode}`),
							row.status.decoded && Number(row.status.result) ? h('div', { class: 'muted' }, [row.status.decoded.hex, row.status.decoded.name, row.status.decoded.description].filter(Boolean).join(' · ')) : null
						] : '—') }
					], list.tasks, { empty: 'Zero tasks (parsed).' }))));
		} catch (error) {
			mount(parseHost, errorBox(error));
		}
	};

	const trialCard = trial => {
		const highest = list => (list && list.current_revision !== null ? list.current_revision : -1);
		const form = formFields([
			{ name: 'device_list_ref', label: 'Device list', type: 'select', options: listOptions(data.deviceLists), required: true },
			{ name: 'country_list_ref', label: 'Country list', type: 'select', options: listOptions(data.countryLists), required: true },
			{ name: 'console_ref', label: 'Assign both lists to console', type: 'select', options: [{ value: '', label: 'no (assign them yourself)' }, ...consoles.items.map(entry => ({ value: entry.id, label: entry.label ? `${entry.label} (${entry.token.slice(0, 8)}…)` : entry.token }))] },
			{ name: 'revision', label: 'Revision (both lists)', type: 'number', min: 0, max: 4294967295, step: 1, help: 'Empty = the trial\'s revision, or higher than both lists\' current revisions.' }
		]);
		const suggest = () => {
			const values = form.getValues();
			const device = data.deviceLists.find(list => String(list.id) === String(values.device_list_ref));
			const country = data.countryLists.find(list => String(list.id) === String(values.country_list_ref));

			return Math.max(trial.revision, highest(device) + 1, highest(country) + 1);
		};
		const revisionInput = form.inputs.get('revision').input;
		const refresh = () => {
			revisionInput.placeholder = String(suggest());
		};

		form.inputs.get('device_list_ref').input.addEventListener('change', refresh);
		form.inputs.get('country_list_ref').input.addEventListener('change', refresh);
		refresh();

		return section(`Trial ${trial.id} · ${trial.name}`,
			h('p', trial.summary),
			h('p', 'Revision record arguments as in the spec: ', mono(`(${trial.record_args.join(', ')})`), h('span', { class: 'muted' }, ' — list IDs here are the ones of the lists you choose.')),
			h('div', { class: 'grid' },
				h('div', h('h3', 'Device XML'), trialTaskTable(trial.device_tasks)),
				h('div', h('h3', 'Country XML'), trialTaskTable(trial.country_tasks))),
			h('h3', 'Expected evidence'),
			h('ul', { class: 'pm-evidence' }, trial.evidence.map(item => h('li', item))),
			data.deviceLists.length && data.countryLists.length
				? h('form', { class: 'form', onSubmit: event => {
					event.preventDefault();
					run(trial, form.getValues());
				} },
				h('div', { class: 'pm-trial-form' }, form.element),
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, `Publish trial ${trial.id}`)))
				: h('div', { class: 'notice' },
					'A trial needs a device list and a country list (the capture used list ID 1 for both). ',
					button('Create the trial lists', createTrialLists, 'small primary')));
	};

	// One click: a device list and a country list (list ID 1 when free, as in the capture)
	const createTrialLists = async () => {
		const created = await act(async () => {
			const made = [];

			for (const [kind, lists, name] of [['device', data.deviceLists, 'Trial device list'], ['country', data.countryLists, 'Trial country list']]) {
				if (!lists.length) {
					made.push(await api.post('pushmore/lists', { kind, name }));
				}
			}

			return made;
		});

		if (created) {
			toast(`Created ${created.map(list => `${list.kind} list ${list.list_id}`).join(' and ')}`);
			await renderTrials(panel);
		}
	};

	mount(panel,
		h('div', { class: 'notice' },
			'Spec section 6: the earlier transport run used revision 9999; the zero-task and one-task XML trials are pending. ',
			'All three routes must agree on the revision for each run. A trial publishes the trial tasks to the chosen lists in one transaction (both XML bodies are stored before the revision record advertises them). ',
			'The lists\' drafts are not changed, so the Lists tab shows them as "draft changed" afterwards.'),
		data.items.map(trialCard),
		section('Console files to compare',
			h('p', 'Firmware path ', mono(data.consoleFiles.firmwarePath), ' (FTP view ', mono(data.consoleFiles.ftpPath), ').'),
			table([
				{ key: 'name', label: 'File', render: row => mono(row.name) },
				{ key: 'use', label: 'Diagnostic use' }
			], data.consoleFiles.files),
			h('h3', 'Check a file from the console'),
			h('p', { class: 'muted' }, 'Paste a saved list or task_register_status_list.xml (root type tsl) to see what it decodes to, including status condition, result and errorCode.'),
			h('form', { class: 'form', onSubmit: parseFile },
				h('textarea', { rows: 8, class: 'mono', placeholder: '<?xml version="1.0" encoding="UTF-8"?>\n<autoTitleDelivery formatVersion="1" type="tsl">…' }),
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn' }, 'Decode'))),
			parseHost));
}

// ---- Log tab --------------------------------------------------------------------------------

async function renderLog(panel) {
	const state = { route: '', status: '', token: '', offset: 0, limit: 100 };
	const host = h('div', loading());

	const load = async () => {
		const data = await api.get('pushmore/log', { route: state.route, status: state.status, token: state.token, limit: state.limit, offset: state.offset });

		mount(host,
			table([
				{ key: 'created_at', label: 'Time', render: row => fmt.date(row.created_at) },
				{ key: 'route', label: 'Route', render: row => badge(row.route, ROUTE_KIND[row.route] || 'muted') },
				{ key: 'path', label: 'Request', render: row => h('div', { class: 'pm-title' }, mono(`${row.method || 'GET'} ${row.path || ''}`), h('span', { class: 'ids' }, row.host || '')) },
				{ key: 'pair', label: 'List · revision', render: row => (row.revision !== null && row.revision !== undefined ? pairPill(row.list_id, row.revision) : '—') },
				{ key: 'http_status', label: 'Status', render: row => badge(String(row.http_status), row.http_status < 400 ? 'ok' : 'error') },
				{ key: 'bytes', label: 'Bytes', render: row => String(row.bytes) },
				{ key: 'ip', label: 'IP' },
				{ key: 'note', label: 'Details', render: row => [row.console_ref ? [link(`#/pushmore/console/${row.console_ref}`, 'console'), ' · '] : null, row.note || ''] }
			], data.items, { empty: 'No Pushmore requests logged yet.' }),
			pager({ total: data.total, limit: state.limit, offset: state.offset, onChange: offset => {
				state.offset = offset;
				load();
			} }));
	};

	const reload = () => {
		state.offset = 0;
		return load();
	};

	mount(panel,
		h('div', { class: 'toolbar' },
			select([{ value: '', label: 'Every route' }, { value: 'revision', label: 'Revision record' }, { value: 'device', label: 'Device list' }, { value: 'country', label: 'Country list' }, { value: 'other', label: 'Other paths' }], '', value => {
				state.route = value;
				reload();
			}),
			select([{ value: '', label: 'Any status' }, { value: 'ok', label: 'Served' }, { value: 'error', label: 'Failed (404...)' }], '', value => {
				state.status = value;
				reload();
			}),
			searchBox('Exact token', '', text => {
				state.token = text;
				reload();
			}),
			button('Refresh', load, 'small'),
			button('Clear log', async () => {
				if (await confirmDialog('Delete every logged Pushmore request?', { danger: true, confirmLabel: 'Clear' })) {
					if (await act(api.del('pushmore/log'), 'Log cleared')) {
						await reload();
					}
				}
			}, 'small danger')),
		host);

	await load();
}

// ---- Help & settings tab ------------------------------------------------------------------------

async function renderHelp(panel) {
	const [overview, settings] = await Promise.all([api.get('pushmore/overview'), api.get('pushmore/settings')]);
	const values = Object.fromEntries(settings.items.map(setting => [setting.key, setting.value]));
	const form = formFields(settings.items.map(settingField), values);
	const recordHost = h('div');
	const recordForm = formFields([
		{ name: 'device_list_id', label: 'Device list ID', type: 'number', min: 0, max: 4294967295, step: 1, value: 1, help: 'Empty = 0xFFFFFFFF (not advertised).' },
		{ name: 'device_revision', label: 'Device revision', type: 'number', min: 0, max: 4294967295, step: 1, value: 9999 },
		{ name: 'country_list_id', label: 'Country list ID', type: 'number', min: 0, max: 4294967295, step: 1, value: 1, help: 'Empty = 0xFFFFFFFF (not advertised).' },
		{ name: 'country_revision', label: 'Country revision', type: 'number', min: 0, max: 4294967295, step: 1, value: 9999 }
	]);

	const save = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			await api.put('pushmore/settings', form.getValues());
			toast('Settings saved');
		} catch (error) {
			form.setError(error.message);
		}
	};

	const encode = async event => {
		event.preventDefault();
		recordForm.setError(null);

		try {
			const input = recordForm.getValues();
			const decoded = await api.post('pushmore/tools/record', Object.fromEntries(Object.entries(input).map(([key, value]) => [key, value === null ? '' : value])));
			mount(recordHost, h('div', { class: 'pm-hex' }, decoded.hex));
		} catch (error) {
			recordForm.setError(error.message);
		}
	};

	mount(panel,
		section('How Pushmore works',
			h('ol', { class: 'pm-steps' },
				h('li', 'The console (NIM) GETs ', mono('/pushmore/r/<token>'), ' and receives 24 bytes: six big-endian 32-bit words ', mono('1, 0, device list ID, device revision, country list ID, country revision'), '. A list ID of 0xFFFFFFFF means "not advertised" (the worker skips it).'),
				h('li', 'NIM compares both pairs with its stored state. When a list ID changed or a revision rose, it calls ECS ', mono('GetAccountStatus'), ' with ServiceLevel SYSTEM (answered by this server\'s ECS).'),
				h('li', 'It then GETs the lists that need refreshing, device before country: ', mono('/pushmo/d/<token>/<device revision>'), ' and ', mono('/pushmo/c/<country list ID>/<country revision>'), '. Note the spelling change from pushmore to pushmo.'),
				h('li', 'NIM saves both bodies, decodes them and registers the tasks. Registration, entitlement checks, scheduling and the download itself are later stages.')),
			h('p', 'A manifest only advertises title IDs: it contains no package bytes and no CDN URL. The console downloads content and tickets through the normal CDN / ticket flow, so the titles must be available from this server (title files on the CDN and tickets in the ticket library).'),
			h('p', 'Publishing stores the exact XML first and only then advertises the new revision, so a console never sees a revision whose XML does not exist. Revisions only increase; keep task IDs stable (NIM matches per-task state by list ID + task ID).'),
			h('p', { class: 'muted' }, 'There is no task-result callback: a successful list GET proves bytes were served, nothing more.')),
		section('Console URLs',
			h('p', { class: 'muted' }, 'Built from the hostnames on the ', link('#/domains', 'Domains'), ' page (pushmore / pushmo). The routes answer on any hostname.'),
			definitionList([
				['Revision record', mono(overview.urls.revision)],
				['Device list', mono(overview.urls.device)],
				['Country list', mono(overview.urls.country)]
			])),
		section('Revision record calculator',
			h('form', { class: 'form', onSubmit: encode },
				h('div', { class: 'pm-trial-form' }, recordForm.element),
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn' }, 'Encode'))),
			recordHost),
		section('Settings',
			h('form', { class: 'form', onSubmit: save },
				form.element,
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Save settings')))));
}

// ---- Page ------------------------------------------------------------------------------------

export default {
	id: 'pushmore',
	title: 'Pushmore (auto delivery)',
	group: 'eShop services',
	order: 55,

	async render(root, route) {
		loadStyles('static/pages/pushmore.css');
		types = await api.get('pushmore/types');

		if (route.path[0] === 'list' && route.path[1]) {
			return renderListEditor(root, Number(route.path[1]), route);
		}

		if (route.path[0] === 'console' && route.path[1]) {
			return renderConsoleDetail(root, Number(route.path[1]));
		}

		const active = route.query.get('tab') || 'lists';
		const header = h('div', loading());

		mount(root,
			pageHeader('Pushmore (automatic title delivery)',
				button('New device list…', () => createListDialog('device'), 'primary'),
				button('New country list…', () => createListDialog('country'))),
			h('p', { class: 'muted' }, 'Advertise titles for automatic delivery to Wii U consoles (NIM auto_title_delivery). Manage device lists (per console token) and country lists (per country), publish revisions and follow each console\'s polls. Every list shows its list ID and the advertised revision.'),
			header,
			tabs([
				{ id: 'lists', label: 'Lists', render: renderLists },
				{ id: 'countries', label: 'Countries', render: renderCountries },
				{ id: 'consoles', label: 'Consoles', render: renderConsoles },
				{ id: 'log', label: 'Request log', render: renderLog },
				{ id: 'help', label: 'Help & settings', render: renderHelp }
			], active, id => {
				const hash = `#/pushmore?tab=${id}`;

				if (location.hash !== hash) {
					history.replaceState(null, '', hash);
				}
			}));

		try {
			mount(header, await overviewHeader());
		} catch (error) {
			mount(header, errorBox(error));
		}
	}
};
