// Devices & accounts: consoles known to IAS/ECS, their eShop accounts, tokens, IVS backups,
// system transfers, owned purchases and recent SOAP requests.
//
//   #/devices?platform=&status=&q=&offset=   list
//   #/devices/<id>                            detail (<id> = row id or full DeviceId)

import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, confirmDialog, toast, act, fmt, mono,
	platformBadge, PLATFORM_OPTIONS, searchBox, pager, download, navigate, definitionList, loading, errorBox,
	emptyState, modal, copyText, link, parseMoney, moneyInput, moneyDigits
} from '../lib.js';

const PAGE_SIZE = 50;
const REGIONS = ['JPN', 'USA', 'EUR', 'KOR', 'TWN', 'CHN'];

const STATUS_INFO = {
	U: { label: 'Unregistered', kind: 'muted' },
	R: { label: 'Registered', kind: 'ok' },
	T: { label: 'Transferred', kind: 'info' },
	P: { label: 'Transfer pending', kind: 'warn' }
};

const STATUS_OPTIONS = Object.entries(STATUS_INFO).map(([value, info]) => ({ value, label: `${value}: ${info.label}` }));

function statusBadge(status) {
	const info = STATUS_INFO[status] || { label: status, kind: 'muted' };

	return badge(`${status} · ${info.label}`, info.kind);
}

function yesNo(value) {
	return value ? badge('yes', 'ok') : badge('no', 'muted');
}

function deviceLink(entry) {
	if (!entry) {
		return null;
	}

	return h('span', link(`#/devices/${entry.id}`, entry.device_id), ' ', statusBadge(entry.status),
		entry.account_id ? h('span', { class: 'muted' }, ` account ${entry.account_id}`) : null);
}

/** Show a newly issued device token (it cannot be read again later). */
function showToken(token, tokenMd5) {
	modal({
		title: 'New device token',
		content: [
			h('p', { class: 'muted' }, 'This token is shown only once. Consoles send it as "ST-<token>" or "WT-<md5 of token>".'),
			definitionList([
				['Token (ST)', mono(token)],
				['WT form', mono(tokenMd5 ? `WT-${tokenMd5}` : null)]
			])
		],
		actions: [
			{ label: 'Copy token', onClick: () => copyText(token) },
			{ label: 'Close', kind: 'primary', onClick: close => close() }
		]
	});
}

// ---- List ---------------------------------------------------------------------------

async function renderList(root, route) {
	const state = {
		platform: route.query.get('platform') || '',
		status: route.query.get('status') || '',
		q: route.query.get('q') || '',
		offset: Math.max(0, Number(route.query.get('offset')) || 0)
	};
	const listHost = h('div', loading());

	// Keep the filters in the URL without re-rendering the page (so the search box keeps focus)
	const remember = () => {
		const params = new URLSearchParams();

		for (const [key, value] of Object.entries(state)) {
			if (value) {
				params.set(key, value);
			}
		}

		const query = params.toString();
		history.replaceState(null, '', `#/devices${query ? `?${query}` : ''}`);
	};

	const refresh = async () => {
		remember();

		try {
			const data = await api.get('devices', { platform: state.platform, status: state.status, q: state.q, limit: PAGE_SIZE, offset: state.offset });

			mount(listHost,
				table([
					{ key: 'platform', label: 'Platform', render: row => platformBadge(row.platform) },
					{ key: 'status', label: 'Status', render: row => statusBadge(row.status) },
					{ key: 'device_id', label: 'DeviceId', render: row => mono(row.device_id) },
					{ key: 'account_id', label: 'Account', render: row => (row.account_id ? mono(row.account_id) : null) },
					{ key: 'console_id', label: 'Console ID', render: row => mono(row.console_id) },
					{ key: 'country', label: 'Country', render: row => [row.country, row.region ? h('span', { class: 'muted' }, ` ${row.region}`) : null] },
					{ key: 'purchases_count', label: 'Purchases', class: 'num', render: row => fmt.number(row.purchases_count) },
					{ key: 'token_set', label: 'Token', render: row => yesNo(row.token_set) },
					{ key: 'last_seen_at', label: 'Last seen', render: row => h('span', { title: fmt.date(row.last_seen_at) }, fmt.ago(row.last_seen_at)) }
				], data.items, {
					empty: state.q || state.platform || state.status ? 'No device matches these filters.' : 'No console has contacted the server yet. Devices appear here after their first IAS/ECS request, or add one by hand.',
					onRowClick: row => navigate(`#/devices/${row.id}`)
				}),
				pager({
					total: data.total,
					limit: PAGE_SIZE,
					offset: state.offset,
					onChange: offset => {
						state.offset = offset;
						refresh();
					}
				}));
		} catch (error) {
			mount(listHost, errorBox(error));
		}
	};

	const select = (key, allLabel, options) => h('select', {
		onChange: event => {
			state[key] = event.target.value;
			state.offset = 0;
			refresh();
		}
	}, h('option', { value: '' }, allLabel), options.map(option => h('option', { value: option.value, selected: option.value === state[key] }, option.label)));

	mount(root,
		pageHeader('Devices & accounts', button('Add device', () => addDevice(), 'primary')),
		h('p', { class: 'muted' }, 'Consoles known to the IAS/ECS services and their eShop accounts. Unregistered consoles (U) get an account through IAS Register / GetRegistrationInfo, or from here.'),
		h('div', { class: 'toolbar' },
			select('platform', 'All platforms', PLATFORM_OPTIONS),
			select('status', 'All statuses', STATUS_OPTIONS),
			searchBox('DeviceId, account, console ID, serial…', state.q, text => {
				state.q = text;
				state.offset = 0;
				refresh();
			})),
		listHost);

	await refresh();
}

async function addDevice() {
	const result = await formDialog({
		title: 'Add device',
		intro: 'Pre-create a console so it can register even when automatic registration (ias.autoRegister) is off. Give the console ID (as found in its personal tickets) or the full SOAP DeviceId.',
		fields: [
			{ name: 'platform', label: 'Platform', type: 'select', options: PLATFORM_OPTIONS, value: 'wup' },
			{ name: 'console_id', label: 'Console ID (hex)', placeholder: '12345678', mono: true, help: 'Low 32 bits of the DeviceId, 8 hex digits.' },
			{ name: 'device_id', label: 'or DeviceId (decimal)', placeholder: '21780870776', mono: true, help: 'device type << 32 | console ID. When given, the platform comes from it.' },
			{ name: 'country', label: 'Country', placeholder: 'US' },
			{ name: 'region', label: 'Region', type: 'select', options: [{ value: '', label: '—' }, ...REGIONS] },
			{ name: 'language', label: 'Language', placeholder: 'en' },
			{ name: 'serial_no', label: 'Serial number' },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 3 }
		],
		submitLabel: 'Add',
		onSubmit: async values => {
			const body = { ...values };

			if (String(body.device_id || '').trim()) {
				delete body.platform;
				delete body.console_id;
			} else {
				delete body.device_id;

				if (!String(body.console_id || '').trim()) {
					throw new Error('Enter a console ID or a DeviceId');
				}
			}

			return api.post('devices', body);
		}
	});

	if (result && result.device) {
		navigate(`#/devices/${result.device.id}`);
	}
}

// ---- Detail -------------------------------------------------------------------------

async function renderDetail(root, id) {
	const crumbs = h('div', { class: 'crumbs' }, link('#/devices', 'Devices'), ' / ', mono(id));
	mount(root, crumbs, loading());

	let data;

	try {
		data = await api.get(`devices/${encodeURIComponent(id)}`);
	} catch (error) {
		mount(root, crumbs, errorBox(error));
		return;
	}

	const { device } = data;
	const base = `devices/${device.id}`;

	mount(crumbs, link('#/devices', 'Devices'), ' / ', mono(device.device_id));
	const reload = () => renderDetail(root, String(device.id));
	const registered = device.status !== 'U';

	const actions = [
		registered
			? button('Unregister', async () => {
				if (await confirmDialog('Unregister this console? Its AccountId and purchases are kept, so registering again restores them. The console must register again before it can use the eShop.', { confirmLabel: 'Unregister', danger: true })) {
					if (await act(api.post(`${base}/unregister`), 'Device unregistered')) {
						reload();
					}
				}
			})
			: button('Register', async () => {
				const result = await act(api.post(`${base}/register`), 'Device registered');

				if (result) {
					showToken(result.token, result.token_md5);
					reload();
				}
			}, 'primary'),
		registered ? button('Reset token', async () => {
			if (await confirmDialog('Issue a new device token? The console\'s current token stops working; it recovers it through IAS GetRegistrationInfo.', { confirmLabel: 'Reset token' })) {
				const result = await act(api.post(`${base}/reset-token`), 'New token issued');

				if (result) {
					showToken(result.token, result.token_md5);
					reload();
				}
			}
		}) : null,
		button('Claim purchases', async () => {
			const result = await act(api.post(`${base}/claim-purchases`));

			if (result) {
				toast(result.claimed ? `${result.claimed} purchase(s) assigned to this device` : 'No unowned purchase matches this console ID', result.claimed ? 'ok' : 'info');
				reload();
			}
		}),
		button('Edit', () => editDevice(device, data, reload)),
		button('Delete', async () => {
			if (await confirmDialog(`Delete device ${device.device_id}? Its purchases stay in the database but become unassigned. If the console contacts the server again it is added back as unregistered.`, { confirmLabel: 'Delete', danger: true })) {
				if (await act(api.del(base), 'Device deleted')) {
					navigate('#/devices');
				}
			}
		}, 'danger')
	];

	const currency = device.currency || '';

	const accountCard = section('Account',
		definitionList([
			['Platform', platformBadge(device.platform)],
			['Status', statusBadge(device.status)],
			['DeviceId', mono(device.device_id)],
			['Console ID', mono(device.console_id)],
			['AccountId', device.account_id ? mono(device.account_id) : null],
			['Device token', h('span', yesNo(device.token_set), device.device_token_expired ? [' ', badge('expired', 'error')] : null)],
			['Balance', [fmt.money(device.balance, currency), h('span', { class: 'muted' }, ` (${fmt.number(device.balance)} in the smallest currency unit)`)]],
			['Country / region', [device.country || '—', ' / ', device.region || '—']],
			['Language', device.language],
			['Serial number', device.serial_no ? mono(device.serial_no) : null],
			['EULA version', device.eula_version === null || device.eula_version === undefined ? null
				: [String(device.eula_version), device.eula_agreed_at ? h('span', { class: 'muted' }, ` agreed ${fmt.date(device.eula_agreed_at)}`) : null]],
			['Device code', device.device_code ? mono(device.device_code) : null],
			['Device certificate', yesNo(device.device_cert_present)],
			['Added by', device.created_by === 'admin' ? 'web UI' : 'console (first contact)'],
			['Created', fmt.date(device.created_at)],
			['Registered', fmt.date(device.registered_at)],
			['Last seen', device.last_seen_at ? `${fmt.date(device.last_seen_at)} (${fmt.ago(device.last_seen_at)})` : null],
			['Purchases', `${fmt.number(data.stats.active_purchases)} active / ${fmt.number(data.stats.purchases)} total`],
			data.stats.transactions === null || data.stats.transactions === undefined ? null : ['Balance transactions', fmt.number(data.stats.transactions)],
			['Notes', device.notes ? h('span', { style: { whiteSpace: 'pre-wrap' } }, device.notes) : null]
		]));

	const transferCard = section('System transfer',
		definitionList([
			['Accounts moved', fmt.number(device.move_account_times)],
			['Last moved', fmt.date(device.last_moved_at)],
			data.transfer.from ? ['Pending transfer from', deviceLink(data.transfer.from)] : null,
			data.transfer.to ? ['Account moved to', deviceLink(data.transfer.to)] : null,
			data.transfer.pending_targets.length ? ['Moving to (pending)', data.transfer.pending_targets.map(entry => h('div', deviceLink(entry)))] : null
		]),
		h('p', { class: 'muted' }, 'A source console calls IAS MoveAccount; the target becomes P and completes the move with AccountTransfer, receiving the purchases, balance, IVS data and account attributes.'));

	const ivsCard = section('IVS data (movable.sed backup)',
		data.ivs.present
			? [
				definitionList([
					['Size', fmt.bytes(data.ivs.size)],
					['Updated', fmt.date(data.ivs.updated_at)],
					['Sync flag', data.ivs.sync_flag ? badge('console will download it', 'warn') : badge('in sync', 'ok')]
				]),
				h('div', { class: 'toolbar', style: { marginTop: '12px', marginBottom: '0' } },
					button('Download', () => download(`${base}/ivs`), 'small'),
					button('Delete', async () => {
						if (await confirmDialog('Delete the stored IVS data? The console uploads it again with SetIVSData.', { confirmLabel: 'Delete', danger: true })) {
							if (await act(api.del(`${base}/ivs`), 'IVS data deleted')) {
								reload();
							}
						}
					}, 'small danger'))
			]
			: emptyState('No IVS data stored. Consoles upload it with IAS SetIVSData.'));

	const attributesCard = section('Account attributes',
		table([
			{ key: 'Name', label: 'Name', render: row => mono(row.Name) },
			{ key: 'Value', label: 'Value' }
		], data.account_attributes, { empty: 'No account attributes.' }));

	const externalCard = section('External accounts',
		table([
			{ key: 'ExtAccountId', label: 'ExtAccountId', render: row => mono(row.ExtAccountId) },
			{ key: 'password_set', label: 'Password', render: row => (row.password_set ? badge('set (hashed)', 'info') : badge('none', 'muted')) },
			{ key: 'updated_at', label: 'Updated', render: row => fmt.date(row.updated_at) }
		], data.external_accounts, { empty: 'No external account linked (IAS SetExternalAccount).' }));

	const purchasesHost = h('div', loading());
	const purchasesCard = section('Owned purchases', purchasesHost);

	const soapCard = section('Recent SOAP requests',
		table([
			{ key: 'created_at', label: 'Time', render: row => h('span', { title: fmt.date(row.created_at) }, fmt.ago(row.created_at)) },
			{ key: 'service', label: 'Service', render: row => String(row.service || '').toUpperCase() },
			{ key: 'action', label: 'Action', render: row => mono(row.action) },
			{ key: 'error_code', label: 'Result', render: row => (row.error_code ? badge(`${row.error_code}`, 'error') : badge('OK', 'ok')) },
			{ key: 'error_message', label: 'Message', render: row => row.error_message },
			{ key: 'ip', label: 'IP', render: row => mono(row.ip) }
		], data.soap_log, {
			empty: 'No SOAP request from this device in the request log.',
			onRowClick: row => navigate(`#/soap-log/${row.id}`)
		}));

	mount(root,
		crumbs,
		pageHeader(`Device ${device.device_id}`, ...actions.filter(Boolean)),
		h('div', { class: 'grid' }, accountCard, h('div', transferCard, ivsCard)),
		attributesCard,
		externalCard,
		purchasesCard,
		soapCard);

	loadPurchases(purchasesHost, device);
}

/** Purchases owned by the device (purchases API of the Purchases page; optional). */
async function loadPurchases(host, device) {
	try {
		const result = await api.get('purchases', { device_ref: device.id, limit: 200 });
		const items = Array.isArray(result) ? result : (result && Array.isArray(result.items) ? result.items : []);

		mount(host, table([
			{ key: 'title_id', label: 'Title ID', render: row => mono(row.title_id) },
			{ key: 'ticket_id', label: 'Ticket ID', render: row => mono(row.ticket_id) },
			{ key: 'status', label: 'Status', render: row => badge(row.status, row.status === 'active' ? 'ok' : 'muted') },
			{ key: 'ticket_present', label: 'Ticket file', render: row => (row.ticket_present ? badge('in library', 'ok') : badge('missing', 'warn')) },
			{ key: 'purchased_at', label: 'Purchased', render: row => fmt.date(row.purchased_at) }
		], items, {
			empty: 'This device owns no purchase records.',
			onRowClick: row => navigate(`#/purchases/${row.id}`)
		}));
	} catch (error) {
		if (error.status === 404) {
			mount(host, h('div', { class: 'notice' }, 'The purchases list is not available on this server.'));
		} else {
			mount(host, errorBox(error));
		}
	}
}

async function editDevice(device, data, reload) {
	const result = await formDialog({
		title: `Edit device ${device.device_id}`,
		wide: true,
		fields: [
			{ name: 'status', label: 'Status', type: 'select', options: STATUS_OPTIONS, help: 'Setting R/T/P on an unregistered device registers it (AccountId + token); U unregisters it.' },
			{ name: 'country', label: 'Country', placeholder: 'US' },
			{ name: 'region', label: 'Region', type: 'select', options: [{ value: '', label: '—' }, ...REGIONS] },
			{ name: 'language', label: 'Language', placeholder: 'en' },
			{ name: 'serial_no', label: 'Serial number' },
			{ name: 'balance', label: `Balance (${device.currency || 'USD'})`, placeholder: moneyDigits(device.currency) ? '0.00' : '0', help: 'Remaining eShop balance in currency units: as little as 0.01. Use the ECS page to add funds with a transaction record.' },
			{ name: 'eula_version', label: 'EULA version', type: 'number', min: 0, step: 1 },
			{ name: 'account_attributes', label: 'Account attributes', type: 'json', help: '[{ "Name": "…", "Value": "…" }] — returned by ECS GetAccountStatus and IAS GetAccountAttributesByProfile.' },
			{ name: 'notes', label: 'Notes', type: 'textarea', rows: 3 }
		],
		values: {
			status: device.status,
			country: device.country || '',
			region: device.region || '',
			language: device.language || '',
			serial_no: device.serial_no || '',
			balance: moneyInput(device.balance, device.currency),
			eula_version: device.eula_version,
			account_attributes: data.account_attributes.length ? data.account_attributes : null,
			notes: device.notes || ''
		},
		onSubmit: values => api.put(`devices/${device.id}`, {
			...values,
			balance: String(values.balance || '').trim() === '' ? undefined : parseMoney(values.balance, device.currency, { allowZero: true })
		})
	});

	if (result) {
		toast('Device saved');
		reload();
	}
}

export default {
	id: 'devices',
	title: 'Devices & accounts',
	group: 'Tickets & accounts',
	order: 35,

	async render(root, route) {
		if (route.path[0]) {
			await renderDetail(root, route.path[0]);
		} else {
			await renderList(root, route);
		}
	}
};
