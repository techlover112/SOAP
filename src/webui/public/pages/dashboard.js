import { api, act, h, mount, section, pageHeader, button, table, fmt, link, badge } from '../lib.js';

export default {
	id: 'dashboard', title: 'Dashboard', group: 'Overview', order: 10,
	async render(root) {
		const data = await api.get('dashboard');
		const counts = Object.entries(data.counts).map(([name, group]) => {
			const total = Array.isArray(group) ? group.reduce((sum, row) => sum + row.count, 0) : group;
			const labels = { titles: 'Titles', tickets: 'Tickets', devices: 'Devices', purchases: 'Purchases', unknownTickets: 'Unknown tickets' };
			return h('div', { class: 'stat' }, h('div', { class: 'label' }, labels[name]), h('div', { class: 'value' }, total));
		});
		mount(root, pageHeader('Dashboard'), h('div', { class: 'stats' }, counts),
			section('SOAP services · last 24 hours', table([
				{ label: 'Service', render: row => row.service.toUpperCase() }, { label: 'Status', render: row => badge(row.standby ? 'Standby' : 'Available', row.standby ? 'warn' : 'ok') },
				{ key: 'requests', label: 'Requests' }, { key: 'errors', label: 'Errors' },
				{ label: '', render: row => button(row.standby ? 'End standby' : 'Set standby', () => act(async () => {
					await api.put('settings/' + row.service + '.standbyMode', { value: !row.standby }); await this.render(root);
				}), 'small') }
			], data.services)),
			section('Recent requests', table([{ label: 'Time', render: row => fmt.date(row.created_at) }, { key: 'service', label: 'Service' }, { label: 'Action', render: row => link('#/soap-log/' + row.id, row.action || 'Request') }, { key: 'error_code', label: 'Error code' }], data.recent)),
			h('div', { class: 'grid' }, section('Unhandled actions', table([{ key: 'action', label: 'Action' }, { key: 'count', label: 'Requests' }, { label: '', render: row => link('#/overrides?' + new URLSearchParams({ service: row.service, action: row.action }), 'Add override') }], data.unhandled)),
				section('Top downloads', table([{ key: 'title_id', label: 'Title ID' }, { key: 'file', label: 'File' }, { key: 'downloads', label: 'Downloads' }], data.downloads))),
			h('p', { class: 'muted' }, 'SOAP ' + data.server.version + ' · Node ' + data.server.node + ' · Database ' + fmt.bytes(data.server.databaseBytes) + ' · Uptime ' + Math.floor(data.server.uptime / 60) + ' min · ' + data.server.webui));
	}
};
