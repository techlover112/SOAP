// ECS (ECommerceSOAP) admin page: overview and settings, eCards, balances and
// transactions, taxes. Data comes from /api/ecs/... (src/webui/api/ecs.js).

import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, formFields, confirmDialog, act, fmt, mono,
	platformBadge, PLATFORM_OPTIONS, searchBox, tabs, pager, download, definitionList, showText, toast, loadStyles, link,
	parseMoney, moneyDigits
} from '../lib.js';

const ECARD_TYPE_OPTIONS = [
	{ value: 'points', label: 'Points (adds balance)' },
	{ value: 'title', label: 'Title download code' },
	{ value: 'item', label: 'CAS item download code' }
];

const ECARD_PLATFORM_OPTIONS = [{ value: '*', label: 'Any platform' }, ...PLATFORM_OPTIONS];

const STATUS_BADGES = { active: 'ok', used: 'muted', disabled: 'error' };

function stat(label, value) {
	return h('div', { class: 'stat' }, h('div', { class: 'value' }, value === null || value === undefined ? '—' : String(value)), h('div', { class: 'label' }, label));
}

function select(options, value, onChange) {
	const element = h('select', { onChange: () => onChange(element.value) },
		options.map(option => h('option', { value: option.value, selected: option.value === value }, option.label)));

	return element;
}

/** Form field spec for a setting from /api/ecs/settings. */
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

// ---- Overview -----------------------------------------------------------------------

async function renderOverview(panel) {
	const [overview, settings] = await Promise.all([api.get('ecs/overview'), api.get('ecs/settings')]);
	const standby = overview.standby.ecs;
	const values = Object.fromEntries(settings.items.map(setting => [setting.key, setting.value]));
	const form = formFields(settings.items.map(settingField), values);

	const toggleStandby = async () => {
		const confirmed = !standby || await confirmDialog('Consoles will see the eShop as available again.', { title: 'Leave maintenance mode?', confirmLabel: 'Leave maintenance' });

		if (!confirmed) {
			return;
		}

		const done = await act(api.put('ecs/settings', { 'ecs.standbyMode': !standby }), standby ? 'ECS is back online' : 'ECS is in maintenance mode');

		if (done) {
			await renderOverview(panel);
		}
	};

	const saveSettings = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			await api.put('ecs/settings', form.getValues());
			toast('Settings saved');
			await renderOverview(panel);
		} catch (error) {
			form.setError(error.message);
		}
	};

	mount(panel,
		h('div', { class: 'stats' },
			stat('Active eCards', overview.counts.ecards.active),
			stat('Used eCards', overview.counts.ecards.used),
			stat('Registered accounts', overview.counts.registeredDevices),
			stat('Accounts with a balance', overview.counts.devicesWithBalance),
			stat('Balance transactions', overview.counts.transactions)),

		section('Maintenance',
			h('p', 'ECS answers every request with ServiceStandbyMode. When it is true, consoles show the eShop as under maintenance.'),
			h('div', { class: 'toolbar' },
				'ECS: ', standby ? badge('In maintenance', 'warn') : badge('Online', 'ok'), ' ',
				button(standby ? 'Leave maintenance' : 'Enter maintenance', toggleStandby, standby ? 'primary' : 'danger')),
			h('p', { class: 'muted' }, 'Other services: ',
				['ias', 'cas', 'nus'].map(service => [service.toUpperCase(), ' ', overview.standby[service] ? badge('maintenance', 'warn') : badge('online', 'ok'), ' ']),
				'(change them on the ', link('#/settings', 'Settings'), ' page).')),

		section('Service URLs sent to consoles',
			h('p', { class: 'muted' }, 'GetAccountStatus returns these ServiceURLs; consoles use them for every later request. They come from the hostnames on the ', link('#/domains', 'Domains'), ' page.'),
			overview.platforms.map(platform => h('div', { class: 'ecs-platform' },
				h('h3', platformBadge(platform.platform), ' ', platform.name,
					h('span', { class: 'muted' }, ` · CountryAttribits ${platform.countryAttribits} · ${platform.certs} certificate(s) sent with tickets`)),
				table([
					{ key: 'Name', label: 'Name', render: row => mono(row.Name) },
					{ key: 'URI', label: 'URI', render: row => mono(row.URI) }
				], platform.serviceUrls)))),

		section('Settings',
			h('p', { class: 'muted' }, 'EULA, CountryAttribits, balance and purchase behaviour. Amounts are in the smallest currency unit (cents, yen...).'),
			h('form', { class: 'form', onSubmit: saveSettings },
				form.element,
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Save settings')))),

		section('Error codes',
			h('p', { class: 'muted' }, '901/902/903 and 701 are the official servers\' codes; the others are this server\'s own (no capture documents them). Change any response with a SOAP override.'),
			table([
				{ key: 'code', label: 'Code', render: row => mono(row.code) },
				{ key: 'key', label: 'Meaning', render: row => row.key.replace(/_/g, ' ').toLowerCase() },
				{ key: 'message', label: 'ErrorMessage' }
			], overview.errors)));
}

// ---- eCards ---------------------------------------------------------------------------

function ecardValue(row) {
	if (row.type === 'points') {
		return row.amount_text || String(row.amount);
	}

	if (row.type === 'title') {
		return mono(row.title_id);
	}

	return ['Item ', mono(row.item_id)];
}

const ECARD_FIELDS = [
	{ name: 'type', label: 'Type', type: 'select', options: ECARD_TYPE_OPTIONS, value: 'points' },
	{ name: 'platform', label: 'Platform', type: 'select', options: ECARD_PLATFORM_OPTIONS, value: '*' },
	{ name: 'amount', label: 'Amount (points cards)', placeholder: '0.01', help: 'Money added to the balance, in currency units: as little as 0.01 (or 1 for currencies without decimals such as JPY).' },
	{ name: 'currency', label: 'Currency (points cards)', placeholder: 'empty = the account\'s own currency' },
	{ name: 'title_id', label: 'Title ID (title codes)', mono: true, placeholder: '0005000010101A00' },
	{ name: 'item_id', label: 'CAS item ID (item codes)', type: 'number', min: 0, step: 1 },
	{ name: 'max_uses', label: 'Uses', type: 'number', min: 1, step: 1, value: 1 },
	{ name: 'expires_at', label: 'Expires', type: 'datetime' },
	{ name: 'notes', label: 'Notes', type: 'textarea', rows: 2 }
];

/**
 * Drop empty optional values so the API does not see them, and turn the typed
 * amount ("0.01") into the smallest currency unit the API stores.
 */
function ecardPayload(values) {
	const out = {};

	for (const [key, value] of Object.entries(values)) {
		if (value === '' || value === null || value === undefined) {
			continue;
		}

		out[key] = value;
	}

	if (out.amount !== undefined) {
		out.amount = parseMoney(out.amount, out.currency || 'USD');
	}

	return out;
}

async function renderECards(panel) {
	const state = { search: '', status: '', type: '', offset: 0, limit: 50 };
	const listHost = h('div');

	const load = async () => {
		const data = await api.get('ecs/ecards', { search: state.search, status: state.status, type: state.type, limit: state.limit, offset: state.offset });

		mount(listHost,
			table([
				{ key: 'code', label: 'Code', render: row => mono(row.code) },
				{ key: 'type', label: 'Type', render: row => badge(row.type, 'info') },
				{ key: 'value', label: 'Value', render: ecardValue },
				{ key: 'platform', label: 'Platform', render: row => (row.platform === '*' ? 'Any' : platformBadge(row.platform)) },
				{ key: 'uses', label: 'Uses', render: row => `${row.uses} / ${row.max_uses}` },
				{ key: 'state', label: 'Status', render: row => badge(row.state.toLowerCase(), STATUS_BADGES[row.status] || 'warn') },
				{ key: 'expires_at', label: 'Expires', render: row => (row.expires_at ? fmt.date(row.expires_at) : '—') },
				{ key: 'redeemed', label: 'Last redeemed by', render: row => (row.redeemed_device_id ? [mono(row.redeemed_device_id), ' ', h('span', { class: 'muted' }, fmt.ago(row.redeemed_at))] : '—') },
				{ key: 'actions', label: '', render: row => h('div', { class: 'ecs-actions' },
					row.status === 'disabled'
						? button('Enable', () => setStatus(row, 'active'), 'small')
						: (row.status === 'active' ? button('Disable', () => setStatus(row, 'disabled'), 'small') : null),
					button('Delete', () => remove(row), 'small danger')) }
			], data.items, { empty: 'No eCards yet. Generate some to hand out balance or download codes.', onRowClick: row => details(row) }),
			pager({ total: data.total, limit: state.limit, offset: state.offset, onChange: offset => {
				state.offset = offset;
				load();
			} }));
	};

	const reload = () => {
		state.offset = 0;
		return load();
	};

	const setStatus = async (row, status) => {
		if (await act(api.patch(`ecs/ecards/${row.id}`, { status }), status === 'disabled' ? 'eCard disabled' : 'eCard enabled')) {
			await load();
		}
	};

	const remove = async row => {
		if (await confirmDialog(`Delete eCard ${row.code}? Its transactions are kept.`, { danger: true, confirmLabel: 'Delete' })) {
			if (await act(api.del(`ecs/ecards/${row.id}`), 'eCard deleted')) {
				await load();
			}
		}
	};

	const details = async row => {
		const card = await act(api.get(`ecs/ecards/${row.id}`));

		if (!card) {
			return;
		}

		showText(`eCard ${card.code}`, [
			`Code: ${card.code}`,
			`Type: ${card.type}`,
			card.type === 'points' ? `Amount: ${card.amount_text}` : null,
			card.title_id ? `Title ID: ${card.title_id}` : null,
			card.item_id !== null ? `Item ID: ${card.item_id}` : null,
			`Platform: ${card.platform === '*' ? 'any' : fmt.platform(card.platform)}`,
			`Uses: ${card.uses} / ${card.max_uses}`,
			`Status: ${card.state}`,
			card.expires_at ? `Expires: ${fmt.date(card.expires_at)}` : null,
			card.notes ? `Notes: ${card.notes}` : null,
			'',
			card.transactions.length ? 'Transactions:' : 'Not redeemed yet.',
			...card.transactions.map(entry => `  ${fmt.date(entry.created_at)}  ${entry.type}  ${entry.amount}  (balance ${entry.balance_after})`)
		].filter(line => line !== null).join('\n'));
	};

	const create = async () => {
		const result = await formDialog({
			title: 'New eCard',
			intro: 'Leave the code empty to generate one. Title and item codes only work when the ticket library holds a personal ticket for the console that redeems them.',
			fields: [{ name: 'code', label: 'Code', mono: true, placeholder: 'generated when empty' }, ...ECARD_FIELDS],
			submitLabel: 'Create',
			onSubmit: values => api.post('ecs/ecards', ecardPayload(values))
		});

		if (result) {
			showText('eCard created', result.code);
			await reload();
		}
	};

	const generate = async () => {
		const result = await formDialog({
			title: 'Generate eCards',
			wide: true,
			fields: [
				{ name: 'count', label: 'How many', type: 'number', min: 1, max: 1000, value: 10, required: true },
				{ name: 'prefix', label: 'Code prefix', placeholder: 'optional, e.g. GIFT' },
				{ name: 'length', label: 'Code length', type: 'number', min: 8, max: 32, value: 16 },
				{ name: 'alphabet', label: 'Characters', type: 'select', options: [{ value: 'digits', label: 'Digits only' }, { value: 'alphanumeric', label: 'Letters and digits' }], value: 'digits' },
				...ECARD_FIELDS
			],
			submitLabel: 'Generate',
			onSubmit: values => api.post('ecs/ecards/generate', ecardPayload(values))
		});

		if (result) {
			showText(`${result.total} eCard(s) generated`, result.items.map(item => item.code).join('\n'));
			await reload();
		}
	};

	mount(panel,
		h('div', { class: 'toolbar' },
			searchBox('Search codes or notes', state.search, text => {
				state.search = text;
				reload();
			}), ' ',
			select([{ value: '', label: 'Any status' }, { value: 'active', label: 'Active' }, { value: 'used', label: 'Used' }, { value: 'disabled', label: 'Disabled' }], state.status, value => {
				state.status = value;
				reload();
			}), ' ',
			select([{ value: '', label: 'Any type' }, ...ECARD_TYPE_OPTIONS], state.type, value => {
				state.type = value;
				reload();
			}), ' ',
			button('Generate…', generate, 'primary'), ' ',
			button('New eCard…', create), ' ',
			button('Export CSV', () => download('ecs/ecards/export', { status: state.status, type: state.type }))),
		listHost);

	await load();
}

// ---- Balances and transactions ----------------------------------------------------------

async function renderBalances(panel) {
	const state = { search: '', offset: 0, limit: 25, device: null, txOffset: 0, txLimit: 25 };
	const devicesHost = h('div');
	const transactionsHost = h('div');

	const loadTransactions = async () => {
		const data = await api.get('ecs/transactions', { device_ref: state.device ? state.device.id : '', limit: state.txLimit, offset: state.txOffset });

		mount(transactionsHost,
			h('div', { class: 'toolbar' },
				state.device ? ['Showing device ', mono(state.device.device_id), ' ', button('Show all devices', () => {
					state.device = null;
					state.txOffset = 0;
					loadTransactions();
				}, 'small')] : 'Showing every device.'),
			table([
				{ key: 'created_at', label: 'Date', render: row => fmt.date(row.created_at) },
				{ key: 'device_id', label: 'Device', render: row => (row.device_id ? mono(row.device_id) : '—') },
				{ key: 'type', label: 'Type', render: row => badge(row.type, row.amount < 0 ? 'warn' : 'ok') },
				{ key: 'amount', label: 'Amount', render: row => `${row.amount > 0 ? '+' : ''}${row.amount_text} ${row.currency || ''}` },
				{ key: 'balance_after', label: 'Balance after', render: row => row.balance_text },
				{ key: 'reference', label: 'Details', render: row => [
					row.title_id ? ['Title ', mono(row.title_id), ' '] : null,
					row.ecard_code ? ['eCard ', mono(row.ecard_code), ' '] : null,
					row.note ? h('span', { class: 'muted' }, row.note) : null
				] }
			], data.items, { empty: 'No balance transactions yet.' }),
			pager({ total: data.total, limit: state.txLimit, offset: state.txOffset, onChange: offset => {
				state.txOffset = offset;
				loadTransactions();
			} }));
	};

	const adjust = async device => {
		const result = await formDialog({
			title: `Adjust balance of ${device.device_id}`,
			intro: `Current balance: ${fmt.money(device.balance, device.balance_currency)}. Enter the amount to add (as little as ${moneyDigits(device.balance_currency) ? '0.01' : '1'}), or a negative amount to remove funds.`,
			fields: [
				{ name: 'amount', label: `Amount (${device.balance_currency})`, placeholder: moneyDigits(device.balance_currency) ? '0.01' : '1', required: true },
				{ name: 'note', label: 'Note', placeholder: 'Why (shown in the transaction list)' }
			],
			submitLabel: 'Apply',
			onSubmit: values => api.post(`ecs/devices/${device.id}/balance`, {
				delta: parseMoney(values.amount, device.balance_currency, { allowNegative: true }),
				note: values.note || undefined
			})
		});

		if (result) {
			toast(`New balance: ${result.balance_text} ${result.currency}`);
			await Promise.all([loadDevices(), loadTransactions()]);
		}
	};

	const loadDevices = async () => {
		const data = await api.get('ecs/balances', { search: state.search, limit: state.limit, offset: state.offset });

		mount(devicesHost,
			table([
				{ key: 'device_id', label: 'Device', render: row => mono(row.device_id) },
				{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
				{ key: 'account_id', label: 'Account', render: row => (row.account_id ? mono(row.account_id) : '—') },
				{ key: 'status', label: 'Status', render: row => badge(row.status, row.status === 'U' ? 'muted' : 'ok') },
				{ key: 'country', label: 'Country' },
				{ key: 'balance', label: 'Balance', render: row => `${row.balance_text} ${row.balance_currency}` },
				{ key: 'actions', label: '', render: row => h('div', { class: 'ecs-actions' },
					button('Adjust…', () => adjust(row), 'small'),
					button('Transactions', () => {
						state.device = row;
						state.txOffset = 0;
						loadTransactions();
					}, 'small')) }
			], data.items, { empty: 'No consoles have contacted the server yet.' }),
			pager({ total: data.total, limit: state.limit, offset: state.offset, onChange: offset => {
				state.offset = offset;
				loadDevices();
			} }));
	};

	mount(panel,
		section('Account balances',
			h('p', { class: 'muted' }, 'Balances are stored in the smallest currency unit. Consoles see them in GetAccountStatus, AccountCheckBalance and CurrencyAccountsCheckBalance.'),
			h('div', { class: 'toolbar' }, searchBox('Search device ID, account ID or serial', state.search, text => {
				state.search = text;
				state.offset = 0;
				loadDevices();
			})),
			devicesHost),
		section('Transactions', transactionsHost));

	await Promise.all([loadDevices(), loadTransactions()]);
}

// ---- Taxes --------------------------------------------------------------------------------

async function renderTaxes(panel) {
	const { settings } = await api.get('ecs/taxes');
	const form = formFields([
		{ name: 'taxRate', label: 'Default tax rate (%)', type: 'number', min: 0, max: 100, step: 'any', help: '0 = tax free (the default).' },
		{ name: 'taxIncluded', label: 'Prices already include tax', type: 'checkbox', help: 'EU style. When off, tax is added on top and GetTaxes reports TaxExcluded = true.' },
		{ name: 'taxRatesByCountry', label: 'Rates per country', type: 'json', rows: 4, help: 'Overrides the default, e.g. { "DE": 19, "GB": 20 }.' },
		{ name: 'taxType', label: 'TaxType', help: 'Reported in GetTaxes (shopdeck sends VAT).' },
		{ name: 'taxCategory', label: 'TaxCategory', help: 'Reported per item (shopdeck sends DD).' },
		{ name: 'taxLocationId', label: 'TaxLocationId', type: 'number', min: 0, step: 1, help: 'Reported by GetTaxes and GetTaxLocation.' }
	], settings);
	const previewResult = h('div');
	const preview = formFields([
		{ name: 'country', label: 'Country', value: 'US', placeholder: 'US' },
		{ name: 'amount', label: 'Price', value: '10.00', help: 'In currency units, e.g. 0.01 or 10.00.' }
	]);

	const save = async event => {
		event.preventDefault();
		form.setError(null);

		try {
			const values = form.getValues();

			if (values.taxRatesByCountry === null) {
				values.taxRatesByCountry = {};
			}

			await api.put('ecs/taxes', values);
			toast('Tax settings saved');
		} catch (error) {
			form.setError(error.message);
		}
	};

	const runPreview = async event => {
		event.preventDefault();
		preview.setError(null);

		try {
			const values = preview.getValues();
			const country = String(values.country || '').toUpperCase();
			// Countries whose currency has no decimal places (JPY, KRW, TWD)
			const currency = { JP: 'JPY', KR: 'KRW', TW: 'TWD' }[country] || 'USD';
			const result = await api.get('ecs/taxes/preview', { country, amount: parseMoney(values.amount, currency, { allowZero: true }) });

			mount(previewResult, definitionList([
				['Rate', `${result.rate}% (${result.included ? 'included in the price' : 'added on top'})`],
				['Before tax', `${result.text.pre} ${result.currency}`],
				['Tax', `${result.text.tax} ${result.currency}`],
				['After tax', `${result.text.after} ${result.currency}`]
			]));
		} catch (error) {
			preview.setError(error.message);
		}
	};

	mount(panel,
		section('Taxes',
			h('p', { class: 'muted' }, 'Used by GetTaxes, GetPurchaseInfo and GetTaxLocation (response layout as shopdeck\'s GetTaxes). Purchases charge the catalogue price; taxes are informational.'),
			h('form', { class: 'form', onSubmit: save }, form.element, h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Save')))),
		section('Preview',
			h('form', { class: 'form ecs-preview', onSubmit: runPreview }, preview.element, h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn' }, 'Calculate'))),
			previewResult));
}

export default {
	id: 'ecs',
	title: 'ECS (eShop)',
	group: 'eShop services',
	order: 40,
	async render(root, route) {
		loadStyles('static/pages/ecs.css');

		const items = [
			{ id: 'overview', label: 'Overview', render: renderOverview },
			{ id: 'ecards', label: 'eCards', render: renderECards },
			{ id: 'balances', label: 'Balances & transactions', render: renderBalances },
			{ id: 'taxes', label: 'Taxes', render: renderTaxes }
		];
		const active = items.some(item => item.id === route.path[0]) ? route.path[0] : 'overview';

		mount(root,
			pageHeader('ECS (eShop)'),
			tabs(items, active, id => {
				// Keep the tab in the URL without re-rendering the page
				history.replaceState(null, '', `#/ecs/${id}`);
			}));
	}
};
