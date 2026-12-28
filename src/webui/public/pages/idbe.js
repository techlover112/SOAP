// Icons (IDBE) page: the icon data consoles download from the IDBE server
// (/icondata/<id>/<TITLEID>[-<version>].idbe), stored in titles/<platform>/idbe.
// Icon grid per platform, upload, the graphical editor (./idbe-editor.js),
// downloads from Nintendo's IDBE servers (one title, a pasted list, or every
// title in the title database as a background batch with progress), copying
// names to the title database, and the idbe.* settings.
// Data comes from /api/idbe/... (src/webui/api/idbe.js).

import {
	api, h, mount, pageHeader, section, button, badge, confirmDialog, formDialog, formFields, modal, toast, act, fmt, mono,
	platformBadge, searchBox, upload, download, apiHref, emptyState, errorBox, loading, loadStyles, link, table
} from '../lib.js';
import { openIdbeEditor } from './idbe-editor.js';

const POLL_MS = 1000;
const PLATFORM_FILTERS = [{ value: '', label: 'All platforms' }, { value: 'wup', label: 'Wii U' }, { value: 'ctr', label: '3DS' }];
const AUTO_PLATFORM = [{ value: '', label: 'From the title ID' }, { value: 'wup', label: 'Wii U' }, { value: 'ctr', label: '3DS' }];
const JOB_STATUS = {
	ok: ['downloaded', 'ok'],
	skipped: ['skipped', 'muted'],
	'not-found': ['not on server', 'warn'],
	error: ['failed', 'error']
};
const TITLE_ID_PATTERN = /(?:^|[^0-9A-Za-z])(?:0x)?([0-9A-Fa-f]{16})(?![0-9A-Za-z])/g;

// Page-level state shared with destroy()
const page = { alive: false, timer: null };

function platformForTitle(titleId) {
	const prefix = titleId.slice(0, 4);

	return prefix === '0005' ? 'wup' : prefix === '0004' ? 'ctr' : null;
}

function titleIdsIn(text) {
	return [...new Set([...String(text || '').matchAll(TITLE_ID_PATTERN)].map(match => match[1].toUpperCase()))];
}

function select(options, value, onChange) {
	const element = h('select', { onChange: () => onChange(element.value) },
		options.map(option => h('option', { value: option.value, selected: option.value === value }, option.label)));

	return element;
}

/** Form field spec for a setting from /api/idbe/config. */
function settingField(setting) {
	const label = setting.key.replace(/^idbe\./, '');
	const base = { name: setting.key, label, help: setting.description };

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
			return setting.key === 'idbe.upstreamCaCertificates' ? { ...base, type: 'textarea', rows: 3, mono: true } : { ...base, type: 'text' };
	}
}

function itemName(item) {
	return item.names.shortName || (item.names.longName || '').replace(/\s+/g, ' ').trim() || '(no name)';
}

export default {
	id: 'idbe',
	title: 'Icons (IDBE)',
	group: 'Content',
	order: 28,

	async render(root, route) {
		loadStyles('static/pages/idbe.css');
		page.alive = true;
		clearTimeout(page.timer);

		const view = {
			platform: ['wup', 'ctr'].includes(route.query.get('platform')) ? route.query.get('platform') : '',
			search: route.query.get('search') || ''
		};

		const config = await api.get('idbe/config');
		const grid = h('div', { class: 'idbe-grid' }, loading());
		const countLine = h('span', { class: 'muted' });
		const jobPanel = h('div', { class: 'idbe-job' });
		const settingsHost = h('div');
		const notice = h('div', { class: 'notice' });

		// ---- Actions ----------------------------------------------------------------------------

		const editor = source => openIdbeEditor({ config, source, onSaved: () => loadItems() });

		const pickFiles = ({ accept, multiple = false }) => new Promise(resolve => {
			const input = h('input', { type: 'file', accept, multiple, hidden: true });
			input.addEventListener('change', () => {
				resolve([...input.files]);
				input.remove();
			});
			document.body.append(input);
			input.click();
		});

		const openFileInEditor = async () => {
			const [file] = await pickFiles({ accept: '.idbe,application/octet-stream' });

			if (file) {
				editor({ kind: 'file', file });
			}
		};

		const uploadFiles = async () => {
			const files = await pickFiles({ accept: '.idbe,application/octet-stream', multiple: true });
			let stored = 0;

			for (const file of files) {
				try {
					// Read the title ID (and platform) from the file itself, the version from a <TITLEID>-<version>.idbe name
					const detail = await upload('idbe/parse', file, { method: 'POST' });
					const match = /^[0-9A-Fa-f]{16}-(\d{1,10})\.idbe$/.exec(file.name);

					await upload(`idbe/${detail.platform}/${detail.titleId}`, file, { query: { version: match ? match[1] : undefined } });
					stored++;
				} catch (error) {
					toast(`${file.name}: ${error.message}`, 'error');
				}
			}

			if (stored) {
				toast(`Stored ${stored} icon file(s)`);
				await loadItems();
			}
		};

		const newIcon = () => editor({ kind: 'new', platform: view.platform || 'wup' });

		// One title or a pasted list from Nintendo's (the upstream) servers
		const fetchDialog = () => {
			const form = formFields([
				{ name: 'titleIds', label: 'Title ID(s)', type: 'textarea', rows: 5, required: true, placeholder: '0005000010137D00\n0004000000055D00 …', help: 'One or more 16-digit title IDs (paste a list; anything else on the lines is ignored). Updates and DLC get the icon of their base title.' },
				{ name: 'platform', label: 'Platform', type: 'select', options: AUTO_PLATFORM, value: '' },
				{ name: 'version', label: 'Title version (optional, one title only)', type: 'number', min: 0, help: 'Fetches <TITLEID>-<version>.idbe instead of the latest icon.' },
				{ name: 'skipExisting', label: 'Skip titles that already have an icon (lists only)', type: 'checkbox', value: false },
				{ name: 'applyNames', label: 'Copy the names to the title database', type: 'checkbox', value: true }
			]);
			const read = () => {
				const values = form.getValues();
				const ids = titleIdsIn(values.titleIds);

				if (!ids.length) {
					throw new Error('Enter at least one 16-digit title ID');
				}

				const platform = values.platform || null;

				for (const id of ids) {
					if (!platform && !platformForTitle(id)) {
						throw new Error(`Choose the platform for ${id}`);
					}
				}

				return { ...values, ids, platform };
			};
			const run = async (close, openInEditor) => {
				form.setError(null);

				try {
					const values = read();

					if (openInEditor) {
						if (values.ids.length !== 1) {
							throw new Error('Open one title at a time in the editor');
						}

						close();
						editor({ kind: 'nintendo', platform: values.platform || platformForTitle(values.ids[0]), titleId: values.ids[0], version: values.version });
						return;
					}

					if (values.ids.length === 1) {
						const id = values.ids[0];
						const platform = values.platform || platformForTitle(id);
						const result = await api.post(`idbe/${platform}/${id}/mirror`, { version: values.version });

						if (values.applyNames) {
							await api.post(`idbe/${platform}/${id}/apply-names`, { version: values.version, overwrite: false });
						}

						close();
						toast(`Downloaded ${result.stored.file}`);
						await loadItems();
						return;
					}

					const { job } = await api.post('idbe/mirror', { titleIds: values.ids, platform: values.platform, skipExisting: values.skipExisting, applyNames: values.applyNames });
					close();
					toast(`Fetching ${job.total} icon(s) in the background`, 'info');
					watchJob(job);
				} catch (error) {
					form.setError(error.message);
				}
			};

			modal({
				title: 'Fetch icons from Nintendo',
				content: [
					h('p', { class: 'muted' }, 'Downloads from ', config.platforms.map((entry, index) => [index ? ' and ' : '', mono(entry.upstream || '(not set)')]),
						'. Files are decrypted and checked (SHA-256, title ID) before they are stored.'),
					form.element
				],
				actions: [
					{ label: 'Cancel', onClick: close => close() },
					{ label: 'Open in editor', onClick: close => run(close, true) },
					{ label: 'Download', kind: 'primary', onClick: close => run(close, false) }
				]
			});
		};

		const fetchAll = async () => {
			const result = await formDialog({
				title: 'Fetch icons for every title',
				intro: 'Downloads the icon of every title in the title database and in the titles folder (updates and DLC use their base title; system titles are skipped). This runs in the background.',
				fields: [
					{ name: 'platform', label: 'Platform', type: 'select', options: PLATFORM_FILTERS, value: view.platform },
					{ name: 'skipExisting', label: 'Skip titles that already have an icon', type: 'checkbox', value: true },
					{ name: 'applyNames', label: 'Fill empty names and publishers in the title database', type: 'checkbox', value: true }
				],
				submitLabel: 'Start',
				onSubmit: values => api.post('idbe/mirror', { all: true, platform: values.platform || null, skipExisting: values.skipExisting, applyNames: values.applyNames })
			});

			if (result && result.job) {
				toast(`Fetching ${result.job.total} icon(s) in the background`, 'info');
				watchJob(result.job);
			}
		};

		// ---- Batch job progress -----------------------------------------------------------------

		let resultFilter = 'problems';

		function renderJob(job) {
			if (!job) {
				mount(jobPanel, h('p', { class: 'muted' }, 'No downloads yet in this session of the server.'));
				return;
			}

			const percent = Math.round((job.progress || 0) * 100);
			const running = job.status === 'running';
			const shown = job.results.filter(entry => resultFilter === 'all' || entry.status === 'error' || entry.status === 'not-found').slice().reverse();

			mount(jobPanel,
				h('div', { class: 'idbe-job-head' },
					h('strong', `Batch ${job.id}`), ' ',
					running ? badge('running', 'info') : job.status === 'done' ? badge('finished', 'ok') : badge(job.status, job.status === 'failed' ? 'error' : 'warn'),
					h('span', { class: 'muted' }, ` ${job.completed} / ${job.total} · started ${fmt.date(job.startedAt)}${job.finishedAt ? ` · took ${Math.max(1, Math.round((job.finishedAt - job.startedAt) / 1000))} s` : ''}`),
					running ? button('Cancel', () => act(api.post(`idbe/jobs/${job.id}/cancel`), 'Cancelling…'), 'small danger') : null),
				h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('div', { style: { width: `${percent}%` } })),
				h('div', { class: 'idbe-job-counts' },
					badge(`${job.counts.ok} downloaded`, 'ok'), ' ',
					badge(`${job.counts.skipped} skipped`, 'muted'), ' ',
					badge(`${job.counts.notFound} not on the server`, job.counts.notFound ? 'warn' : 'muted'), ' ',
					badge(`${job.counts.failed} failed`, job.counts.failed ? 'error' : 'muted'), ' ',
					select([{ value: 'problems', label: 'Show problems' }, { value: 'all', label: 'Show every title' }], resultFilter, value => {
						resultFilter = value;
						renderJob(job);
					})),
				job.error ? errorBox(job.error) : null,
				shown.length ? table([
					{ key: 'titleId', label: 'Title', render: row => [platformBadge(row.platform), ' ', mono(row.titleId)] },
					{ key: 'status', label: 'Result', render: row => badge(...(JOB_STATUS[row.status] || [row.status, 'muted'])) },
					{ key: 'name', label: 'Name' },
					{ key: 'message', label: 'Details', render: row => row.message ? h('span', { class: 'muted' }, row.message) : '' }
				], shown.slice(0, 500)) : h('p', { class: 'muted' }, resultFilter === 'all' ? 'No results yet.' : 'No problems so far.'));
		}

		async function watchJob(job) {
			clearTimeout(page.timer);
			renderJob(job);

			if (job.status !== 'running' || !page.alive) {
				return;
			}

			page.timer = setTimeout(async () => {
				if (!page.alive) {
					return;
				}

				try {
					const { job: current } = await api.get(`idbe/jobs/${job.id}`);

					if (current.status !== 'running') {
						renderJob(current);
						toast(`Batch ${current.id}: ${current.counts.ok} downloaded, ${current.counts.notFound} not found, ${current.counts.failed} failed`, current.counts.failed ? 'error' : 'ok');
						await loadItems();
						return;
					}

					// Show new icons while the batch runs
					if (current.counts.ok !== job.counts.ok) {
						loadItems();
					}

					watchJob(current);
				} catch (error) {
					mount(jobPanel, errorBox(error));
				}
			}, POLL_MS);
		}

		// ---- Icon grid --------------------------------------------------------------------------

		function card(item) {
			const query = { version: item.version === null ? undefined : item.version };
			const icon = h('img', {
				class: ['idbe-card-icon', item.platform],
				src: apiHref(`idbe/${item.platform}/${item.titleId}/icon.png`, { ...query, t: item.modifiedAt }),
				alt: '',
				loading: 'lazy',
				onError: () => icon.replaceWith(h('div', { class: ['idbe-card-icon', 'missing', item.platform] }, '?'))
			});
			const refresh = () => loadItems();

			return h('div', { class: ['idbe-card', item.valid ? '' : 'invalid'] },
				h('button', { type: 'button', class: 'idbe-card-open', title: 'Open in the editor', onClick: () => editor({ kind: 'stored', platform: item.platform, titleId: item.titleId, version: item.version }) },
					icon,
					h('div', { class: 'idbe-card-text' },
						h('div', { class: 'idbe-card-title', title: item.names.longName || '' }, itemName(item)),
						h('div', { class: 'muted idbe-card-publisher' }, item.publisher || '—'))),
				h('div', { class: 'idbe-card-meta' },
					platformBadge(item.platform), ' ', mono(item.titleId),
					item.version !== null ? [' ', badge(`v${item.version}`, 'info')] : null,
					item.valid ? null : [' ', badge(item.error || 'invalid', 'error')]),
				h('div', { class: 'idbe-card-actions' },
					button('Edit', () => editor({ kind: 'stored', platform: item.platform, titleId: item.titleId, version: item.version }), 'small'),
					button('Download', () => download(`idbe/${item.platform}/${item.titleId}/download`, query), 'small'),
					button('Names → title DB', async () => {
						const result = await act(api.post(`idbe/${item.platform}/${item.titleId}/apply-names`, { version: item.version }));

						if (result) {
							toast(`Title database: ${result.name || '(no name)'}${result.publisher ? ` · ${result.publisher}` : ''}`);
						}
					}, 'small', { title: 'Set the title\'s name and publisher in the title database from this icon (English, else the first language with text)' }),
					button('Re-fetch', async () => {
						if (await confirmDialog(`Download ${item.titleId}${item.version !== null ? ` v${item.version}` : ''} again from Nintendo and replace this file?`, { title: 'Re-fetch icon', confirmLabel: 'Re-fetch' })) {
							if (await act(api.post(`idbe/${item.platform}/${item.titleId}/mirror`, { version: item.version }), 'Icon downloaded again')) {
								refresh();
							}
						}
					}, 'small'),
					button('Delete', async () => {
						if (await confirmDialog(`Delete ${item.file}? Consoles will no longer get this icon from this server.`, { title: 'Delete icon', confirmLabel: 'Delete', danger: true })) {
							if (await act(api.del(`idbe/${item.platform}/${item.titleId}`, query), 'Icon deleted')) {
								refresh();
							}
						}
					}, 'small danger')));
		}

		async function loadItems() {
			try {
				const { items, total } = await api.get('idbe', { platform: view.platform, search: view.search });

				countLine.textContent = `${total} icon file(s)`;
				mount(grid, items.length ? items.map(card) : emptyState(view.search ? 'No icons match.' : 'No icons yet. Fetch them from Nintendo, upload .idbe files or create one with the editor.'));
			} catch (error) {
				mount(grid, errorBox(error));
			}
		}

		// ---- Settings ---------------------------------------------------------------------------

		function renderSettings(settings) {
			const values = Object.fromEntries(settings.map(setting => [setting.key, setting.value]));
			const form = formFields(settings.map(settingField), values);
			const proxy = values['idbe.proxyUpstream'];

			mount(notice,
				h('p', 'Consoles download icons from ', config.platforms.map((entry, index) => [index ? ' and ' : '', mono(entry.publicUrl)]),
					' (hostnames from the ', link('#/domains', 'Domains'), ' page). Files live in ', mono('titles/<platform>/idbe/'), '.'),
				h('p', { class: 'muted' }, 'Missing icons: ', proxy ? badge('fetched from Nintendo on demand', 'ok') : badge('404', 'muted'),
					' · versioned requests ', values['idbe.versionFallback'] ? badge('fall back to the latest icon', 'ok') : badge('need their own file', 'muted')));

			mount(settingsHost,
				h('form', { class: 'form', onSubmit: async event => {
					event.preventDefault();
					form.setError(null);

					try {
						const result = await api.put('idbe/settings', form.getValues());
						toast('Settings saved');
						renderSettings(result.settings);
					} catch (error) {
						form.setError(error.message);
					}
				} },
				form.element,
				h('div', { class: 'toolbar' }, h('button', { type: 'submit', class: 'btn primary' }, 'Save settings'))));
		}

		// ---- Layout -----------------------------------------------------------------------------

		mount(root,
			pageHeader('Icons (IDBE)',
				button('New icon', newIcon, 'primary'),
				button('Open .idbe in editor…', openFileInEditor),
				button('Upload .idbe…', uploadFiles),
				button('Fetch from Nintendo…', fetchDialog)),
			notice,
			section('Downloads from Nintendo',
				h('p', { class: 'muted' }, 'Nintendo\'s IDBE servers are still online. Fetch one title or a list with "Fetch from Nintendo…", or every title you have:'),
				h('div', { class: 'toolbar' },
					button('Fetch icons for every title in the title database', fetchAll),
					button('Fetch one or more titles…', fetchDialog)),
				jobPanel),
			section('Stored icons',
				h('div', { class: 'toolbar' },
					select(PLATFORM_FILTERS, view.platform, value => {
						view.platform = value;
						loadItems();
					}),
					searchBox('Search title ID, name or publisher', view.search, value => {
						view.search = value;
						loadItems();
					}),
					countLine),
				grid),
			h('details', { class: 'card idbe-settings' },
				h('summary', h('strong', 'Settings')),
				h('p', { class: 'muted' }, 'Upstream servers, on-demand proxying, TLS trust and batch speed. These also appear on the Settings page.'),
				settingsHost));

		renderSettings(config.settings);
		renderJob(null);
		await loadItems();

		// Resume watching a batch that is still running (e.g. after a page reload)
		try {
			const { items } = await api.get('idbe/jobs');

			if (items.length) {
				const { job } = await api.get(`idbe/jobs/${items[0].id}`);
				watchJob(job);
			}
		} catch {
			// not fatal
		}

		// Deep links: #/idbe/edit/<platform>/<titleId>[?version=] and #/idbe/new
		if (route.path[0] === 'edit' && ['wup', 'ctr'].includes(route.path[1]) && /^[0-9A-Fa-f]{16}$/.test(route.path[2] || '')) {
			editor({ kind: 'stored', platform: route.path[1], titleId: route.path[2].toUpperCase(), version: route.query.get('version') || null });
		} else if (route.path[0] === 'new') {
			editor({ kind: 'new', platform: route.path[1] === 'ctr' ? 'ctr' : 'wup', titleId: /^[0-9A-Fa-f]{16}$/.test(route.path[2] || '') ? route.path[2].toUpperCase() : '' });
		}
	},

	destroy() {
		page.alive = false;
		clearTimeout(page.timer);
	}
};
