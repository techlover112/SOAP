// Titles: the title database (names, publishers, versions...) and each title's files.
//
//   #/titles?q=&platform=&category=&enabled=&sort=&offset=   searchable list
//   #/titles/<id>                                           detail: metadata, TMD, file check, uploads

import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, modal, toast, act, fmt, mono,
	platformBadge, PLATFORM_OPTIONS, searchBox, pager, navigate, definitionList, loading, errorBox, emptyState
} from '../lib.js';
import {
	uploads, fileDropzone, confirmReplace, cdnHash, joinPath, verificationSummary, verificationTable, tmdDetails
} from './cdn.js';

const PAGE_SIZE = 50;

const CATEGORY_OPTIONS = [
	{ value: 'title', label: 'Games & apps' },
	{ value: 'patch', label: 'Updates' },
	{ value: 'aoc', label: 'DLC' },
	{ value: 'demo', label: 'Demos' },
	{ value: 'system', label: 'System' }
];

const CATEGORY_LABELS = Object.fromEntries(CATEGORY_OPTIONS.map(option => [option.value, option.label]));

const SORT_OPTIONS = [
	{ value: 'title_id:asc', label: 'Title ID' },
	{ value: 'name:asc', label: 'Name' },
	{ value: 'updated_at:desc', label: 'Recently changed' },
	{ value: 'downloads:desc', label: 'Most downloaded' },
	{ value: 'size:desc', label: 'Largest' }
];

// Files a title folder may hold (same rule as PUT cdn/title/...): canonical name or null
function canonicalFileName(name) {
	const lower = String(name || '').toLowerCase();
	let match;

	if (lower === 'title.tmd' || lower === 'title.tik' || lower === 'cetk') {
		return lower;
	}

	if ((match = /^tmd\.(\d{1,5})$/.exec(lower)) && Number(match[1]) <= 0xFFFF) {
		return `tmd.${Number(match[1])}`;
	}

	if ((match = /^([0-9a-f]{8})(\.app)?$/.exec(lower))) {
		return `${match[1]}.app`;
	}

	if ((match = /^([0-9a-f]{8})\.h3$/.exec(lower))) {
		return `${match[1]}.h3`;
	}

	return null;
}

function categoryBadge(category) {
	return badge(CATEGORY_LABELS[category] || category, 'muted');
}

// ---- Add / edit -----------------------------------------------------------------------

function titleFields({ editing = false } = {}) {
	return [
		{
			name: 'title_id',
			label: 'Title ID',
			required: !editing,
			readonly: editing,
			mono: true,
			placeholder: '0005000010101A00',
			help: editing ? null : '16 hex digits. The platform and category (game, update, DLC...) follow from it.'
		},
		{
			name: 'platform',
			label: 'Platform',
			type: 'select',
			readonly: editing,
			options: [{ value: '', label: 'Automatic (from the title ID)' }, ...PLATFORM_OPTIONS],
			help: editing ? null : 'Only needed for title IDs that start with neither 0005 (Wii U) nor 0004 (3DS).'
		},
		{ name: 'name', label: 'Name', placeholder: 'Mario Kart 8' },
		{ name: 'publisher', label: 'Publisher' },
		{ name: 'region', label: 'Region', placeholder: 'USA, EUR, JPN, ALL…' },
		{ name: 'product_code', label: 'Product code', mono: true, placeholder: 'WUP-P-AMKE' },
		{ name: 'version', label: 'Version', type: 'number', min: 0, max: 65535, help: 'Read from title.tmd when the folder is scanned or a TMD is uploaded.' },
		{ name: 'size', label: 'Size in bytes', type: 'number', min: 0, help: 'Read from title.tmd (sum of the content sizes).' },
		{ name: 'icon_url', label: 'Icon URL', placeholder: 'https://…' },
		{ name: 'description', label: 'Description', type: 'textarea', rows: 3 },
		{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2, help: 'Only shown here.' },
		{ name: 'enabled', label: 'Enabled', type: 'checkbox', value: true, help: 'Untick to mark the title as unavailable without deleting it.' }
	];
}

/** Drop empty strings for create (server treats missing and empty alike, but keeps requests tidy). */
function compact(values) {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== '' && value !== null && value !== undefined));
}

async function addTitle(initial = {}) {
	return formDialog({
		title: 'Add title',
		fields: titleFields(),
		values: initial,
		submitLabel: 'Add',
		wide: true,
		onSubmit: values => api.post('titles', compact(values))
	});
}

async function editTitle(row) {
	return formDialog({
		title: `Edit ${row.name || row.title_id}`,
		fields: titleFields({ editing: true }),
		values: row,
		wide: true,
		onSubmit: values => api.put(`titles/${row.id}`, values)
	});
}

async function deleteTitle(row) {
	return new Promise(resolve => {
		let done = false;
		const filesBox = h('input', { type: 'checkbox' });
		const content = [
			h('p', 'Remove ', h('strong', row.name || row.title_id), ' (', mono(row.title_id), ') from the title database?'),
			row.directory
				? h('label', { class: 'field checkbox' }, filesBox,
					h('span', 'Also delete its files'),
					h('small', 'Deletes the folder ', mono(row.directory), ' and everything in it. Otherwise the files stay on the CDN.'))
				: h('p', { class: 'muted' }, 'This title has no folder on disk.')
		];

		modal({
			title: 'Delete title',
			content,
			onClose: () => {
				if (!done) {
					resolve(false);
				}
			},
			actions: [
				{ label: 'Cancel', onClick: close => close() },
				{ label: 'Delete', kind: 'danger', onClick: async close => {
					const deleteFiles = Boolean(row.directory) && filesBox.checked;
					const result = await act(api.del(`titles/${row.id}`, deleteFiles ? { deleteFiles: 1 } : undefined));

					if (result) {
						done = true;
						close();
						toast(result.filesDeleted ? `Deleted the title and ${result.directory}` : 'Title deleted');
						resolve(true);
					}
				} }
			]
		});
	});
}

async function scanFolder(onDone) {
	const result = await act(api.post('titles/scan'));

	if (!result) {
		return;
	}

	const summary = `${result.created} added, ${result.updated} updated, ${result.unchanged} unchanged`;
	const problems = [...result.misplaced, ...result.failed];

	if (!problems.length) {
		toast(`Scan finished: ${summary}`);
	} else {
		modal({
			title: 'Scan finished',
			wide: true,
			content: [
				h('p', summary),
				result.misplaced.length ? [
					h('h3', 'Folders in the wrong category'),
					h('p', { class: 'muted' }, 'The CDN only looks for a title in the folder of its category, so these were skipped.'),
					table([
						{ key: 'directory', label: 'Folder', render: row => h('a', { href: cdnHash(row.directory) }, mono(row.directory)) },
						{ key: 'expected', label: 'Should be', render: row => mono(row.expected) }
					], result.misplaced)
				] : null,
				result.failed.length ? [
					h('h3', 'Errors'),
					table([
						{ key: 'directory', label: 'Folder', render: row => mono(row.directory) },
						{ key: 'error', label: 'Error' }
					], result.failed)
				] : null
			],
			actions: [{ label: 'Close', kind: 'primary', onClick: close => close() }]
		});
	}

	onDone();
}

// ---- List -------------------------------------------------------------------------------

function listState(query) {
	return {
		q: query.get('q') || '',
		platform: query.get('platform') || '',
		category: query.get('category') || '',
		enabled: query.get('enabled') || '',
		sort: SORT_OPTIONS.some(option => option.value === query.get('sort')) ? query.get('sort') : SORT_OPTIONS[0].value,
		offset: Math.max(0, Number(query.get('offset')) || 0)
	};
}

function listHash(state) {
	const params = new URLSearchParams();

	for (const key of ['q', 'platform', 'category', 'enabled']) {
		if (state[key]) {
			params.set(key, state[key]);
		}
	}

	if (state.sort !== SORT_OPTIONS[0].value) {
		params.set('sort', state.sort);
	}

	if (state.offset) {
		params.set('offset', state.offset);
	}

	const text = params.toString();

	return text ? `#/titles?${text}` : '#/titles';
}

function select(options, value, onChange) {
	const element = h('select', { onChange: () => onChange(element.value) },
		options.map(option => h('option', { value: option.value, selected: option.value === value }, option.label)));

	return element;
}

async function renderList(root, route) {
	const state = listState(route.query);
	const results = h('div', loading());

	const load = async () => {
		// Keep the filters in the address bar without re-rendering the page (no hashchange)
		history.replaceState(null, '', listHash(state));
		const [sort, order] = state.sort.split(':');

		let data;

		try {
			data = await api.get('titles', {
				q: state.q,
				platform: state.platform,
				category: state.category,
				enabled: state.enabled,
				sort,
				order,
				limit: PAGE_SIZE,
				offset: state.offset
			});
		} catch (error) {
			mount(results, errorBox(error));
			return;
		}

		if (!data.total) {
			const filtered = state.q || state.platform || state.category || state.enabled;

			mount(results, emptyState(filtered
				? 'No titles match these filters.'
				: 'The title database is empty. Use "Scan titles folder" to add every title already in the raw CDN, or add one by hand.'));
			return;
		}

		mount(results,
			table([
				{ key: 'title_id', label: 'Title ID', render: row => h('a', { href: `#/titles/${row.id}` }, mono(row.title_id)) },
				{ key: 'name', label: 'Name', render: row => h('div',
					h('div', row.name || h('span', { class: 'muted' }, 'Unnamed'), row.enabled ? null : [' ', badge('Disabled', 'warn')]),
					row.publisher ? h('div', { class: 'muted', style: { fontSize: '12px' } }, row.publisher) : null) },
				{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
				{ key: 'category', label: 'Type', render: row => categoryBadge(row.category) },
				{ key: 'version', label: 'Version', class: 'num', render: row => (row.version === null ? null : `v${row.version}`) },
				{ key: 'size', label: 'Size', class: 'num', render: row => (row.size === null ? null : fmt.bytes(row.size)) },
				{ key: 'on_disk', label: 'Files', render: row => (row.on_disk ? badge('On disk', 'ok') : badge('No folder', 'muted')) },
				{ key: 'tickets', label: 'Tickets', class: 'num', render: row => fmt.number(row.tickets) },
				{ key: 'purchases', label: 'Owners', class: 'num', render: row => fmt.number(row.purchases) },
				{ key: 'downloads', label: 'Downloads', class: 'num', render: row => fmt.number(row.downloads) },
				{ key: 'actions', label: '', class: 'actions', render: row => button('Edit', async () => {
					if (await editTitle(row)) {
						toast('Title saved');
						load();
					}
				}, 'small') }
			], data.items, { onRowClick: row => navigate(`#/titles/${row.id}`) }),
			pager({
				total: data.total,
				limit: PAGE_SIZE,
				offset: state.offset,
				onChange: offset => {
					state.offset = offset;
					load();
				}
			}));
	};

	const update = changes => {
		Object.assign(state, changes, { offset: 0 });
		load();
	};

	mount(root,
		pageHeader('Titles',
			button('Scan titles folder', () => scanFolder(load)),
			button('Add title', async () => {
				const created = await addTitle();

				if (created) {
					toast('Title added');
					navigate(`#/titles/${created.id}`);
				}
			}, 'primary')),
		h('div', { class: 'toolbar' },
			searchBox('Search title ID, name, publisher, product code', state.q, q => update({ q })),
			select([{ value: '', label: 'All platforms' }, ...PLATFORM_OPTIONS], state.platform, platform => update({ platform })),
			select([{ value: '', label: 'All types' }, ...CATEGORY_OPTIONS], state.category, category => update({ category })),
			select([{ value: '', label: 'Enabled and disabled' }, { value: '1', label: 'Enabled' }, { value: '0', label: 'Disabled' }], state.enabled, enabled => update({ enabled })),
			select(SORT_OPTIONS.map(option => ({ ...option, label: `Sort: ${option.label}` })), state.sort, sort => update({ sort }))),
		results);

	await load();
}

// ---- Detail -----------------------------------------------------------------------------

function statsCard(title) {
	return section('Activity',
		h('div', { class: 'stats' },
			h('div', { class: 'stat' }, h('div', { class: 'value' }, fmt.number(title.downloads)), h('div', { class: 'label' }, 'CDN downloads')),
			h('div', { class: 'stat' }, h('div', { class: 'value' }, fmt.number(title.tickets)), h('div', { class: 'label' }, 'Tickets in the library')),
			h('div', { class: 'stat' }, h('div', { class: 'value' }, fmt.number(title.purchases)), h('div', { class: 'label' }, 'Active purchase records'))),
		title.stats.length
			? table([
				{ key: 'file', label: 'File', render: row => mono(row.file) },
				{ key: 'downloads', label: 'Downloads', class: 'num', render: row => fmt.number(row.downloads) },
				{ key: 'last_download_at', label: 'Last download', render: row => h('span', { title: fmt.date(row.last_download_at) }, fmt.ago(row.last_download_at)) }
			], title.stats)
			: h('p', { class: 'muted' }, 'No console has downloaded this title from the CDN yet.'));
}

function detailsCard(title) {
	return section('Details',
		h('div', { style: { display: 'flex', gap: '16px', alignItems: 'flex-start' } },
			title.icon_url ? h('img', { src: title.icon_url, alt: '', width: 64, height: 64, style: { borderRadius: '10px', flex: 'none', objectFit: 'cover' } }) : null,
			h('div', { style: { flex: '1', minWidth: 0 } }, definitionList([
				['Title ID', mono(title.title_id)],
				['Platform', platformBadge(title.platform)],
				['Type', h('span', categoryBadge(title.category), ' ', mono(title.category))],
				['Name', title.name],
				['Publisher', title.publisher],
				['Region', title.region],
				['Product code', title.product_code ? mono(title.product_code) : null],
				['Version', title.version === null ? null : `v${title.version}`],
				['Size', title.size === null ? null : `${fmt.bytes(title.size)} (${fmt.number(title.size)} bytes)`],
				['Status', title.enabled ? badge('Enabled', 'ok') : badge('Disabled', 'warn')],
				['Description', title.description ? h('span', { style: { whiteSpace: 'pre-wrap' } }, title.description) : null],
				['Notes', title.notes ? h('span', { style: { whiteSpace: 'pre-wrap' } }, title.notes) : null],
				['Added', fmt.date(title.created_at)],
				['Changed', fmt.date(title.updated_at)]
			]))));
}

function filesCard(title) {
	const verify = title.verify;

	if (!verify.exists) {
		return section('Files',
			h('div', { class: 'notice' },
				'There is no folder for this title in the raw CDN yet. Uploading files below creates ', mono(`titles/${title.expected_directory}`), '.'));
	}

	return section('Files',
		h('div', { class: 'toolbar' },
			verificationSummary(verify),
			verify.hasTicket ? badge('title.tik present', 'ok') : badge('No title.tik', 'muted'),
			verify.hasCetk ? badge('cetk present', 'ok') : badge('No cetk', 'muted'),
			h('a', { href: cdnHash(title.directory), class: 'btn small' }, 'Browse folder')),
		verificationTable(verify, { directory: title.directory, contents: title.contents }),
		verify.extra.length
			? h('p', { class: 'muted', style: { marginTop: '10px' } }, 'Other files in the folder: ', verify.extra.map((name, index) => [index ? ', ' : '', mono(name)]))
			: null);
}

function tmdCard(title) {
	const tmd = title.verify.tmd;

	if (!title.verify.exists) {
		return null;
	}

	return section('Title metadata (title.tmd)',
		tmd ? tmdDetails(tmd) : h('div', { class: 'notice warn' }, 'The folder has no readable title.tmd, so its contents cannot be checked. Upload one below.'));
}

function uploadCard(getTitle) {
	const overwriteBox = h('input', { type: 'checkbox' });

	const queueFiles = async files => {
		const title = getTitle();
		const accepted = [];
		const rejected = [];

		for (const entry of files) {
			const name = canonicalFileName(entry.file.name);

			if (name) {
				accepted.push({ file: entry.file, name });
			} else {
				rejected.push(entry.file.name);
			}
		}

		if (rejected.length) {
			toast(`Not CDN file names, skipped: ${rejected.join(', ')}`, 'error');
		}

		if (!accepted.length) {
			return;
		}

		// Ask once, up front, about files the folder already has (the server answers 409 otherwise)
		const present = new Set([
			...(title.verify.files || []).filter(file => file.actualSize !== null).map(file => file.name.toLowerCase()),
			...(title.verify.extra || []).map(name => name.toLowerCase()),
			title.verify.tmd ? 'title.tmd' : null,
			title.verify.hasTicket ? 'title.tik' : null,
			title.verify.hasCetk ? 'cetk' : null
		].filter(Boolean));
		const clashes = accepted.filter(entry => present.has(entry.name)).map(entry => entry.name);
		const ask = clashes.length > 0 && !overwriteBox.checked;
		const choice = ask ? await confirmReplace(clashes) : (overwriteBox.checked ? 'replace' : 'new-only');

		if (!choice) {
			return;
		}

		const overwrite = choice === 'replace';
		const selected = choice === 'skip' ? accepted.filter(entry => !present.has(entry.name)) : accepted;

		// title.tmd first, so the title database is updated before the contents arrive
		selected.sort((a, b) => (b.name === 'title.tmd') - (a.name === 'title.tmd'));

		uploads.add(selected.map(entry => ({
			file: entry.file,
			path: `cdn/title/${title.platform}/${title.title_id}/${encodeURIComponent(entry.name)}`,
			label: joinPath(title.expected_directory, entry.name),
			maxBytes: title.maxUploadBytes,
			overwrite,
			titleId: title.title_id
		})));
	};

	return section('Upload files',
		h('p', { class: 'muted' },
			'Accepted names: ', mono('title.tmd'), ', ', mono('tmd.<version>'), ', ', mono('title.tik'), ', ', mono('cetk'), ', ',
			mono('<content id>.app'), ' (or just ', mono('<content id>'), ') and ', mono('<content id>.h3'), '. ',
			'A title.tik or cetk is also imported into the ticket library, and a title.tmd refreshes the version and size above.'),
		fileDropzone({
			text: 'Drop this title\'s CDN files here (several at once is fine)',
			onFiles: files => queueFiles(files)
		}),
		h('label', { class: 'field checkbox' }, overwriteBox, h('span', 'Replace existing files without asking')),
		uploads.element);
}

let teardown = [];

async function renderDetail(root, id) {
	let title = null;
	const body = h('div', loading());
	const header = h('div');

	const refresh = async () => {
		try {
			title = await api.get(`titles/${encodeURIComponent(id)}`);
		} catch (error) {
			mount(header, pageHeader('Title', h('a', { href: '#/titles', class: 'btn' }, '← All titles')));
			mount(body, errorBox(error));
			return false;
		}

		document.title = `${title.name || title.title_id} · SOAP Admin`;

		mount(header,
			pageHeader(title.name || title.title_id,
				h('a', { href: '#/titles', class: 'btn' }, '← All titles'),
				title.directory ? h('a', { href: cdnHash(title.directory), class: 'btn' }, 'Browse files') : null,
				button('Edit', async () => {
					if (await editTitle(title)) {
						toast('Title saved');
						refresh();
					}
				}),
				button('Delete', async () => {
					if (await deleteTitle(title)) {
						navigate('#/titles');
					}
				}, 'danger')),
			h('p', { class: 'muted', style: { marginTop: '-10px' } },
				mono(title.title_id), ' · ', fmt.platform(title.platform), ' · ', CATEGORY_LABELS[title.category] || title.category,
				title.directory ? [' · ', mono(`titles/${title.directory}`)] : ' · no folder on disk'));

		mount(body,
			h('div', { class: 'grid' }, detailsCard(title), statsCard(title)),
			filesCard(title),
			tmdCard(title));

		return true;
	};

	mount(root, header, body);

	if (!await refresh()) {
		return;
	}

	root.append(uploadCard(() => title));

	// Re-check the folder when this title's uploads finish
	teardown.push(uploads.onIdle(finished => {
		if (finished.some(item => item.titleId === title.title_id && item.status === 'done')) {
			refresh();
		}
	}));
}

export default {
	id: 'titles',
	title: 'Titles',
	group: 'Content',
	order: 20,

	async render(root, route) {
		if (route.path.length) {
			return renderDetail(root, route.path[0]);
		}

		return renderList(root, route);
	},

	destroy() {
		for (const stop of teardown) {
			stop();
		}

		teardown = [];
	}
};
