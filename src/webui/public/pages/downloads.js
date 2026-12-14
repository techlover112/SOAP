import { api, act, h, mount, section, pageHeader, button, table, badge, formFields, fmt, confirmDialog, modal, upload, pager } from '../lib.js';
import { settingEditor } from '../setting-editor.js';

function ticketImport(titleInput) {
	const folder = h('input', { type: 'file', multiple: true, webkitdirectory: true, 'aria-label': 'NUSspli install folder' });
	const loose = h('input', { type: 'file', multiple: true, accept: '.tik,.cetk', 'aria-label': 'Ticket files' });
	const result = h('div', { 'aria-live': 'polite' });
	const progress = h('p');
	let files = [];
	const select = input => {
		files = [...input.files].filter(file => /\.tik$|^(?:cetk|.+\.cetk)$/i.test(file.name));
		(input === folder ? loose : folder).value = '';
		progress.textContent = files.length + ' ticket files selected';
		mount(result);
	};
	folder.onchange = () => select(folder);
	loose.onchange = () => select(loose);
	const start = button('Import tickets', () => act(async () => {
		if (!files.length) throw new Error('Select a package folder or ticket files first');
		start.disabled = folder.disabled = loose.disabled = true;
		const rows = [];
		const ids = new Set();
		try {
			for (const file of files) {
				progress.textContent = 'Importing ' + (rows.length + 1) + ' of ' + files.length;
				const name = file.webkitRelativePath || file.name;
				try {
					if (file.size > 1024 * 1024) throw new Error('Ticket exceeds the 1 MiB upload limit');
					const data = await upload('tickets', file, { method: 'POST', query: { platform: 'wup' } });
					ids.add(data.ticket.title_id);
					rows.push({ name, title: data.ticket.title_id, status: data.created ? 'Imported' : 'Already in library' });
				} catch (error) {
					rows.push({ name, status: error.message });
				}
			}
			progress.textContent = rows.filter(row => row.title).length + ' of ' + rows.length + ' accepted';
			mount(result, table([{ key: 'name', label: 'File' }, { key: 'title', label: 'Title ID' }, { key: 'status', label: 'Result' }], rows),
				ids.size > 0 && button('Use these title IDs', () => {
					titleInput.value = [...new Set([...titleInput.value.split(/[\s,]+/).filter(Boolean), ...ids])].join('\n');
					titleInput.focus();
				}));
		} finally {
			start.disabled = folder.disabled = loose.disabled = false;
		}
	}));
	return section('Import NUSspli tickets', h('p', 'Choose an install folder containing title.tik files, or select individual tickets. Package names can vary. Only ticket files are uploaded.'),
		h('div', { class: 'grid' }, h('label', { class: 'field' }, 'Install folder', folder), h('label', { class: 'field' }, 'Individual tickets', loose)), start, progress, result);
}

export default {
	id: 'downloads', title: 'CDN downloader', group: 'Content', order: 27,
	async render(root) {
		const settings = await api.get('downloads/settings');
		const fields = formFields([
			{ name: 'title_ids', label: 'Title IDs', type: 'textarea', rows: 3, help: 'One hexadecimal title ID per line.' },
			{ name: 'platform', label: 'Platform', type: 'select', options: [{ value: '', label: 'Detect from title ID' }, 'wup', 'ctr'] },
			{ name: 'version', label: 'Version', type: 'number', min: 0, max: 65535, placeholder: 'Latest' },
			{ name: 'include_cetk', label: 'Include published common ticket', type: 'checkbox', value: true },
			{ name: 'include_idbe', label: 'Mirror icon data', type: 'checkbox' }
		]);
		const jobs = h('div');
		let offset = 0;
		let refreshId = 0;
		let timer;
		const sourceInfo = h('div');
		const sources = payload => mount(sourceInfo, ...payload.sources.map(row => h('p', h('strong', row.name + ' · ' + row.source), ' ', h('code', row.titleBase), row.needsClientCert ? (row.ready ? ' · Certificate configured' : ' · Client certificate required') : '')));
		sources(settings);
		const show = async job => {
			const { job: detail } = await api.get('downloads/' + job.id);
			modal({ title: detail.title_id, content: [h('p', detail.status), detail.error && h('p', detail.error), detail.warnings.map(note => h('p', note)), table([{ key: 'name', label: 'File' }, { key: 'status', label: 'Status' }, { label: 'Size', render: f => fmt.bytes(f.size) }], detail.files)] });
		};
		const schedule = () => { timer = setTimeout(() => { if (root.isConnected) act(refresh); }, 2000); };
		const refresh = async () => {
			clearTimeout(timer);
			const id = ++refreshId;
			const data = await api.get('downloads', { offset, limit: 20 });
			if (id !== refreshId || !root.isConnected) return;
			const action = async (row, op) => {
				if (op === 'delete') {
					if (!await confirmDialog('Remove this job from the queue history?', { danger: true })) return;
					await api.del('downloads/' + row.id);
				} else await api.post('downloads/' + row.id + '/' + op);
				await refresh();
			};
			mount(jobs, table([{ key: 'title_id', label: 'Title ID' }, { key: 'platform', label: 'Platform' }, { label: 'State', render: row => badge(row.status, row.status === 'failed' ? 'error' : row.status === 'done' ? 'ok' : 'info') },
				{ label: 'Progress', render: row => h('div', h('progress', { value: row.progress, max: 1 }), ' ', fmt.bytes(row.done_bytes) + ' / ' + fmt.bytes(row.total_bytes)) },
				{ label: '', render: row => h('div', { class: 'actions' }, button('Files', () => act(() => show(row)), 'small'),
					...(['queued', 'running'].includes(row.status) ? ['cancel'] : row.status === 'done' ? ['delete'] : ['retry', 'delete']).map(op => button(op[0].toUpperCase() + op.slice(1), () => act(() => action(row, op)), 'small'))) }
			], data.items, { empty: 'The queue is empty.' }), pager({ total: data.total, limit: 20, offset, onChange: next => { offset = next; act(refresh); } }));
			if (data.counts.running || data.counts.queued) schedule();
		};
		mount(root, pageHeader('CDN downloader'), section('Queue downloads', fields.element, button('Add to queue', () => act(async () => {
			const values = fields.getValues();
			await api.post('downloads', values);
			fields.inputs.get('title_ids').input.value = '';
			offset = 0;
			await refresh();
		}, 'Queue updated'), 'primary'), h('p', { class: 'muted' }, 'Titles requiring a purchased ticket need the owning console’s ticket in the library.')),
		section('Download queue', jobs), ticketImport(fields.inputs.get('title_ids').input),
		h('details', { class: 'card' }, h('summary', 'Sources and queue settings'), sourceInfo, h('p', 'HTTPS CCS requires a console client certificate in the server data folder.'),
			settings.settings.map(entry => settingEditor(entry, async value => { sources(await api.put('downloads/settings', { [entry.key]: value })); await refresh(); }))));
		await refresh();
	}
};
