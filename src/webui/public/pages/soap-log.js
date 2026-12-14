import { api, act, h, mount, pageHeader, section, button, table, formFields, fmt, pager, modal, confirmDialog, copyText, link } from '../lib.js';

function xmlView(xml) {
	if (!xml) return 'Body recording was disabled or the body is empty.';
	let depth = 0;
	return xml.replace(/>\s*</g, '>\n<').split('\n').map(line => {
		if (line.startsWith('</')) depth = Math.max(0, depth - 1);
		const text = '  '.repeat(Math.min(depth, 40)) + line;
		if (/^<[\w:]/.test(line) && !line.includes('</') && !line.endsWith('/>')) depth++;
		return text;
	}).join('\n');
}
export default {
	id: 'soap-log', title: 'Request log', group: 'Diagnostics', order: 90,
	async render(root, route) {
		const filters = formFields([
			{ name: 'service', label: 'Service', type: 'select', options: ['', 'ecs', 'ias', 'cas', 'nus'] }, { name: 'action', label: 'Action' },
			{ name: 'platform', label: 'Platform', type: 'select', options: ['', 'wup', 'ctr'] }, { name: 'device_id', label: 'Device ID' },
			{ name: 'errors', label: 'Errors only', type: 'checkbox' }, { name: 'unhandled', label: 'Unhandled only', type: 'checkbox' }
		], Object.fromEntries(route.query));
		const view = h('div');
		let offset = 0;
		let timer;
		let serial = 0;
		const auto = h('input', { type: 'checkbox' });
		const detail = async id => {
			const row = await api.get('soap-log/' + id);
			modal({ title: row.service.toUpperCase() + ' · ' + (row.action || 'Request'), wide: true,
				content: [row.error_message && h('p', row.error_message), ...['request_xml', 'response_xml'].map((key, i) => section(i ? 'Response' : 'Request', h('pre', xmlView(row[key])), button('Copy XML', () => copyText(row[key] || ''), 'small'))),
					link('#/overrides?' + new URLSearchParams({ service: row.service, action: row.action || '' }), 'Create override') ] });
			const dialog = document.querySelector('.modal-backdrop:last-child');
			dialog?.querySelector('a')?.addEventListener('click', () => dialog.querySelector('.icon-btn').click());
		};
		const schedule = () => { timer = setTimeout(() => { if (root.isConnected) act(refresh); }, 5000); };
		const refresh = async () => {
			clearTimeout(timer);
			const request = ++serial;
			const values = filters.getValues();
			const data = await api.get('soap-log', { ...values, errors: +values.errors, unhandled: +values.unhandled, offset, limit: 40 });
			if (!root.isConnected || request !== serial) return;
			mount(view, table([{ label: 'Time', render: row => fmt.date(row.created_at) }, { key: 'service', label: 'Service' }, { label: 'Action', render: row => button(row.action || 'View request', () => act(() => detail(row.id)), 'small') },
				{ key: 'platform', label: 'Platform' }, { key: 'device_id', label: 'Device ID' }, { key: 'http_status', label: 'HTTP' }, { key: 'error_code', label: 'Error code' }], data.items),
			pager({ total: data.total, limit: 40, offset, onChange: next => { offset = next; act(refresh); } }));
			if (auto.checked) schedule();
		};
		auto.onchange = () => act(refresh);
		mount(root, pageHeader('Request log', button('Clear log', () => act(async () => {
			if (await confirmDialog('Delete all recorded SOAP requests?', { danger: true })) { await api.del('soap-log'); offset = 0; await refresh(); }
		}), 'danger')), h('details', { class: 'card' }, h('summary', 'Filter requests'), filters.element, button('Apply filters', () => { offset = 0; act(refresh); })),
		h('label', { class: 'toolbar' }, auto, 'Refresh every 5 seconds'), section('Requests', view));
		await refresh();
		if (route.path[0]) await detail(route.path[0]);
	}
};
