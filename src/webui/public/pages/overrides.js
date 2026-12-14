import { api, act, h, mount, pageHeader, section, button, table, formFields, modal, confirmDialog, badge } from '../lib.js';

export default {
	id: 'overrides', title: 'Response overrides', group: 'Diagnostics', order: 92,
	async render(root, route) {
		const [data, actions] = await Promise.all([api.get('overrides'), api.get('overrides/actions')]);
		const refresh = () => this.render(root, { query: new URLSearchParams() });
		const edit = (row = {}) => {
			const form = formFields([
				{ name: 'service', label: 'Service', type: 'select', options: Object.keys(actions) },
				{ name: 'action', label: 'Action', required: true },
				{ name: 'platform', label: 'Platform', type: 'select', options: ['*', 'wup', 'ctr'] },
				{ name: 'mode', label: 'Mode', type: 'select', options: ['append', 'replace'] },
				{ name: 'xml', label: 'Response XML fragment', type: 'textarea', rows: 5 },
				{ name: 'error_code', label: 'Error code', type: 'number' }, { name: 'error_message', label: 'Error message' },
				{ name: 'notes', label: 'Notes' }, { name: 'enabled', label: 'Enabled', type: 'checkbox', value: true }
			], row);
			const choices = h('datalist', { id: 'override-actions' });
			const service = form.inputs.get('service').input;
			const update = () => mount(choices, actions[service.value].map(item => h('option', { value: item.action })));
			service.addEventListener('change', update);
			form.inputs.get('action').input.setAttribute('list', choices.id);
			update();
			const output = h('pre', { hidden: true });
			const dialog = modal({ title: row.id ? 'Edit override' : 'Add override', wide: true, content: [form.element, choices, output],
				actions: [{ label: 'Preview envelope', onClick: () => act(async () => {
					const data = await api.post('overrides/preview', form.getValues());
					output.hidden = false;
					output.textContent = data.xml;
				}) }, { label: 'Save', kind: 'primary', onClick: () => act(async () => {
					if (row.id) await api.put('overrides/' + row.id, form.getValues());
					else await api.post('overrides', form.getValues());
					dialog.close();
					await refresh();
				}) }] });
		};
		mount(root, pageHeader('Response overrides', button('Add override', () => edit(), 'primary')),
			h('p', 'Append adds XML after a handler’s fields. Replace skips the handler. Set an error code to change the result sent to the console.'),
			section('Configured responses', table([{ key: 'service', label: 'Service' }, { key: 'action', label: 'Action' }, { key: 'platform', label: 'Platform' }, { key: 'mode', label: 'Mode' },
				{ label: 'State', render: row => badge(row.enabled ? 'Enabled' : 'Disabled', row.enabled ? 'ok' : 'muted') },
				{ label: '', render: row => h('div', { class: 'actions' }, button('Edit', () => edit(row), 'small'),
					button(row.enabled ? 'Disable' : 'Enable', () => act(async () => { await api.put('overrides/' + row.id, { enabled: !row.enabled }); await refresh(); }), 'small'),
					button('Delete', () => act(async () => { if (await confirmDialog('Delete this override?', { danger: true })) { await api.del('overrides/' + row.id); await refresh(); } }), 'small danger')) }
			], data.items)));
		if (route.query.has('action')) edit(Object.fromEntries(route.query));
	}
};
