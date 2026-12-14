import { api, act, h, mount, section, button, pageHeader, table, formDialog, confirmDialog, download, fmt } from '../lib.js';
import { settingEditor } from '../setting-editor.js';

export default {
	id: 'settings', title: 'Settings', group: 'System', order: 99,
	async render(root) {
		const refresh = () => this.render(root);
		const [{ groups }, admins] = await Promise.all([api.get('settings'), api.get('settings/admins')]);
		const password = () => formDialog({
			title: 'Change password', fields: [
				{ name: 'currentPassword', label: 'Current password', type: 'password', autocomplete: 'current-password', required: true },
				{ name: 'newPassword', label: 'New password', type: 'password', autocomplete: 'new-password', required: true }
			], onSubmit: values => api.put('settings/password', values)
		});
		const add = () => formDialog({ title: 'Add administrator', fields: [
			{ name: 'username', label: 'Username', required: true }, { name: 'password', label: 'Password', type: 'password', required: true }
		], onSubmit: async values => { await api.post('settings/admins', values); await refresh(); } });
		const remove = async row => {
			if (await confirmDialog('Remove ' + row.username + ' and end their sessions?', { danger: true })) {
				await api.del('settings/admins/' + row.id);
				await refresh();
			}
		};
		mount(root, pageHeader('Settings', button('Download database backup', () => download('settings/backup')), button('Change password', password)),
			section('Administrators', table([{ key: 'username', label: 'Username' }, { label: 'Last sign-in', render: row => fmt.date(row.last_login_at) }, { label: '', render: row => button('Remove', () => act(() => remove(row)), 'small danger') }], admins.items), button('Add administrator', add)),
			...Object.entries(groups).map(([name, entries]) => h('details', { class: 'card' }, h('summary', name + ' (' + entries.length + ')'),
				entries.map(entry => settingEditor(entry, value => api.put('settings/' + entry.key, { value }), () => api.del('settings/' + entry.key))))));
	}
};
