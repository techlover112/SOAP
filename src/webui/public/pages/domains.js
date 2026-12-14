import { api, act, h, mount, section, pageHeader, button, table, confirmDialog, copyText } from '../lib.js';

export default {
	id: 'domains', title: 'Domains', group: 'System', order: 97,
	async render(root) {
		const data = await api.get('domains');
		const hosts = {};
		const schemes = { ...data.schemes };
		const inputs = [];
		const schemeInputs = new Map();
		for (const platform of data.platforms) hosts[platform.platform] = {};
		const base = h('input', { placeholder: 'example.com', 'aria-label': 'Base domain' });
		const ip = h('input', { placeholder: '192.0.2.10', 'aria-label': 'Server IP address' });
		const output = h('div');
		const preview = async () => {
			const suggestions = await api.post('domains/suggest', { baseDomain: base.value });
			for (const row of inputs) {
				row.field.value = suggestions[row.platform][row.kind].join(', ');
				row.update();
			}
		};
		const cards = data.platforms.map(platform => section(platform.name, table([
			{ key: 'label', label: 'Service' }, { label: 'Hostnames', render: row => {
				const field = h('input', { value: row.hosts.join(', '), placeholder: row.official, 'aria-label': platform.name + ' ' + row.label });
				const result = h('code', row.publicUrl);
				const update = () => {
					const names = field.value.split(/[\s,]+/).filter(Boolean);
					hosts[platform.platform][row.kind] = names;
					result.textContent = schemes[row.kind] + '://' + (names.find(name => !name.startsWith('*.')) || row.official);
				};
				field.addEventListener('input', update);
				inputs.push({ platform: platform.platform, kind: row.kind, field, update });
				update();
				return h('div', field, h('div', { class: 'muted' }, result));
			} }, { label: 'Scheme', render: row => {
				const select = h('select', { 'aria-label': row.label + ' scheme' }, ['https', 'http'].map(s => h('option', { value: s, selected: schemes[row.kind] === s }, s)));
				if (!schemeInputs.has(row.kind)) schemeInputs.set(row.kind, []);
				schemeInputs.get(row.kind).push(select);
				select.onchange = () => {
					schemes[row.kind] = select.value;
					for (const element of schemeInputs.get(row.kind)) element.value = select.value;
					for (const item of inputs.filter(item => item.kind === row.kind)) item.update();
				};
				return select;
			} }
		], platform.services)));
		const dns = async () => {
			const result = await api.get('domains/dns', { ip: ip.value });
			mount(output, ...[['Hosts file', result.hostsFile], ['dnsmasq', result.dnsmasq]].map(([label, value]) => h('details', { open: true }, h('summary', label), h('pre', value), button('Copy', () => copyText(value), 'small'))));
		};
		mount(root, pageHeader('Domains', button('Reset hostnames', () => act(async () => {
			if (await confirmDialog('Clear all custom hostnames?', { danger: true })) { await api.post('domains/reset'); await this.render(root); }
		})), button('Save domains', () => act(async () => { await api.put('domains', { hosts, schemes }); await this.render(root); }, 'Domains saved'), 'primary')),
		section('Service hostnames', h('p', 'Point console DNS, proxy rules or patches at these hostnames. The first concrete hostname is advertised to consoles. Additional names and *.example.com patterns match incoming requests. Schemes apply across platforms.'),
			h('div', { class: 'toolbar' }, base, button('Fill from base domain', () => act(preview))), h('small', 'Review the filled values before saving.')),
		cards, section('DNS for saved domains', h('div', { class: 'toolbar' }, ip, button('Generate records', () => act(dns))), output));
	}
};
