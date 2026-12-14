// NUS (NetUpdateSOAP) admin page: the system update title lists consoles get
// per platform, console type and region, with computed sizes and on-disk
// status, imports (system folder, CSV), export, TitleHash controls and a
// preview of the exact GetSystemUpdate response. Data: /api/nus/... (src/webui/api/nus.js).

import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, formFields, confirmDialog, toast, act, fmt, mono,
	platformBadge, download, definitionList, showText, loading, errorBox, emptyState, loadStyles, navigate, link, copyText, modal
} from '../lib.js';

const VARIANT_LABELS = { '*': 'All consoles', ctr: 'Old 3DS', ktr: 'New 3DS', wup: 'Wii U', vwii: 'vWii (Wii mode)' };
const REGION_LABELS = { '*': 'All regions', JPN: 'Japan (JPN)', USA: 'Americas (USA)', EUR: 'Europe (EUR)', KOR: 'Korea (KOR)', TWN: 'Taiwan (TWN)', CHN: 'China (CHN)' };

const TMD_BADGES = {
	ok: ['TMD', 'ok'],
	missing: ['No TMD', 'error'],
	invalid: ['Bad TMD', 'error'],
	'version-mismatch': ['Other TMD version', 'warn']
};

const TICKET_BADGES = {
	library: ['Ticket (library)', 'ok'],
	disk: ['cetk on disk', 'ok'],
	null: ['No ticket', 'error']
};

const IMPORT_MODES = [
	{ value: 'merge', label: 'Merge: add new titles, update versions' },
	{ value: 'update', label: 'Update: only change versions of titles already listed' },
	{ value: 'replace', label: 'Replace: clear this list first' }
];

// ---- Helpers ------------------------------------------------------------------------

function small(text) {
	return h('small', { class: 'muted nus-block' }, text);
}

function stat(label, value, extra) {
	return h('div', { class: 'stat' },
		h('div', { class: 'value' }, value === null || value === undefined ? '—' : value),
		h('div', { class: 'label' }, label),
		extra || null);
}

function select(options, value, onChange, attrs = {}) {
	const element = h('select', { ...attrs, onChange: () => onChange(element.value) },
		options.map(option => h('option', { value: option.value, selected: option.value === value }, option.label)));

	return element;
}

function scopeLabel(scope) {
	return `${fmt.platform(scope.platform)} · ${VARIANT_LABELS[scope.variant] || scope.variant} · ${REGION_LABELS[scope.region] || scope.region}`;
}

function isConcrete(scope) {
	return scope.variant !== '*' && scope.region !== '*';
}

function scopeHash(scope, view) {
	const query = new URLSearchParams({
		platform: scope.platform,
		variant: scope.variant === '*' ? 'all' : scope.variant,
		region: scope.region === '*' ? 'all' : scope.region
	});

	if (view) {
		query.set('view', view);
	}

	return `#/nus?${query}`;
}

function scopeQuery(scope) {
	return { platform: scope.platform, variant: scope.variant, region: scope.region };
}

/** Indent single-line SOAP XML for reading (the copy button copies the exact text). */
function prettyXml(xml) {
	const parts = String(xml || '').match(/<[^>]+>|[^<]+/g) || [];
	const lines = [];
	let depth = 0;

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const indent = '  '.repeat(Math.max(depth, 0));

		if (part.startsWith('</')) {
			depth--;
			lines.push('  '.repeat(Math.max(depth, 0)) + part);
		} else if (part.startsWith('<?') || part.endsWith('/>')) {
			lines.push(indent + part);
		} else if (part.startsWith('<')) {
			const next = parts[i + 1];
			const after = parts[i + 2];

			if (next !== undefined && !next.startsWith('<') && after && after.startsWith('</')) {
				lines.push(indent + part + next + after);
				i += 2;
			} else if (next && next.startsWith('</')) {
				lines.push(indent + part + next);
				i += 1;
			} else {
				lines.push(indent + part);
				depth++;
			}
		} else if (part.trim()) {
			lines.push(indent + part.trim());
		}
	}

	return lines.join('\n');
}

/** Form field spec for a setting from /api/nus/settings. */
function settingField(setting) {
	const base = { name: setting.key, label: setting.key, help: setting.description };

	if (setting.options) {
		return { ...base, type: 'select', options: setting.options };
	}

	switch (setting.type) {
		case 'boolean':
			return { ...base, type: 'checkbox' };
		case 'number':
			return { ...base, type: 'number', step: 'any' };
		case 'json':
			return { ...base, type: 'json', rows: 3 };
		default:
			return { ...base, type: 'text' };
	}
}

// ---- Cells --------------------------------------------------------------------------

function sizeCell(row, field) {
	const value = row.sizes[field];
	const source = row.size_sources[field];

	if (source === 'override') {
		return [mono(fmt.number(value)), ' ', badge('set', 'info')];
	}

	if (source === 'default') {
		return h('span', { class: 'muted', title: 'Not computable from the files on disk: a default is sent' }, `${fmt.number(value)} (default)`);
	}

	return h('span', { title: fmt.bytes(value) }, mono(fmt.number(value)));
}

function diskCell(row) {
	const disk = row.disk;
	const [tmdText, tmdKind] = TMD_BADGES[disk.tmd.status] || ['?', 'muted'];
	const [ticketText, ticketKind] = TICKET_BADGES[disk.ticket.source] || TICKET_BADGES.null;
	const out = [badge(tmdText, tmdKind)];

	if (disk.tmd.status === 'version-mismatch') {
		out.push(small(`The CDN would serve v${disk.tmd.version} for tmd.${row.version}`));
	}

	if (disk.contents) {
		const { total, present, missing, mismatched } = disk.contents;
		const complete = present === total && !mismatched.length && !missing.length;

		out.push(' ', badge(`${present}/${total} contents`, complete ? 'ok' : 'warn'));

		if (missing.length) {
			out.push(small(`Missing: ${missing.slice(0, 4).join(', ')}${missing.length > 4 ? ` +${missing.length - 4}` : ''}`));
		}

		if (mismatched.length) {
			out.push(small(`Wrong size: ${mismatched.slice(0, 4).join(', ')}${mismatched.length > 4 ? ` +${mismatched.length - 4}` : ''}`));
		}
	}

	out.push(' ', badge(ticketText, ticketKind));

	if (!disk.directory) {
		out.push(small('No folder in titles/'));
	}

	return out;
}

// ---- Dialogs ------------------------------------------------------------------------

async function addTitle(scope, reload) {
	const created = await formDialog({
		title: `Add a title to ${scopeLabel(scope)}`,
		fields: [
			{ name: 'title_id', label: 'Title ID', required: true, mono: true, placeholder: scope.platform === 'ctr' ? '0004001000021000' : '0005001010000100', pattern: '(0x)?[0-9a-fA-F]{16}' },
			{ name: 'version', label: 'Version', type: 'number', min: 0, max: 65535, help: 'Empty: the highest TMD version found in titles/<platform>/system/<title ID>.' },
			{ name: 'enabled', label: 'Enabled', type: 'checkbox', value: true },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
		],
		submitLabel: 'Add',
		onSubmit: values => api.post('nus/titles', { ...scopeQuery(scope), ...values, version: values.version === null ? undefined : values.version })
	});

	if (created) {
		toast(`Added ${created.item.title_id} v${created.item.version}`);
		reload();
	}
}

async function editTitle(row, sizeFields, reload) {
	const columns = { FsSize: 'fs_size', TicketSize: 'ticket_size', TMDSize: 'tmd_size', RawSize: 'raw_size' };
	const fields = [
		{ name: 'version', label: 'Version', type: 'number', min: 0, max: 65535, required: true },
		{ name: 'enabled', label: 'Enabled', type: 'checkbox' },
		...sizeFields.map(field => ({
			name: columns[field],
			label: field,
			type: 'number',
			min: 0,
			placeholder: row.disk.computed[field] === null ? 'not computable' : `computed: ${row.disk.computed[field]}`,
			help: 'Empty = computed from the files on disk.'
		})),
		{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
	];

	const saved = await formDialog({
		title: `Edit ${row.title_id}`,
		intro: `Row of ${scopeLabel(row)}.`,
		fields,
		values: row,
		onSubmit: values => api.put(`nus/titles/${row.id}`, values)
	});

	if (saved) {
		toast('Saved');
		reload();
	}
}

async function removeTitle(row, reload) {
	const shared = row.variant === '*' || row.region === '*';
	const confirmed = await confirmDialog(
		shared
			? `${row.title_id} is listed for ${scopeLabel(row)}: removing it changes every list that uses this row.`
			: `Remove ${row.title_id} from ${scopeLabel(row)}?`,
		{ title: 'Remove title', confirmLabel: 'Remove', danger: true });

	if (confirmed && await act(api.del(`nus/titles/${row.id}`), `Removed ${row.title_id}`)) {
		reload();
	}
}

function showImportResult(title, result) {
	const list = (label, items) => items && items.length
		? [h('h3', label), h('p', { class: 'mono nus-wrap' }, items.map(item => (typeof item === 'string' ? item : `${item.titleId || `line ${item.line}`}: ${item.reason || item.error}`)).join('\n'))]
		: null;

	modal({
		title,
		wide: true,
		content: [
			definitionList([
				['List', scopeLabel(result.scope)],
				['Added', String(result.added)],
				['Versions changed', String(result.updated)],
				['Unchanged', String(result.unchanged)],
				result.removed ? ['Removed first', String(result.removed)] : null,
				result.found !== undefined ? ['Titles with a TMD', String(result.found)] : null
			]),
			list('Skipped', result.skipped),
			list('Folders without a TMD', result.noTmd),
			list('Not for this console type (left out)', result.excluded),
			list('Lines with errors', result.errors)
		],
		actions: [{ label: 'Close', kind: 'primary', onClick: close => close() }]
	});
}

async function importSystemFolder(scope, reload) {
	if (scope.platform === 'wup' && scope.variant === '*') {
		toast('Wii U and vWii titles differ: choose the Wii U or the vWii list first', 'error');
		return;
	}

	const intro = scope.platform === 'ctr'
		? 'Adds every title folder in titles/ctr/system that has a TMD, at its highest TMD version. New 3DS-only titles (title IDs with 0x20000000 in the low word) go to New 3DS lists only, and replace their Old 3DS counterparts there. The folder holds every region\'s titles: remove other regions\' titles from region lists afterwards.'
		: `Adds every title folder in titles/wup/system that has a TMD, at its highest TMD version: ${scope.variant === 'vwii' ? 'Wii (vWii) title IDs only' : '0005xxxx Wii U title IDs only'}. The folder holds every region's titles: remove other regions' titles from region lists afterwards.`;

	const result = await formDialog({
		title: `Import from the system folder into ${scopeLabel(scope)}`,
		intro,
		fields: [{ name: 'mode', label: 'Mode', type: 'select', options: IMPORT_MODES, value: 'merge' }],
		submitLabel: 'Import',
		onSubmit: values => api.post('nus/import-system-folder', { ...scopeQuery(scope), mode: values.mode })
	});

	if (result) {
		showImportResult('System folder import', result);
		reload();
	}
}

async function importCsv(scope, reload) {
	const result = await formDialog({
		title: `Import a CSV into ${scopeLabel(scope)}`,
		intro: 'One "TITLEID,VERSION" per line (nusserver tidlist), or a ninupdates title list CSV (TitleID,Region,Title versions,...; rows of other regions are skipped when this list has a region).',
		wide: true,
		fields: [
			{ name: 'file', label: 'CSV file', type: 'file', accept: '.csv,.txt,text/csv,text/plain' },
			{ name: 'text', label: 'Or paste the lines', type: 'textarea', rows: 8, placeholder: '0005001010000100,8377\n0005001010001C00,8352' },
			{ name: 'mode', label: 'Mode', type: 'select', options: IMPORT_MODES, value: 'merge' }
		],
		submitLabel: 'Import',
		onSubmit: async values => {
			const text = values.file ? await values.file.text() : values.text;

			if (!text || !text.trim()) {
				throw new Error('Choose a file or paste some lines');
			}

			return api.post('nus/import-csv', { ...scopeQuery(scope), mode: values.mode, text });
		}
	});

	if (result) {
		showImportResult('CSV import', result);
		reload();
	}
}

async function setManualHash(scope, current, reload) {
	const saved = await formDialog({
		title: 'Manual TitleHash',
		intro: 'Consoles compare this value with the one they saved after their last update: the same value means "no update". 32 hex digits.',
		fields: [{ name: 'value', label: 'TitleHash', required: true, mono: true, pattern: '[0-9a-fA-F]{32}', value: current.value }],
		onSubmit: values => api.put('nus/hash', { ...scopeQuery(scope), mode: 'manual', value: values.value })
	});

	if (saved) {
		toast('TitleHash saved');
		reload();
	}
}

// ---- Sections -----------------------------------------------------------------------

function hashSection(scope, hash, reload) {
	const useAuto = async () => {
		if (await act(api.put('nus/hash', { ...scopeQuery(scope), mode: 'auto' }), 'Automatic TitleHash in use')) {
			reload();
		}
	};

	const regenerate = async () => {
		const confirmed = await confirmDialog('Consoles of this type and region will download the title list again on their next update check. A 3DS that is in the middle of an update when the hash changes fails that update.', {
			title: 'New TitleHash',
			confirmLabel: 'Regenerate'
		});

		if (confirmed && await act(api.post('nus/hash/regenerate', scopeQuery(scope)), 'New TitleHash generated')) {
			reload();
		}
	};

	return section('TitleHash',
		h('p', { class: 'muted' }, 'GetSystemTitleHash and GetSystemUpdate return this value. Automatic: an MD5 of the list above (title IDs and versions), so it changes whenever the list changes. Manual: a fixed value.'),
		definitionList([
			['Mode', hash.mode === 'manual' ? badge('manual', 'warn') : badge('automatic', 'ok')],
			['Sent to consoles', h('code', { class: 'mono nus-wrap' }, hash.value)],
			hash.mode === 'manual' ? ['Automatic value', h('code', { class: 'mono nus-wrap' }, hash.autoValue)] : null,
			hash.salted && hash.mode === 'auto' ? ['Regenerated', 'yes (a random salt is mixed in)'] : null,
			['Changed', hash.updatedAt ? fmt.date(hash.updatedAt) : 'never']
		]),
		h('div', { class: 'toolbar' },
			hash.mode === 'manual'
				? button('Use the automatic hash', useAuto, 'primary')
				: null,
			button(hash.mode === 'manual' ? 'Change manual value…' : 'Use a manual value…', () => setManualHash(scope, hash, reload)),
			button('Regenerate', regenerate),
			button('Copy', () => copyText(hash.value), 'small')));
}

function previewSection(scope) {
	const output = h('div');

	const show = async action => {
		mount(output, loading());

		try {
			const preview = await api.get('nus/preview', { ...scopeQuery(scope), action });

			mount(output,
				preview.override ? h('div', { class: 'notice warn' }, `SOAP override #${preview.override.id} (${preview.override.mode}) is active for ${action} and is applied below.`) : null,
				h('div', { class: 'toolbar' },
					h('span', { class: 'muted' }, `${action} for DeviceId ${preview.deviceId}`),
					button('Copy exact XML', () => copyText(preview.xml), 'small'),
					button('Show as sent (one line)', () => showText(`${action} response`, preview.xml), 'small')),
				h('pre', { class: 'code' }, prettyXml(preview.xml)));
		} catch (error) {
			mount(output, errorBox(error));
		}
	};

	return section('Response preview',
		h('p', { class: 'muted' }, `The response a ${VARIANT_LABELS[scope.variant]} console of region ${scope.region} receives (MessageId and TimeStamp differ per request). Sizes are read from the files on disk at request time.`),
		h('div', { class: 'toolbar' },
			button('GetSystemUpdate', () => show('GetSystemUpdate'), 'primary'),
			button('GetSystemTitleHash', () => show('GetSystemTitleHash'))),
		output);
}

function titlesSection(scope, data, view, reload) {
	const concrete = isConcrete(scope);
	const effective = view === 'effective';
	let filter = '';
	const host = h('div');

	const renderTable = () => {
		const rows = data.items.filter(row => !filter || row.title_id.includes(filter.toUpperCase()) || (row.notes || '').toLowerCase().includes(filter.toLowerCase()));
		const columns = [
			{ key: 'title_id', label: 'Title ID', render: row => [mono(row.title_id), row.notes ? small(row.notes) : null] },
			{ key: 'version', label: 'Version', render: row => [
				mono(row.version),
				row.disk.tmd.version !== null && row.disk.tmd.version !== row.version ? small(`TMD on disk: v${row.disk.tmd.version}`) : null
			] }
		];

		if (effective) {
			columns.push({ key: 'scope', label: 'From list', render: row => [
				badge(VARIANT_LABELS[row.variant], row.variant === '*' ? 'muted' : 'info'), ' ',
				badge(row.region === '*' ? 'All regions' : row.region, row.region === '*' ? 'muted' : 'info')
			] });
		}

		for (const field of data.sizeFields) {
			columns.push({ key: field, label: field, class: 'nus-num', render: row => sizeCell(row, field) });
		}

		columns.push(
			{ key: 'disk', label: 'On disk', render: diskCell },
			{ key: 'enabled', label: 'Enabled', render: row => row.enabled ? badge('yes', 'ok') : badge('no', 'muted') },
			{ key: 'actions', label: '', render: row => h('div', { class: 'nus-actions' },
				button('Edit', () => editTitle(row, data.sizeFields, reload), 'small'),
				button(row.enabled ? 'Disable' : 'Enable', async () => {
					if (await act(api.put(`nus/titles/${row.id}`, { enabled: !row.enabled }), row.enabled ? 'Disabled' : 'Enabled')) {
						reload();
					}
				}, 'small'),
				button('Remove', () => removeTitle(row, reload), 'small danger')) }
		);

		mount(host, rows.length
			? table(columns, rows, { rowClass: row => (row.enabled ? '' : 'nus-disabled') })
			: emptyState(data.items.length ? 'No title matches the filter.' : (effective
				? 'Consoles of this type and region get no titles: they are told there is no update.'
				: 'No titles in this list yet. Add titles, import them from the system folder or import a CSV.')));
	};

	const clearList = async () => {
		const confirmed = await confirmDialog(`Remove all ${data.total} titles stored for ${scopeLabel(scope)}?`, { title: 'Clear list', confirmLabel: 'Clear', danger: true });

		if (confirmed && await act(api.del('nus/titles', scopeQuery(scope)), 'List cleared')) {
			reload();
		}
	};

	const missingFiles = data.items.filter(row => row.enabled && (row.disk.tmd.status !== 'ok' || !row.disk.ticket.source)).length;

	renderTable();

	return section(effective ? 'Titles consoles receive' : 'Titles stored in this list',
		h('div', { class: 'toolbar' },
			h('div', { class: 'nus-viewswitch' },
				button('Stored in this list', () => navigate(scopeHash(scope, 'rows')), view === 'rows' ? 'primary small' : 'small'),
				button('What consoles receive', () => navigate(scopeHash(scope, 'effective')), effective ? 'primary small' : 'small', {
					disabled: !concrete,
					title: concrete ? '' : 'Choose a console type and a region'
				})),
			h('input', { type: 'search', class: 'search', placeholder: 'Filter by title ID or notes', onInput: event => {
				filter = event.target.value.trim();
				renderTable();
			} }),
			button('Add title…', () => addTitle(scope, reload), 'primary small'),
			!effective && data.total ? button('Clear list…', clearList, 'danger small') : null),
		h('p', { class: 'muted' }, effective
			? 'Every enabled row of this console type and region, the most specific one per title (exact list, then region, then console type, then "all"). Sizes in blue were set by hand; the others are computed from the TMD, cetk and contents on disk.'
			: 'Only the rows stored for exactly this platform, console type and region. "All" rows apply to every console type / region of the platform unless a more specific row names the same title.'),
		missingFiles ? h('div', { class: 'notice warn' }, `${missingFiles} enabled title(s) have no TMD or no common ticket: consoles cannot install them until the files are in titles/${scope.platform}/system or the ticket library.`) : null,
		host);
}

function overviewSection(overview, scope) {
	const current = list => list.platform === scope.platform && list.variant === scope.variant && list.region === scope.region;

	return section('All lists',
		h('p', { class: 'muted' }, 'Every console type and region with the number of titles it receives and its TitleHash. Click a row to open it.'),
		table([
			{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
			{ key: 'variant', label: 'Console', render: row => VARIANT_LABELS[row.variant] },
			{ key: 'region', label: 'Region', render: row => row.region },
			{ key: 'titles', label: 'Titles', class: 'nus-num', render: row => fmt.number(row.titles) },
			{ key: 'hash', label: 'TitleHash', render: row => mono(row.hash) },
			{ key: 'mode', label: 'Hash', render: row => (row.mode === 'manual' ? badge('manual', 'warn') : badge('auto', 'muted')) }
		], overview.lists, {
			onRowClick: row => navigate(scopeHash(row, 'effective')),
			rowClass: row => (current(row) ? 'nus-current' : '')
		}),
		overview.scopes.length ? [
			h('h3', 'Stored rows per list'),
			table([
				{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
				{ key: 'variant', label: 'Console', render: row => VARIANT_LABELS[row.variant] || row.variant },
				{ key: 'region', label: 'Region', render: row => REGION_LABELS[row.region] || row.region },
				{ key: 'rows', label: 'Rows', class: 'nus-num', render: row => `${row.enabled} enabled / ${row.rows}` }
			], overview.scopes, { onRowClick: row => navigate(scopeHash(row, 'rows')) })
		] : null);
}

async function settingsSection(overview, reload) {
	const settings = await api.get('nus/settings');
	const values = Object.fromEntries(settings.items.map(setting => [setting.key, setting.value]));
	const form = formFields(settings.items.map(settingField), values);

	const save = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			await api.put('nus/settings', form.getValues());
			toast('Settings saved');
			reload();
		} catch (error) {
			form.setError(error.message);
		}
	};

	return section('URLs and settings',
		h('p', { class: 'muted' }, 'GetSystemUpdate sends these prefixes; consoles download TMDs, contents and cetk files from them. They come from the hostnames on the ', link('#/domains', 'Domains'), ' page.'),
		table([
			{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
			{ key: 'content', label: 'ContentPrefixURL', render: row => mono(row.urls.ContentPrefixURL) },
			{ key: 'uncached', label: 'UncachedContentPrefixURL', render: row => mono(row.urls.UncachedContentPrefixURL) },
			{ key: 'nus', label: 'NUS endpoint', render: row => mono(row.urls.NusURL) }
		], overview.platforms.map(platform => ({ platform: platform.platform, urls: overview.urls[platform.platform] }))),
		h('form', { class: 'form', onSubmit: save },
			form.element,
			h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Save settings'))),
		h('h3', 'Error codes'),
		h('p', { class: 'muted' }, '1301 is the official server\'s code (seen by Cemu); 1340 and 1341 are this server\'s own. Change any response with a SOAP override.'),
		table([
			{ key: 'code', label: 'Code', render: row => mono(row.code) },
			{ key: 'key', label: 'Meaning', render: row => row.key.replace(/_/g, ' ').toLowerCase() },
			{ key: 'message', label: 'ErrorMessage' }
		], overview.errors));
}

// ---- Page ---------------------------------------------------------------------------

export default {
	id: 'nus',
	title: 'NUS (system updates)',
	group: 'eShop services',
	order: 50,

	async render(root, route) {
		loadStyles('static/pages/nus.css');
		mount(root, pageHeader('NUS (system updates)'), loading());

		const overview = await api.get('nus/lists');
		const platforms = overview.platforms;
		const query = route.query;
		const platform = platforms.some(entry => entry.platform === query.get('platform')) ? query.get('platform') : 'wup';
		const platformInfo = platforms.find(entry => entry.platform === platform);
		const variants = platformInfo.variants.map(entry => entry.variant);
		const regions = platformInfo.regions;
		const rawVariant = query.get('variant');
		const rawRegion = query.get('region');
		const scope = {
			platform,
			variant: rawVariant === 'all' || rawVariant === '*' ? '*' : (variants.includes(rawVariant) ? rawVariant : variants[0]),
			region: rawRegion === 'all' || rawRegion === '*' ? '*' : (overview.regions.includes(rawRegion) ? rawRegion : 'USA')
		};
		const concrete = isConcrete(scope);
		const view = concrete && query.get('view') !== 'rows' ? 'effective' : 'rows';
		const reload = () => navigate(scopeHash(scope, view));

		const change = patch => {
			const next = { ...scope, ...patch };

			if (patch.platform && patch.platform !== scope.platform) {
				const info = platforms.find(entry => entry.platform === patch.platform);
				next.variant = scope.variant === '*' ? '*' : info.variants[0].variant;
				next.region = scope.region === '*' || info.regions.includes(scope.region) ? scope.region : 'USA';
			}

			navigate(scopeHash(next, view));
		};

		const regionOptions = [{ value: '*', label: REGION_LABELS['*'] }]
			.concat((regions.includes(scope.region) || scope.region === '*' ? regions : [...regions, scope.region]).map(region => ({ value: region, label: REGION_LABELS[region] || region })));

		const header = pageHeader('NUS (system updates)',
			button('Import from system folder…', () => importSystemFolder(scope, reload)),
			button('Import CSV…', () => importCsv(scope, reload)),
			button('Export CSV', () => download('nus/export-csv', { ...scopeQuery(scope), effective: view === 'effective' ? 1 : undefined })));

		const picker = h('section', { class: 'card nus-scope' },
			h('div', { class: 'toolbar' },
				h('label', h('span', 'Platform'), select(platforms.map(entry => ({ value: entry.platform, label: entry.name })), scope.platform, value => change({ platform: value }))),
				h('label', h('span', 'Console'), select([{ value: '*', label: VARIANT_LABELS['*'] }].concat(platformInfo.variants.map(entry => ({ value: entry.variant, label: entry.label }))), scope.variant, value => change({ variant: value }))),
				h('label', h('span', 'Region'), select(regionOptions, scope.region, value => change({ region: value }))),
				overview.standby ? badge('NUS in maintenance (nus.standbyMode)', 'warn') : null),
			h('p', { class: 'muted' },
				'Consoles ask NUS for the system titles of their type (', h('b', 'Old/New 3DS'), ' from the DeviceId, ', h('b', 'vWii'), ' from VirtualDeviceType 7) and region (RegionId). ',
				'Rows stored for "All consoles" or "All regions" apply to every matching list; a more specific row for the same title wins.'));

		mount(root, header, picker, loading());

		const [titles, hash] = await Promise.all([
			api.get('nus/titles', { ...scopeQuery(scope), effective: view === 'effective' ? 1 : undefined }),
			concrete ? api.get('nus/hash', scopeQuery(scope)) : Promise.resolve(null)
		]);
		const list = concrete ? overview.lists.find(entry => entry.platform === scope.platform && entry.variant === scope.variant && entry.region === scope.region) : null;
		const storedHere = overview.scopes.find(entry => entry.platform === scope.platform && entry.variant === scope.variant && entry.region === scope.region);

		const stats = h('div', { class: 'stats' },
			stat('Rows stored in this list', storedHere ? `${storedHere.enabled} / ${storedHere.rows}` : '0', small('enabled / total')),
			concrete ? stat('Titles consoles receive', fmt.number(list ? list.titles : 0)) : stat('Titles consoles receive', '—', small('choose a console type and region')),
			concrete ? stat('TitleHash', h('code', { class: 'mono nus-wrap' }, hash.value), small(hash.mode === 'manual' ? 'manual' : 'automatic')) : null);

		let settings;

		try {
			settings = await settingsSection(overview, reload);
		} catch (error) {
			settings = section('URLs and settings', errorBox(error));
		}

		mount(root,
			header,
			picker,
			stats,
			titlesSection(scope, titles, view, reload),
			concrete ? hashSection(scope, hash, reload) : null,
			concrete ? previewSection(scope) : section('Response preview', h('p', { class: 'muted' }, 'Choose a console type and a region to see the exact GetSystemUpdate response.')),
			overviewSection(overview, scope),
			settings);
	}
};
