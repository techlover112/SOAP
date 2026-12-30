// CAS (CatalogingSOAP) admin page: the catalogue consoles list (items, title attributes, content
// sets and groups, eCard items and pricings, funds and points pricings, messages, country migrate
// attributes), CAS settings and a response preview. Data comes from /api/cas/...
// (src/webui/api/cas.js).

import { signatureBadge } from '../signature.js';
import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, formFields, confirmDialog, act, fmt, mono,
	platformBadge, PLATFORM_OPTIONS, searchBox, tabs, pager, definitionList, showText, toast, loadStyles, link
} from '../lib.js';

const LICENSE_KINDS = ['PERMANENT', 'DEMO', 'TRIAL', 'RENTAL', 'SUBSCRIPT', 'SERVICE'];
const ANY_PLATFORM_OPTIONS = [{ value: '*', label: 'Every platform' }, ...PLATFORM_OPTIONS];
const FILTER_PLATFORM_OPTIONS = [{ value: '', label: 'All platforms' }, ...PLATFORM_OPTIONS];

const AMOUNT_HELP = '"1000" is in the smallest currency unit (cents, yen...), "10.50" in major units. Sent as the ECS amount format says.';
const ATTRIBUTES_HELP = 'JSON list of { "Name": "...", "Value": "..." }, or an object { "Name": "Value" }.';
const LIMITS_HELP = 'JSON list of { "Limits": 1, "LimitKind": "PR" } (LimitKind: 1-4 letters, e.g. PR, TR, DR, SR, LR, ET).';
const RATINGS_HELP = 'JSON list of { "Name": "ESRB", "Rating": "E", "Age": 6, "Descriptors": "" }.';

// ---- Small helpers --------------------------------------------------------------------------------

function stat(label, value) {
	return h('div', { class: 'stat' }, h('div', { class: 'value' }, value === null || value === undefined ? '—' : String(value)), h('div', { class: 'label' }, label));
}

function select(options, value, onChange) {
	const element = h('select', { onChange: () => onChange(element.value) },
		options.map(option => h('option', { value: option.value, selected: option.value === value }, option.label)));

	return element;
}

function platformCell(platform) {
	return platform === '*' ? badge('any', 'muted') : platformBadge(platform);
}

function yesNo(value, yes = 'yes', no = 'no') {
	return value ? badge(yes, 'ok') : badge(no, 'muted');
}

/** "1, 2, 3" -> [1, 2, 3]; empty -> []. Non-numbers are sent as-is so the server reports them. */
function numberList(text) {
	if (Array.isArray(text)) {
		return text;
	}

	return String(text || '').split(/[\s,]+/).filter(Boolean).map(part => (/^\d+$/.test(part) ? Number(part) : part));
}

function joinList(list) {
	return Array.isArray(list) ? list.join(', ') : '';
}

function priceText(amount, currency) {
	return `${amount}${currency ? ` ${currency}` : ' (console currency)'}`;
}

function limitsText(limits) {
	return Array.isArray(limits) && limits.length ? limits.map(limit => `${limit.Limits} ${limit.LimitKind}`).join(', ') : '—';
}

/** Form field spec for a setting from /api/cas/settings. */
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

/** Indent compact SOAP XML for reading (text only; never parsed as HTML). */
function prettyXml(xml) {
	const parts = String(xml || '').match(/<[^>]+>|[^<]+/g) || [];
	const lines = [];
	let depth = 0;

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const indent = '  '.repeat(depth);

		if (part.startsWith('</')) {
			depth = Math.max(0, depth - 1);
			lines.push('  '.repeat(depth) + part);
			continue;
		}

		if (part.startsWith('<?') || part.startsWith('<!') || part.endsWith('/>')) {
			lines.push(indent + part);
			continue;
		}

		if (part.startsWith('<')) {
			const next = parts[i + 1];
			const after = parts[i + 2];

			if (next !== undefined && !next.startsWith('<') && after !== undefined && after.startsWith('</')) {
				lines.push(indent + part + next + after);
				i += 2;
				continue;
			}

			if (next !== undefined && next.startsWith('</')) {
				lines.push(indent + part + next);
				i += 1;
				continue;
			}

			lines.push(indent + part);
			depth++;
			continue;
		}

		if (part.trim()) {
			lines.push(indent + part.trim());
		}
	}

	return lines.join('\n');
}

// ---- Generic table section with add / edit / delete --------------------------------------------------

/**
 * spec: {
 *   path: API path under cas/, title, intro, singular,
 *   columns: table columns, fields: form fields (edit), createFields (optional, for new rows),
 *   defaults: values for new rows, toForm(row) -> form values, fromForm(values, row) -> request body,
 *   filters: [{ key, options, value }], searchable, empty, extraActions: [Node], describe(row) -> text
 * }
 * Returns { element, reload }.
 */
function crudSection(spec) {
	const state = { offset: 0, limit: 50, search: '', filters: Object.fromEntries((spec.filters || []).map(filter => [filter.key, filter.value || ''])) };
	const host = h('div');
	const toForm = spec.toForm || (row => row);
	const fromForm = spec.fromForm || (values => values);

	const load = async () => {
		const data = await api.get(`cas/${spec.path}`, { ...state.filters, search: state.search, limit: state.limit, offset: state.offset });

		mount(host,
			table([
				...spec.columns,
				{ key: 'actions', label: '', render: row => h('div', { class: 'cas-actions' },
					button('Edit', () => edit(row), 'small'),
					button('Delete', () => remove(row), 'small danger')) }
			], data.items, { empty: spec.empty || 'Nothing here yet.', onRowClick: row => edit(row) }),
			pager({ total: data.total, limit: state.limit, offset: state.offset, onChange: offset => {
				state.offset = offset;
				load();
			} }));
	};

	const reload = () => {
		state.offset = 0;
		return load();
	};

	const edit = async row => {
		const fields = !row && spec.createFields ? spec.createFields : spec.fields;
		const result = await formDialog({
			title: row ? `Edit ${spec.singular}` : `New ${spec.singular}`,
			intro: spec.intro,
			wide: true,
			fields: row && spec.lockOnEdit
				? fields.map(field => (spec.lockOnEdit.includes(field.name) ? { ...field, readonly: true } : field))
				: fields,
			values: row ? toForm(row) : { ...(spec.defaults || {}) },
			submitLabel: row ? 'Save' : 'Create',
			onSubmit: values => (row ? api.patch(`cas/${spec.path}/${row.id}`, fromForm(values, row)) : api.post(`cas/${spec.path}`, fromForm(values, null)))
		});

		if (result) {
			toast(row ? `${spec.singular} saved` : `${spec.singular} created`);
			await load();
		}
	};

	const remove = async row => {
		const what = spec.describe ? spec.describe(row) : `this ${spec.singular.toLowerCase()}`;

		if (await confirmDialog(`Delete ${what}?`, { danger: true, confirmLabel: 'Delete' })) {
			if (await act(api.del(`cas/${spec.path}/${row.id}`), `${spec.singular} deleted`)) {
				await load();
			}
		}
	};

	const toolbar = h('div', { class: 'toolbar' },
		button(`Add ${spec.singular.toLowerCase()}`, () => edit(null), 'primary'),
		(spec.filters || []).map(filter => select(filter.options, state.filters[filter.key], value => {
			state.filters[filter.key] = value;
			reload();
		})),
		spec.searchable === false ? null : searchBox('Search…', '', text => {
			state.search = text;
			reload();
		}),
		spec.extraActions ? spec.extraActions({ reload }) : null);

	const element = section(spec.title, spec.description ? h('p', { class: 'muted' }, spec.description) : null, toolbar, host);
	load().catch(error => mount(host, h('div', { class: 'error-box' }, error.message)));

	return { element, reload };
}

// ---- Overview --------------------------------------------------------------------------------------------

const METHOD_NOTES = {
	GetContentSizes: 'cleaninty (3DS client)',
	GetCountryAttributes: 'cleaninty (sent to CAS)',
	GetCountryMigrateAttributes: 'cleaninty',
	GetMessages: 'inferred',
	ListCashReplenishAmounts: 'cleaninty',
	ListContentSetGroups: 'cleaninty',
	ListContentSets: 'inferred (non-Ex of ListContentSetsEx)',
	ListContentSetsEx: 'cleaninty',
	ListECardItemPricings: 'inferred',
	ListECardItems: 'cleaninty',
	ListItems: 'cleaninty + shopdeck',
	ListPointsPricings: 'inferred',
	ListTitles: 'inferred (non-Ex of ListTitlesEx)',
	ListTitlesEx: 'cleaninty + shopdeck'
};

async function renderOverview(panel) {
	const [overview, settings] = await Promise.all([api.get('cas/overview'), api.get('cas/settings')]);
	const counts = overview.counts;
	const values = Object.fromEntries(settings.items.map(setting => [setting.key, setting.value]));
	const form = formFields(settings.items.map(settingField), values);

	const save = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			await api.put('cas/settings', form.getValues());
			toast('Settings saved');
			await renderOverview(panel);
		} catch (error) {
			form.setError(error.message);
		}
	};

	mount(panel,
		h('div', { class: 'stats' },
			stat('Wii U items', counts.items.wup ? `${counts.items.wup.visible} / ${counts.items.wup.total}` : 0),
			stat('3DS items', counts.items.ctr ? `${counts.items.ctr.visible} / ${counts.items.ctr.total}` : 0),
			stat('Content sets', counts.contentSets),
			stat('Groups', counts.groups),
			stat('Messages', counts.messages),
			stat('eCard items / pricings', `${counts.ecardItems} / ${counts.ecardPricings}`)),

		section('Service',
			h('p', 'CAS lists what consoles can buy: items and their prices (ListItems, ListTitlesEx), content sets, eCard items, funds and points pricings, messages, and the content sizes of titles on disk (GetContentSizes). Purchases themselves go through ECS, which charges the item prices set here.'),
			h('div', { class: 'toolbar' }, 'Status: ', overview.standby ? badge('maintenance', 'warn') : badge('online', 'ok'),
				h('span', { class: 'muted' }, ' (cas.standbyMode below)')),
			table([
				{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
				{ key: 'casUrl', label: 'CasURL sent in GetAccountStatus', render: row => mono(row.casUrl) }
			], overview.platforms),
			h('p', { class: 'muted' }, 'Hostnames come from the ', link('#/domains', 'Domains'), ' page.')),

		section('Settings',
			h('form', { class: 'form', onSubmit: save },
				form.element,
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Save settings')))),

		section('Methods',
			h('p', { class: 'muted' }, 'Where each response format comes from. "Inferred" formats follow their documented siblings; change any response with a SOAP override.'),
			table([
				{ key: 'name', label: 'Method', render: row => mono(row.name) },
				{ key: 'source', label: 'Format source', render: row => (row.source.startsWith('inferred') ? badge(row.source, 'warn') : badge(row.source, 'info')) }
			], overview.methods.map(name => ({ name, source: METHOD_NOTES[name] || 'inferred' })))),

		section('Error codes',
			h('p', { class: 'muted' }, 'Codes and messages of Nintendo\'s CAS (kinnay wiki); 902 / 903 are the IAS account errors.'),
			table([
				{ key: 'code', label: 'Code', render: row => mono(row.code) },
				{ key: 'key', label: 'Meaning', render: row => row.key.replace(/_/g, ' ').toLowerCase() },
				{ key: 'message', label: 'ErrorMessage' }
			], overview.errors)));
}

// ---- Items ---------------------------------------------------------------------------------------------------

const ITEM_FIELDS = [
	{ name: 'platform', label: 'Platform', type: 'select', options: PLATFORM_OPTIONS, required: true },
	{ name: 'item_id', label: 'ItemId', type: 'number', min: 0, step: 1, placeholder: 'next free ID', help: 'Number consoles buy the item by (unique per platform).' },
	{ name: 'title_id', label: 'Title ID', mono: true, required: true, placeholder: '0005000C10101A00' },
	{ name: 'name', label: 'Name (admin label)' },
	{ name: 'item_code', label: 'Item code (sys.ItemCode)', mono: true, help: 'Games select in-game DLC by this code. At most 20 characters.' },
	{ name: 'license_kind', label: 'LicenseKind', type: 'select', options: LICENSE_KINDS },
	{ name: 'price_amount', label: 'Price', placeholder: '0', help: AMOUNT_HELP },
	{ name: 'currency', label: 'Currency', placeholder: 'empty = the console\'s currency', help: 'e.g. USD, EUR, JPY, CREDIT.' },
	{ name: 'limits', label: 'Limits', type: 'json', rows: 3, placeholder: '[]', help: LIMITS_HELP },
	{ name: 'attributes', label: 'Extra attributes', type: 'json', rows: 3, placeholder: '[]', help: `${ATTRIBUTES_HELP} Sent after TitleVersion, InitialPurchaseOnly and sys.ItemCode (same names replace them).` },
	{ name: 'ratings', label: 'Ratings', type: 'json', rows: 3, placeholder: '[]', help: RATINGS_HELP },
	{ name: 'title_included', label: 'Contents: title included', type: 'checkbox' },
	{ name: 'content_indexes', label: 'Contents: content indexes', mono: true, placeholder: '1, 2, 3', help: 'Optional ContentIndex list (DLC contents).' },
	{ name: 'title_version', label: 'TitleVersion', type: 'number', min: 0, max: 65535, step: 1, placeholder: 'from the title database / TMD' },
	{ name: 'initial_purchase_only', label: 'InitialPurchaseOnly', type: 'checkbox' },
	{ name: 'visible', label: 'Listed to consoles', type: 'checkbox' },
	{ name: 'countries', label: 'Countries', mono: true, placeholder: 'empty = every country', help: 'Comma-separated country codes (US, CA...).' },
	{ name: 'sort', label: 'Sort order', type: 'number', step: 1 },
	{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
];

function renderItems(panel) {
	const fromTitles = async ({ reload }) => {
		const result = await formDialog({
			title: 'Create items from the title database',
			intro: 'Adds one item per enabled title that has none yet. Prices start at 0 (free); edit them afterwards. Demos get LicenseKind DEMO.',
			fields: [
				{ name: 'platform', label: 'Platform', type: 'select', options: PLATFORM_OPTIONS, value: 'wup' },
				{ name: 'title', label: 'Games (title)', type: 'checkbox', value: true },
				{ name: 'demo', label: 'Demos', type: 'checkbox', value: true },
				{ name: 'aoc', label: 'DLC (aoc)', type: 'checkbox', value: true },
				{ name: 'patch', label: 'Updates (patch)', type: 'checkbox', value: false },
				{ name: 'system', label: 'System titles', type: 'checkbox', value: false },
				{ name: 'price_amount', label: 'Price', value: '0', help: AMOUNT_HELP },
				{ name: 'currency', label: 'Currency', placeholder: 'empty = the console\'s currency' }
			],
			submitLabel: 'Create items',
			onSubmit: values => api.post('cas/items/from-titles', {
				platform: values.platform,
				categories: ['title', 'demo', 'aoc', 'patch', 'system'].filter(category => values[category]),
				price_amount: values.price_amount,
				currency: values.currency || null
			})
		});

		if (result) {
			toast(`${result.total} item(s) created${result.skipped ? `, ${result.skipped} title(s) already had one` : ''}`, result.total ? 'ok' : 'info');
			await reload();
		}
	};

	const items = crudSection({
		path: 'items',
		title: 'Items',
		singular: 'Item',
		description: 'What consoles can buy. ListItems and ListTitlesEx list visible items; ECS charges their price on AccountPurchaseTitle / DownloadExpressETicket (only when a ticket for the console is in the ticket library).',
		fields: ITEM_FIELDS,
		lockOnEdit: ['platform'],
		defaults: { platform: 'wup', license_kind: 'PERMANENT', price_amount: '0', title_included: true, visible: true, sort: 0 },
		toForm: row => ({ ...row, content_indexes: joinList(row.content_indexes), countries: joinList(row.countries) }),
		fromForm: values => ({ ...values, content_indexes: values.content_indexes || null, countries: values.countries || null }),
		filters: [{ key: 'platform', options: FILTER_PLATFORM_OPTIONS }, { key: 'visible', options: [{ value: '', label: 'Listed and hidden' }, { value: 'true', label: 'Listed' }, { value: 'false', label: 'Hidden' }] }],
		describe: row => `item ${row.item_id}${row.name ? ` (${row.name})` : ''}`,
		empty: 'No items yet. Add one, or create them from the title database.',
		extraActions: context => button('Create items from title database', () => fromTitles(context)),
		columns: [
			{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
			{ key: 'item_id', label: 'ItemId', render: row => mono(row.item_id) },
			{ key: 'title_id', label: 'Title ID', render: row => mono(row.title_id) },
			{ key: 'name', label: 'Name' },
			{ key: 'item_code', label: 'Item code', render: row => (row.item_code ? mono(row.item_code) : '—') },
			{ key: 'license_kind', label: 'License', render: row => badge(row.license_kind, 'info') },
			{ key: 'price', label: 'Price', render: row => priceText(row.price_amount, row.currency) },
			{ key: 'limits', label: 'Limits', render: row => limitsText(row.limits) },
			{ key: 'countries', label: 'Countries', render: row => (row.countries ? row.countries.join(' ') : 'all') },
			{ key: 'visible', label: 'Listed', render: row => yesNo(row.visible) }
		]
	});

	mount(panel, items.element);
}

// ---- Titles (ListTitles view + per-title attributes) ----------------------------------------------------------------

function renderTitles(panel) {
	const state = { platform: 'wup', search: '', offset: 0, limit: 50 };
	const host = h('div');

	const load = async () => {
		const data = await api.get('cas/titles', { platform: state.platform, search: state.search, limit: state.limit, offset: state.offset });

		mount(host,
			table([
				{ key: 'title_id', label: 'Title ID', render: row => mono(row.title_id) },
				{ key: 'name', label: 'Name' },
				{ key: 'version', label: 'Version', render: row => (row.version === null ? '—' : String(row.version)) },
				{ key: 'size', label: 'MaxUserFileSize', render: row => (row.size ? fmt.bytes(row.size) : '0') },
				{ key: 'items', label: 'Items', render: row => String(row.items) },
				{ key: 'attributes', label: 'Extra attributes', render: row => (row.attributes.length ? row.attributes.map(entry => `${entry.Name}=${entry.Value}`).join(', ') : '—') },
				{ key: 'actions', label: '', render: row => h('div', { class: 'cas-actions' },
					button('Attributes', () => editAttributes(row), 'small'),
					row.title_attributes_id ? button('Clear', () => clearAttributes(row), 'small danger') : null) }
			], data.items, { empty: 'No titles. ListTitles lists the enabled titles of the title database and titles that have items.', onRowClick: row => editAttributes(row) }),
			pager({ total: data.total, limit: state.limit, offset: state.offset, onChange: offset => {
				state.offset = offset;
				load();
			} }));
	};

	const reload = () => {
		state.offset = 0;
		return load();
	};

	const editAttributes = async row => {
		const result = await formDialog({
			title: `CAS attributes of ${row.title_id}`,
			intro: 'ListTitles / ListTitlesEx send MaxUserFileSize (title size) and Version, then these. An attribute with the same name replaces the built-in one.',
			wide: true,
			fields: [
				{ name: 'attributes', label: 'Extra attributes', type: 'json', rows: 5, placeholder: '[]', help: ATTRIBUTES_HELP },
				{ name: 'ratings', label: 'Ratings', type: 'json', rows: 4, placeholder: '[]', help: RATINGS_HELP }
			],
			values: { attributes: row.attributes, ratings: row.ratings },
			onSubmit: values => (row.title_attributes_id
				? api.patch(`cas/title-attributes/${row.title_attributes_id}`, values)
				: api.post('cas/title-attributes', { platform: row.platform, title_id: row.title_id, ...values }))
		});

		if (result) {
			toast('Attributes saved');
			await load();
		}
	};

	const clearAttributes = async row => {
		if (await confirmDialog(`Remove the extra CAS attributes of ${row.title_id}?`, { danger: true, confirmLabel: 'Remove' })) {
			if (await act(api.del(`cas/title-attributes/${row.title_attributes_id}`), 'Attributes removed')) {
				await load();
			}
		}
	};

	mount(panel, section('Titles listed by ListTitles / ListTitlesEx',
		h('p', { class: 'muted' }, 'Enabled titles of the ', link('#/titles', 'title database'), ' plus titles that have visible items. Version and size come from the title database, else from the TMD on disk.'),
		h('div', { class: 'toolbar' },
			select(PLATFORM_OPTIONS, state.platform, value => {
				state.platform = value;
				reload();
			}),
			searchBox('Search title ID or name…', '', text => {
				state.search = text;
				reload();
			})),
		host));

	load().catch(error => mount(host, h('div', { class: 'error-box' }, error.message)));
}

// ---- Content sets and groups -----------------------------------------------------------------------------------------

function renderContentSets(panel) {
	const sets = crudSection({
		path: 'content-sets',
		title: 'Content sets',
		singular: 'Content set',
		description: 'ListContentSets(Ex): part of a title (the whole title and/or content indexes) with attributes, ratings and the items that sell it.',
		fields: [
			{ name: 'platform', label: 'Platform', type: 'select', options: PLATFORM_OPTIONS, required: true },
			{ name: 'title_id', label: 'Title ID', mono: true, required: true },
			{ name: 'name', label: 'Name (admin label)', required: true },
			{ name: 'title_included', label: 'Contents: title included', type: 'checkbox' },
			{ name: 'content_indexes', label: 'Contents: content indexes', mono: true, placeholder: '1, 2, 3' },
			{ name: 'item_ids', label: 'Items (ItemIds)', mono: true, placeholder: '12, 13', help: 'Items of the same platform listed as Prices.' },
			{ name: 'attributes', label: 'Attributes', type: 'json', rows: 3, placeholder: '[]', help: ATTRIBUTES_HELP },
			{ name: 'ratings', label: 'Ratings', type: 'json', rows: 3, placeholder: '[]', help: RATINGS_HELP },
			{ name: 'visible', label: 'Listed to consoles', type: 'checkbox' },
			{ name: 'sort', label: 'Sort order', type: 'number', step: 1 },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
		],
		lockOnEdit: ['platform'],
		defaults: { platform: 'wup', visible: true, sort: 0 },
		toForm: row => ({ ...row, content_indexes: joinList(row.content_indexes), item_ids: joinList(row.item_ids) }),
		fromForm: values => ({ ...values, content_indexes: values.content_indexes || null, item_ids: numberList(values.item_ids) }),
		filters: [{ key: 'platform', options: FILTER_PLATFORM_OPTIONS }],
		describe: row => `content set "${row.name}"`,
		columns: [
			{ key: 'id', label: 'ID', render: row => mono(row.id) },
			{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
			{ key: 'title_id', label: 'Title ID', render: row => mono(row.title_id) },
			{ key: 'name', label: 'Name' },
			{ key: 'contents', label: 'Contents', render: row => [row.title_included ? 'title' : null, row.content_indexes.length ? `indexes ${row.content_indexes.join(', ')}` : null].filter(Boolean).join(' + ') || '—' },
			{ key: 'item_ids', label: 'Items', render: row => joinList(row.item_ids) || '—' },
			{ key: 'visible', label: 'Listed', render: row => yesNo(row.visible) }
		]
	});

	const groups = crudSection({
		path: 'content-set-groups',
		title: 'Content set groups',
		singular: 'Group',
		description: 'ListContentSetGroups returns AttributeGroups { Name, Size }. Size is the number of visible member content sets unless set here.',
		fields: [
			{ name: 'platform', label: 'Platform', type: 'select', options: PLATFORM_OPTIONS, required: true },
			{ name: 'title_id', label: 'Title ID', mono: true, placeholder: 'optional' },
			{ name: 'name', label: 'Name', required: true },
			{ name: 'content_set_ids', label: 'Content sets (IDs)', mono: true, placeholder: '1, 2', help: 'IDs from the table above (same platform).' },
			{ name: 'size', label: 'Size', type: 'number', min: 0, step: 1, placeholder: 'number of content sets' },
			{ name: 'sort', label: 'Sort order', type: 'number', step: 1 },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
		],
		lockOnEdit: ['platform'],
		defaults: { platform: 'wup', sort: 0 },
		toForm: row => ({ ...row, content_set_ids: joinList(row.content_set_ids) }),
		fromForm: values => ({ ...values, content_set_ids: numberList(values.content_set_ids) }),
		filters: [{ key: 'platform', options: FILTER_PLATFORM_OPTIONS }],
		describe: row => `group "${row.name}"`,
		columns: [
			{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
			{ key: 'name', label: 'Name' },
			{ key: 'title_id', label: 'Title ID', render: row => (row.title_id ? mono(row.title_id) : '—') },
			{ key: 'content_set_ids', label: 'Content sets', render: row => joinList(row.content_set_ids) || '—' },
			{ key: 'effective_size', label: 'Size', render: row => `${row.effective_size}${row.size === null ? '' : ' (fixed)'}` }
		]
	});

	mount(panel, sets.element, groups.element);
}

// ---- DLC packs -----------------------------------------------------------------------------------------

function renderDlc(panel) {
	const host = h('div');
	let titleId = '';

	const load = async () => {
		if (!/^[0-9a-fA-F]{16}$/.test(titleId)) {
			mount(host, h('p', { class: 'muted' }, 'Enter the 16-digit title ID of a Wii U DLC title (0005000C…).'));
			return;
		}

		try {
			show(await api.get(`cas/dlc/${titleId}`));
		} catch (error) {
			mount(host, h('div', { class: 'error-box' }, error.message));
		}
	};

	const addPack = async () => {
		const result = await formDialog({
			title: `Add a pack of ${titleId}`,
			fields: [
				{ name: 'name', label: 'Name', required: true },
				{ name: 'content_indexes', label: 'Content indexes', mono: true, required: true, placeholder: '18, 19, 20, 21' },
				{ name: 'price_amount', label: 'Price', placeholder: '0', help: AMOUNT_HELP },
				{ name: 'item_code', label: 'Item code (sys.ItemCode)' }
			],
			onSubmit: values => api.post(`cas/dlc/${titleId}/packs`, { packs: [values] })
		});

		if (result) {
			toast('Pack created');
			await load();
		}
	};

	const addPacks = async indexes => {
		const target = titleId;
		const result = await formDialog({
			title: `Add packs to ${target}`,
			wide: true,
			intro: `Optional indexes: ${indexes.join(', ')}. Use verified product mappings. All packs are saved together or none are saved.`,
			fields: [{
				name: 'packs', type: 'textarea', label: 'Pack definitions (JSON array)', rows: 10, required: true, mono: true,
				placeholder: JSON.stringify([{ name: 'Example', content_indexes: indexes.slice(0, 1), price_amount: '0' }], null, 2)
			}],
			submitLabel: 'Create packs',
			onSubmit: values => {
				const packs = JSON.parse(values.packs);

				if (!Array.isArray(packs) || !packs.length) {
					throw new Error('Enter a nonempty array of pack definitions.');
				}
				return api.post(`cas/dlc/${target}/packs`, { packs });
			}
		});

		if (result) {
			toast(`${result.total} packs created`);
			await load();
		}
	};

	const show = data => {
		const missing = data.contents.filter(c => c.optional && !c.items.length).map(c => c.index);
		const optional = new Set(data.contents.filter(c => c.optional).map(c => c.index));
		const invalid = data.packs.filter(pack => pack.content_indexes.some(index => !optional.has(index)));
		const names = new Map(data.packs.map(pack => [pack.item_id, pack.name || `Item ${pack.item_id}`]));
		const packNames = ids => ids.map(id => names.get(id)).join(', ') || '—';

		mount(host,
			data.has_tmd ? null : h('div', { class: 'notice' }, 'The TMD of this title is not in the titles folder, so its contents are unknown.'),
			missing.length ? h('div', { class: 'notice warn' }, 'Unassigned optional indexes: ' + joinList(missing) + '. Ticket matching ignores these. Check the pack map before selling.') : null,
			data.has_tmd && invalid.length ? h('div', { class: 'notice warn' }, 'These packs reference missing or required contents: ' + packNames(invalid.map(pack => pack.item_id))) : null,
			section('Packs',
				h('div', { class: 'toolbar' }, button('Add pack', addPack, 'primary'), optional.size ? button('Add multiple packs', () => addPacks([...optional])) : null),
				table([
					{ key: 'item_id', label: 'ItemId', render: row => mono(row.item_id) },
					{ key: 'name', label: 'Name' },
					{ key: 'content_indexes', label: 'Content indexes', render: row => joinList(row.content_indexes) },
					{ key: 'size', label: 'Download', render: row => (row.size === null ? '—' : fmt.bytes(row.size)) },
					{ key: 'price', label: 'Price', render: row => priceText(row.price_amount, row.currency) }
				], data.packs, { empty: 'No packs yet: the title is sold as a whole.' })),
			data.packs.length ? section('Tickets needed',
				h('p', { class: 'muted' }, 'A console that owns several packs needs one ticket that grants exactly those. Purchases without a matching ticket are refused. The server does not create tickets.'),
				table([
					{ key: 'items', label: 'Console owns', render: row => packNames(row.items) },
					{ key: 'content_indexes', label: 'Content indexes', render: row => joinList(row.content_indexes) },
					{ key: 'common_ticket', label: 'Any console', render: row => yesNo(row.common_ticket, `ticket #${row.common_ticket}`, 'no ticket') },
					{ key: 'personal_tickets', label: 'Personal tickets', render: row => String(row.personal_tickets) }
				], data.combinations, { empty: 'Too many packs to list every combination.' })) : null,
			section('Tickets in the library',
				table([
					{ key: 'id', label: '#', render: row => mono(row.id) },
					{ key: 'kind', label: 'Kind', render: row => badge(row.kind, 'muted') },
					{ key: 'nintendo_signature', label: 'Nintendo signature', render: row => signatureBadge(row.nintendo_signature) },
					{ key: 'packs', label: 'Grants', render: row => packNames(row.packs) },
					{ key: 'indexes', label: 'Content indexes', render: row => joinList(row.indexes) || '—' }
				], data.tickets, { empty: 'No ticket of this title in the ticket library.' })),
			section('Contents (from the TMD)',
				table([
					{ key: 'index', label: 'Index', render: row => mono(row.index) },
					{ key: 'folder', label: 'Folder', render: row => mono(row.folder) },
					{ key: 'size', label: 'Size', render: row => fmt.bytes(row.size) },
					{ key: 'optional', label: 'Part of a pack', render: row => (row.optional ? (row.items.length ? packNames(row.items) : badge('not assigned', 'muted')) : 'required') }
				], data.contents, { empty: 'Unknown.' })));
	};

	mount(panel,
		section('DLC packs',
			h('p', { class: 'muted' }, 'All packs of a Wii U game are one title. Split it by content index here to sell the packs separately.'),
			h('div', { class: 'toolbar' }, searchBox('0005000C…', '', text => {
				titleId = text;
				load();
			}))),
		host);
	load();
}

// ---- eCards ----------------------------------------------------------------------------------------------------------------

const ECARD_ITEM_FIELDS = [
	{ name: 'ecard_type', label: 'eCard type code', mono: true, required: true, help: 'The ECardIdentifier consoles send with ECardIdentifierKind ECardTypeCode (at most 63 bytes).' },
	{ name: 'platform', label: 'Item platform', type: 'select', options: PLATFORM_OPTIONS, required: true },
	{ name: 'item_id', label: 'ItemId', type: 'number', min: 0, step: 1, required: true }
];

function itemCell(item) {
	return item ? [platformBadge(item.platform), ' ', mono(item.item_id), item.name ? ` ${item.name}` : '', ' ', h('span', { class: 'muted' }, item.title_id)] : '—';
}

function ecardForm(row) {
	return { ...row, platform: row.item ? row.item.platform : 'wup', item_id: row.item ? row.item.item_id : null };
}

function ecardBody(values) {
	const body = { ...values };
	delete body.item_ref;

	return body;
}

function renderECards(panel) {
	const items = crudSection({
		path: 'ecard-items',
		title: 'eCard items',
		singular: 'eCard item',
		description: 'ListECardItems: the items a type of eCard (prepaid / download card) can buy. Codes of eCards in the ECS eCard library also work, with any other ECardIdentifierKind.',
		fields: [...ECARD_ITEM_FIELDS, { name: 'sort', label: 'Sort order', type: 'number', step: 1 }, { name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }],
		defaults: { platform: 'wup', sort: 0 },
		toForm: ecardForm,
		fromForm: ecardBody,
		describe: row => `the ${row.ecard_type} entry`,
		columns: [
			{ key: 'ecard_type', label: 'eCard type', render: row => mono(row.ecard_type) },
			{ key: 'item', label: 'Item', render: row => itemCell(row.item) },
			{ key: 'sort', label: 'Sort' },
			{ key: 'notes', label: 'Notes' }
		]
	});

	const pricings = crudSection({
		path: 'ecard-item-pricings',
		title: 'eCard item pricings',
		singular: 'eCard pricing',
		description: 'ListECardItemPricings, and the Prices of ListECardItems: what an item costs when paid with an eCard type. Empty LicenseKind / Limits = the item\'s own.',
		fields: [
			...ECARD_ITEM_FIELDS,
			{ name: 'price_amount', label: 'Price', placeholder: '0', help: AMOUNT_HELP },
			{ name: 'currency', label: 'Currency', placeholder: 'empty = the item\'s / console\'s currency' },
			{ name: 'license_kind', label: 'LicenseKind', type: 'select', options: [{ value: '', label: 'The item\'s own' }, ...LICENSE_KINDS.map(kind => ({ value: kind, label: kind }))] },
			{ name: 'limits', label: 'Limits', type: 'json', rows: 3, placeholder: '[]', help: LIMITS_HELP }
		],
		defaults: { platform: 'wup', price_amount: '0', license_kind: '' },
		toForm: ecardForm,
		fromForm: ecardBody,
		describe: row => `the ${row.ecard_type} pricing`,
		columns: [
			{ key: 'ecard_type', label: 'eCard type', render: row => mono(row.ecard_type) },
			{ key: 'item', label: 'Item', render: row => itemCell(row.item) },
			{ key: 'price', label: 'Price', render: row => priceText(row.price_amount, row.currency) },
			{ key: 'license_kind', label: 'License', render: row => row.license_kind || 'item\'s' },
			{ key: 'limits', label: 'Limits', render: row => limitsText(row.limits) }
		]
	});

	mount(panel, items.element, pricings.element);
}

// ---- Funds and points ------------------------------------------------------------------------------------------------------

function renderFunds(panel) {
	const amounts = crudSection({
		path: 'cash-replenish-amounts',
		title: 'Cash replenish amounts',
		singular: 'Amount',
		description: 'ListCashReplenishAmounts: the amounts offered when adding funds, for the console\'s currency (rows for its country first). With no rows at all, the ECS free top-up amounts (ecs.replenishAmounts) are listed. MaxCashBalance is ecs.maxBalance, or cas.maxCashBalance.',
		fields: [
			{ name: 'platform', label: 'Platform', type: 'select', options: ANY_PLATFORM_OPTIONS },
			{ name: 'country', label: 'Country', placeholder: 'empty = every country' },
			{ name: 'currency', label: 'Currency', required: true, placeholder: 'USD' },
			{ name: 'amount', label: 'Amount (smallest unit)', type: 'number', min: 1, step: 1, required: true, help: 'e.g. 2000 = 20.00 USD.' },
			{ name: 'enabled', label: 'Enabled', type: 'checkbox' },
			{ name: 'sort', label: 'Sort order', type: 'number', step: 1 }
		],
		defaults: { platform: '*', currency: 'USD', enabled: true, sort: 0 },
		filters: [{ key: 'platform', options: FILTER_PLATFORM_OPTIONS }],
		describe: row => `${row.amount} ${row.currency}`,
		columns: [
			{ key: 'platform', label: 'Platform', render: row => platformCell(row.platform) },
			{ key: 'country', label: 'Country', render: row => row.country || 'all' },
			{ key: 'amount', label: 'Amount', render: row => `${row.amount} ${row.currency}` },
			{ key: 'enabled', label: 'Enabled', render: row => yesNo(row.enabled) }
		]
	});

	const points = crudSection({
		path: 'points-pricings',
		title: 'Points pricings',
		singular: 'Points pricing',
		description: 'ListPointsPricings: how much a number of points costs (format inferred). Rows for the console\'s country replace the rows for every country.',
		fields: [
			{ name: 'platform', label: 'Platform', type: 'select', options: ANY_PLATFORM_OPTIONS },
			{ name: 'country', label: 'Country', placeholder: 'empty = every country' },
			{ name: 'item_id', label: 'ItemId', type: 'number', min: 0, step: 1, required: true },
			{ name: 'points', label: 'Points', type: 'number', min: 0, step: 1, required: true },
			{ name: 'price_amount', label: 'Price', required: true, help: AMOUNT_HELP },
			{ name: 'currency', label: 'Currency', placeholder: 'empty = the console\'s currency' },
			{ name: 'license_kind', label: 'LicenseKind', type: 'select', options: LICENSE_KINDS },
			{ name: 'enabled', label: 'Enabled', type: 'checkbox' },
			{ name: 'sort', label: 'Sort order', type: 'number', step: 1 }
		],
		defaults: { platform: '*', license_kind: 'SERVICE', enabled: true, sort: 0 },
		filters: [{ key: 'platform', options: FILTER_PLATFORM_OPTIONS }],
		describe: row => `${row.points} points`,
		columns: [
			{ key: 'platform', label: 'Platform', render: row => platformCell(row.platform) },
			{ key: 'country', label: 'Country', render: row => row.country || 'all' },
			{ key: 'item_id', label: 'ItemId', render: row => mono(row.item_id) },
			{ key: 'points', label: 'Points' },
			{ key: 'price', label: 'Price', render: row => priceText(row.price_amount, row.currency) },
			{ key: 'enabled', label: 'Enabled', render: row => yesNo(row.enabled) }
		]
	});

	mount(panel, amounts.element, points.element);
}

// ---- Messages ----------------------------------------------------------------------------------------------------------------

function renderMessages(panel) {
	const messages = crudSection({
		path: 'messages',
		title: 'Messages',
		singular: 'Message',
		description: 'GetMessages (format inferred) returns the enabled messages for the console\'s platform, language and country inside their date window; with none it answers 1719 "No messages found".',
		fields: [
			{ name: 'platform', label: 'Platform', type: 'select', options: ANY_PLATFORM_OPTIONS },
			{ name: 'language', label: 'Language', placeholder: 'empty = every language (en, fr...)' },
			{ name: 'country', label: 'Country', placeholder: 'empty = every country' },
			{ name: 'type', label: 'Type', placeholder: 'INFO' },
			{ name: 'text', label: 'Text', type: 'textarea', rows: 4, required: true },
			{ name: 'starts_at', label: 'From', type: 'datetime' },
			{ name: 'ends_at', label: 'Until', type: 'datetime' },
			{ name: 'enabled', label: 'Enabled', type: 'checkbox' },
			{ name: 'sort', label: 'Sort order', type: 'number', step: 1 }
		],
		defaults: { platform: '*', type: 'INFO', enabled: true, sort: 0 },
		filters: [{ key: 'platform', options: FILTER_PLATFORM_OPTIONS }],
		describe: row => `message ${row.id}`,
		columns: [
			{ key: 'platform', label: 'Platform', render: row => platformCell(row.platform) },
			{ key: 'type', label: 'Type', render: row => badge(row.type, 'info') },
			{ key: 'audience', label: 'Language / country', render: row => `${row.language || 'all'} / ${row.country || 'all'}` },
			{ key: 'text', label: 'Text', render: row => (row.text.length > 80 ? `${row.text.slice(0, 80)}…` : row.text) },
			{ key: 'window', label: 'Shown', render: row => `${row.starts_at ? fmt.date(row.starts_at) : 'always'} → ${row.ends_at ? fmt.date(row.ends_at) : 'no end'}` },
			{ key: 'enabled', label: 'Enabled', render: row => yesNo(row.enabled) }
		]
	});

	mount(panel, messages.element);
}

// ---- Countries (migrate attributes) --------------------------------------------------------------------------------------------

function renderCountries(panel) {
	const migrate = crudSection({
		path: 'country-migrate-attributes',
		title: 'Country migrate attributes',
		singular: 'Country',
		description: 'GetCountryMigrateAttributes returns EnableMigrateTitle / EnableMigrateAccount for the console\'s country, else the "*" row, else the cas.enableMigrate* settings.',
		fields: [
			{ name: 'country', label: 'Country', required: true, placeholder: 'US, or * for every other country' },
			{ name: 'enable_migrate_title', label: 'EnableMigrateTitle', type: 'checkbox' },
			{ name: 'enable_migrate_account', label: 'EnableMigrateAccount', type: 'checkbox' },
			{ name: 'attributes', label: 'Extra attributes', type: 'json', rows: 3, placeholder: '[]', help: `${ATTRIBUTES_HELP} Sent after the two flags (format inferred; leave empty for the documented response).` },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
		],
		defaults: { enable_migrate_title: true, enable_migrate_account: true },
		describe: row => `the row for ${row.country}`,
		columns: [
			{ key: 'country', label: 'Country', render: row => mono(row.country) },
			{ key: 'enable_migrate_title', label: 'EnableMigrateTitle', render: row => yesNo(row.enable_migrate_title, 'true', 'false') },
			{ key: 'enable_migrate_account', label: 'EnableMigrateAccount', render: row => yesNo(row.enable_migrate_account, 'true', 'false') },
			{ key: 'attributes', label: 'Extra attributes', render: row => (row.attributes.length ? row.attributes.map(entry => `${entry.Name}=${entry.Value}`).join(', ') : '—') },
			{ key: 'notes', label: 'Notes' }
		]
	});

	mount(panel,
		h('div', { class: 'notice' }, 'Country attributes (GetCountryAttributes) are shared with ECS: they come from the shop.countries setting and ecs.countryAttribits.<platform>.'),
		migrate.element);
}

// ---- Preview -------------------------------------------------------------------------------------------------------------------------

const PREVIEW_EXAMPLES = {
	GetContentSizes: '{ "TitleVersion": 0, "ContentIndex": "0,1" }',
	ListItems: '{ "ListResultOffset": 0, "ListResultLimit": 20, "AttributeFilters": [{ "Name": "sys.ItemCode", "Value": "DLC001" }] }',
	ListTitlesEx: '{ "ListResultOffset": 0, "ListResultLimit": 20, "AttributeFiltersEx": { "FilterType": "GT", "DataType": "INT", "Name": "Version", "Value": "0" } }',
	ListECardItems: '{ "ECardIdentifier": "TYPE01", "ECardIdentifierKind": "ECardTypeCode" }',
	ListECardItemPricings: '{ "ECardIdentifier": "TYPE01", "ECardIdentifierKind": "ECardTypeCode" }',
	ListContentSetGroups: '{ "GroupFilter": { "Name": "", "Len": 0 } }'
};

async function renderPreview(panel) {
	const overview = await api.get('cas/overview');
	const output = h('div');
	const form = formFields([
		{ name: 'action', label: 'Method', type: 'select', options: overview.methods, value: 'ListItems' },
		{ name: 'platform', label: 'Platform', type: 'select', options: PLATFORM_OPTIONS, value: 'wup' },
		{ name: 'titleId', label: 'TitleId', mono: true, placeholder: 'optional' },
		{ name: 'country', label: 'Country', placeholder: 'US' },
		{ name: 'language', label: 'Language', placeholder: 'en' },
		{ name: 'deviceId', label: 'DeviceId', mono: true, placeholder: 'optional (a registered console\'s)' },
		{ name: 'query', label: 'More request fields (JSON)', type: 'textarea', rows: 4, placeholder: PREVIEW_EXAMPLES.ListItems, help: 'Object of element names to values; lists repeat an element, objects nest.' }
	]);
	const actionSelect = form.inputs.get('action').input;
	const queryInput = form.inputs.get('query').input;

	actionSelect.addEventListener('change', () => {
		queryInput.placeholder = PREVIEW_EXAMPLES[actionSelect.value] || '{}';
	});

	const run = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			const values = form.getValues();
			const result = await api.get('cas/preview', values);
			const requestText = prettyXml(result.request);
			const responseText = prettyXml(result.response);

			mount(output,
				h('div', { class: 'toolbar' },
					'ErrorCode: ', result.errorCode ? badge(String(result.errorCode), 'error') : badge('0', 'ok'),
					result.errorMessage ? h('span', { class: 'muted' }, result.errorMessage) : null),
				result.override ? h('div', { class: 'notice' }, `A SOAP override (#${result.override.id}, ${result.override.mode}) is enabled for this method: consoles get its changes, which this preview does not show.`) : null,
				h('div', { class: 'cas-xml' },
					h('div', h('h3', 'Request ', button('Copy', () => showText('Request', result.request), 'small')), h('pre', { class: 'code' }, requestText)),
					h('div', h('h3', 'Response ', button('Copy', () => showText('Response', result.response), 'small')), h('pre', { class: 'code' }, responseText))));
		} catch (error) {
			form.setError(error.message);
		}
	};

	mount(panel,
		section('Preview a response',
			h('p', { class: 'muted' }, 'Runs the CAS handler on a sample request, exactly as a console\'s request would be answered (without touching device records).'),
			h('form', { class: 'form cas-preview', onSubmit: run },
				form.element,
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Show response'))),
			output),
		section('Wire format reference',
			definitionList([
				['Listings', 'ListResultTotalSize, then Items / Titles / Contents entries: TitleId, Contents{TitleIncluded, ContentIndex*}, Attributes*{Name, Value}, Ratings*{Name, Rating, Age, Descriptors}, Prices*{ItemId, Price{Amount, Currency}, Limits*{Limits, LimitKind}, LicenseKind}.'],
				['Filters', 'AttributeFilters{Name, Value} and AttributeFiltersEx{FilterType, DataType, Name, Value*}; OrderByAttribute{OrderByType, DataType, Name}; TitleId* and ItemId*; ListResultOffset / ListResultLimit (negative: 1736).'],
				['Item attributes', 'TitleVersion, InitialPurchaseOnly, sys.ItemCode (games select DLC by it), then the item\'s own.'],
				['Title attributes', 'MaxUserFileSize, Version, then the title\'s own.']
			])));
}

// ---- Page --------------------------------------------------------------------------------------------------------------------------------

export default {
	id: 'cas',
	title: 'CAS (catalog)',
	group: 'eShop services',
	order: 45,
	async render(root, route) {
		loadStyles('static/pages/cas.css');

		const items = [
			{ id: 'overview', label: 'Overview', render: renderOverview },
			{ id: 'items', label: 'Items', render: renderItems },
			{ id: 'titles', label: 'Titles', render: renderTitles },
			{ id: 'content-sets', label: 'Content sets', render: renderContentSets },
			{ id: 'dlc', label: 'DLC packs', render: renderDlc },
			{ id: 'ecards', label: 'eCards', render: renderECards },
			{ id: 'funds', label: 'Funds & points', render: renderFunds },
			{ id: 'messages', label: 'Messages', render: renderMessages },
			{ id: 'countries', label: 'Countries', render: renderCountries },
			{ id: 'preview', label: 'Preview', render: renderPreview }
		];
		const active = items.some(item => item.id === route.path[0]) ? route.path[0] : 'overview';

		mount(root,
			pageHeader('CAS (catalog)'),
			tabs(items, active, id => {
				// Keep the tab in the URL without re-rendering the page
				history.replaceState(null, '', `#/cas/${id}`);
			}));
	}
};
