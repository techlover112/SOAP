// Raw CDN: a file browser for the titles folder (what /ccs/download serves).
//
//   #/cdn                         titles folder root
//   #/cdn?path=wup/title/<ID>     any folder; title folders get a verification panel
//
// Also exports the upload queue and dropzone used by the Titles page, so an
// upload keeps running (and stays visible) while the admin moves between folders.

import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, confirmDialog, modal, toast, act,
	fmt, mono, platformBadge, upload, download, navigate, definitionList, loading, errorBox
} from '../lib.js';

// ---- Paths --------------------------------------------------------------------------

/** Join path segments with "/" (no leading/trailing slashes). */
export function joinPath(...parts) {
	return parts.map(part => String(part || '').replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
}

function parentOf(path) {
	const index = path.lastIndexOf('/');

	return index === -1 ? '' : path.slice(0, index);
}

/** Hash link for a folder in the browser (slashes kept readable). */
export function cdnHash(path) {
	return path ? `#/cdn?path=${encodeURIComponent(path).replace(/%2F/gi, '/')}` : '#/cdn';
}

function errorMessage(error) {
	return error && error.message ? error.message : String(error);
}

// ---- Upload queue -------------------------------------------------------------------

/**
 * One queue for the whole app. add([{ file, path, query, label, overwrite, maxBytes }]) uploads the
 * files one after another with lib upload() (raw body, streamed by the server), shows a progress bar
 * per file, and asks before replacing a file that exists (HTTP 409).
 * onIdle(fn) is called with the finished items each time the queue empties; it returns an unsubscribe function.
 */
function createUploadQueue() {
	const items = [];
	const idleListeners = new Set();
	let running = false;
	// "Replace all" / "Skip all" answers, valid until the queue empties
	let decisions = {};

	const summary = h('span', { class: 'muted' });
	const list = h('div');
	const clearButton = button('Clear finished', () => clearFinished(), 'small');
	const element = h('section', { class: 'card', hidden: true },
		h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '8px' } },
			h('h2', { style: { margin: 0 } }, 'Uploads'),
			h('div', { class: 'toolbar', style: { margin: 0 } }, summary, clearButton)),
		list);

	const onBeforeUnload = event => {
		event.preventDefault();
		event.returnValue = '';
	};

	function updateSummary() {
		const count = status => items.filter(item => item.status === status).length;
		const pending = count('queued') + count('uploading');
		const parts = [];

		if (pending) {
			parts.push(`${pending} remaining`);
		}

		for (const [status, label] of [['done', 'uploaded'], ['skipped', 'skipped'], ['error', 'failed']]) {
			if (count(status)) {
				parts.push(`${count(status)} ${label}`);
			}
		}

		summary.textContent = parts.join(' · ');
		clearButton.disabled = items.every(item => item.status === 'queued' || item.status === 'uploading');
		element.hidden = items.length === 0;
	}

	function renderRow(item) {
		const bar = h('div');
		const statusLine = h('div', { style: { minWidth: 0, fontSize: '12.5px' } });
		const remove = button('Remove', () => {
			items.splice(items.indexOf(item), 1);
			rowElement.remove();
			updateSummary();
		}, 'small');
		const rowElement = h('div', {
			style: {
				display: 'grid',
				gridTemplateColumns: 'minmax(0, 2fr) 80px minmax(100px, 1fr) minmax(0, 2fr) auto',
				gap: '10px',
				alignItems: 'center',
				padding: '6px 0',
				borderTop: '1px solid var(--border)'
			}
		},
		h('div', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: item.label }, mono(item.label)),
		h('span', { class: 'muted', style: { textAlign: 'right' } }, fmt.bytes(item.file.size)),
		h('div', { class: 'progress' }, bar),
		statusLine,
		h('div', { style: { minWidth: '64px', textAlign: 'right' } }, remove));

		return { element: rowElement, bar, statusLine, remove };
	}

	function setState(item, status, message = '', kind = null) {
		item.status = status;
		item.message = message;

		const labels = {
			queued: ['Queued', 'muted'],
			uploading: ['Uploading', 'info'],
			done: ['Done', 'ok'],
			skipped: ['Skipped', 'muted'],
			error: ['Failed', 'error']
		};
		const [label, badgeKind] = labels[status];

		mount(item.row.statusLine, badge(label, kind || badgeKind), message ? h('span', { class: 'muted' }, ' ', message) : null);
		item.row.remove.hidden = status !== 'queued';

		if (status === 'done') {
			item.row.bar.style.width = '100%';
		}

		if (status === 'error' || status === 'skipped') {
			item.row.bar.style.width = '0';
		}

		updateSummary();
	}

	function finish(item, result) {
		const outcome = describeUploadResult(result);

		item.result = result;
		setState(item, 'done', outcome.text, outcome.warning ? 'warn' : null);
	}

	function setProgress(item, fraction) {
		item.row.bar.style.width = `${Math.round(fraction * 100)}%`;
		mount(item.row.statusLine, badge('Uploading', 'info'), h('span', { class: 'muted' }, ' ',
			fraction >= 1 ? 'Saving…' : `${Math.round(fraction * 100)}%`));
	}

	/** Ask what to do with an existing file: replace | replace-all | skip | skip-all. */
	function askOverwrite(item) {
		return new Promise(resolve => {
			let answered = false;
			const answer = value => close => {
				answered = true;
				close();
				resolve(value);
			};

			modal({
				title: 'File already exists',
				content: [
					h('p', mono(item.label), ' already exists.'),
					h('p', { class: 'muted' }, 'Replace it with the file you are uploading?')
				],
				onClose: () => {
					if (!answered) {
						resolve('skip');
					}
				},
				actions: [
					{ label: 'Skip', onClick: answer('skip') },
					{ label: 'Skip all', onClick: answer('skip-all') },
					{ label: 'Replace all', onClick: answer('replace-all') },
					{ label: 'Replace', kind: 'primary', onClick: answer('replace') }
				]
			});
		});
	}

	async function uploadItem(item) {
		if (item.maxBytes && item.file.size > item.maxBytes) {
			setState(item, 'error', `Larger than the upload limit (${fmt.bytes(item.maxBytes)})`);
			return;
		}

		let overwrite = Boolean(item.overwrite) || Boolean(decisions.replaceAll);

		for (;;) {
			setState(item, 'uploading', 'Starting…');

			try {
				const result = await upload(item.path, item.file, {
					query: { ...(item.query || {}), overwrite: overwrite ? 1 : 0 },
					onProgress: fraction => setProgress(item, fraction)
				});

				finish(item, result);

				return;
			} catch (error) {
				if (error.status === 409 && !overwrite) {
					const choice = decisions.skipAll ? 'skip' : await askOverwrite(item);

					if (choice === 'replace' || choice === 'replace-all') {
						decisions.replaceAll = decisions.replaceAll || choice === 'replace-all';
						overwrite = true;
						continue;
					}

					decisions.skipAll = decisions.skipAll || choice === 'skip-all';
					setState(item, 'skipped', 'Already exists');

					return;
				}

				setState(item, 'error', errorMessage(error));

				return;
			}
		}
	}

	async function run() {
		if (running) {
			return;
		}

		running = true;
		window.addEventListener('beforeunload', onBeforeUnload);
		const finished = [];

		try {
			let item;

			while ((item = items.find(entry => entry.status === 'queued'))) {
				await uploadItem(item);
				finished.push(item);
			}
		} finally {
			running = false;
			decisions = {};
			window.removeEventListener('beforeunload', onBeforeUnload);
			updateSummary();

			for (const listener of [...idleListeners]) {
				try {
					listener(finished);
				} catch (error) {
					console.error(error);
				}
			}
		}
	}

	function clearFinished() {
		for (const item of [...items]) {
			if (item.status !== 'queued' && item.status !== 'uploading') {
				items.splice(items.indexOf(item), 1);
				item.row.element.remove();
			}
		}

		updateSummary();
	}

	return {
		element,

		add(entries) {
			for (const entry of entries) {
				const item = { ...entry, status: 'queued', message: '' };
				item.row = renderRow(item);
				items.push(item);
				list.append(item.row.element);
				setState(item, 'queued');
			}

			updateSummary();
			run();
		},

		onIdle(listener) {
			idleListeners.add(listener);

			return () => idleListeners.delete(listener);
		},

		get busy() {
			return running;
		}
	};
}

/** One-line summary of an upload response (ticket import, title database refresh). */
export function describeUploadResult(result) {
	if (!result) {
		return { text: '', warning: false };
	}

	const parts = [`${fmt.bytes(result.size)}${result.replaced ? ', replaced the old file' : ''}`];
	let warning = false;

	if (result.ticket) {
		const ticket = result.ticket;

		if (ticket.imported) {
			parts.push(`${ticket.kind === 'common' ? 'Common' : 'Personal'} ticket ${ticket.ticket_id} ${ticket.created ? 'added to' : 'already in'} the ticket library`);

			if (ticket.purchase) {
				parts.push(ticket.purchase.created ? 'purchase record created' : 'purchase record already exists');
			}
		} else {
			warning = true;
			parts.push(`ticket not imported: ${ticket.error}`);
		}

		if (ticket.warning) {
			warning = true;
			parts.push(ticket.warning);
		}
	}

	if (result.title) {
		if (result.title.error) {
			warning = true;
			parts.push(`title database not updated: ${result.title.error}`);
		} else {
			const version = result.title.version === null || result.title.version === undefined ? '' : ` (v${result.title.version})`;
			parts.push(result.title.created ? `added to the title database${version}` : result.title.updated ? `title database updated${version}` : 'title database up to date');
		}

		if (result.title.warning) {
			warning = true;
			parts.push(result.title.warning);
		}
	}

	return { text: parts.join(' · '), warning };
}

export const uploads = createUploadQueue();

// ---- Dropzone -----------------------------------------------------------------------

function readEntries(reader) {
	return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

/** Files under a dropped FileSystemEntry, with their path relative to the drop. */
async function walkEntry(entry, prefix, out) {
	if (entry.isFile) {
		const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
		out.push({ file, relativePath: `${prefix}${entry.name}` });
	} else if (entry.isDirectory) {
		const reader = entry.createReader();

		// readEntries() returns at most ~100 entries per call
		for (let batch = await readEntries(reader); batch.length; batch = await readEntries(reader)) {
			for (const child of batch) {
				await walkEntry(child, `${prefix}${entry.name}/`, out);
			}
		}
	}
}

/**
 * Drag-and-drop area with "choose files" (and optionally "choose a folder") buttons.
 * onFiles([{ file, relativePath }]) receives every file; folders are walked recursively
 * when `folders` is true (relativePath then includes the folder names).
 */
export function fileDropzone({ text, folders = false, onFiles }) {
	const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
	const folderInput = h('input', { type: 'file', multiple: true, hidden: true, webkitdirectory: folders ? true : null });

	const deliver = list => {
		const visible = list.filter(entry => !entry.relativePath.split('/').some(part => part.startsWith('.')));
		const hidden = list.length - visible.length;

		if (hidden) {
			toast(`Skipped ${hidden} hidden file${hidden === 1 ? '' : 's'} (names starting with a dot)`, 'info');
		}

		if (visible.length) {
			onFiles(visible);
		}
	};

	fileInput.addEventListener('change', () => {
		deliver([...fileInput.files].map(file => ({ file, relativePath: file.name })));
		fileInput.value = '';
	});

	folderInput.addEventListener('change', () => {
		deliver([...folderInput.files].map(file => ({ file, relativePath: file.webkitRelativePath || file.name })));
		folderInput.value = '';
	});

	const zone = h('div', { class: 'dropzone' },
		h('div', text),
		h('div', { style: { marginTop: '8px', display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' } },
			button('Choose files…', () => fileInput.click(), 'small'),
			folders ? button('Choose a folder…', () => folderInput.click(), 'small') : null),
		fileInput,
		folderInput);

	let depth = 0;

	zone.addEventListener('dragenter', event => {
		event.preventDefault();
		depth++;
		zone.classList.add('over');
	});

	zone.addEventListener('dragover', event => {
		event.preventDefault();
		event.dataTransfer.dropEffect = 'copy';
	});

	zone.addEventListener('dragleave', () => {
		depth = Math.max(0, depth - 1);

		if (!depth) {
			zone.classList.remove('over');
		}
	});

	zone.addEventListener('drop', event => {
		event.preventDefault();
		depth = 0;
		zone.classList.remove('over');

		// The DataTransfer is emptied once this handler returns: take the entries synchronously
		const items = [...(event.dataTransfer.items || [])];
		const entries = folders ? items.map(item => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null)).filter(Boolean) : [];
		const plainFiles = [...event.dataTransfer.files];

		if (!entries.length) {
			deliver(plainFiles.map(file => ({ file, relativePath: file.name })));
			return;
		}

		(async () => {
			const out = [];

			for (const entry of entries) {
				await walkEntry(entry, '', out);
			}

			deliver(out);
		})().catch(error => toast(`Could not read the dropped files: ${errorMessage(error)}`, 'error'));
	});

	return zone;
}

/**
 * Ask once about files that already exist. Resolves 'replace', 'skip' or null (cancel).
 */
export function confirmReplace(names) {
	return new Promise(resolve => {
		let answered = false;
		const answer = value => close => {
			answered = true;
			close();
			resolve(value);
		};
		const shown = names.slice(0, 12);

		modal({
			title: names.length === 1 ? 'File already exists' : `${names.length} files already exist`,
			content: [
				h('ul', { style: { margin: '0 0 12px', paddingLeft: '20px' } },
					shown.map(name => h('li', mono(name))),
					names.length > shown.length ? h('li', { class: 'muted' }, `…and ${names.length - shown.length} more`) : null),
				h('p', { class: 'muted' }, 'Replace the existing files, or upload only the new ones?')
			],
			onClose: () => {
				if (!answered) {
					resolve(null);
				}
			},
			actions: [
				{ label: 'Cancel', onClick: answer(null) },
				{ label: 'Skip existing', onClick: answer('skip') },
				{ label: 'Replace', kind: 'primary', onClick: answer('replace') }
			]
		});
	});
}

// ---- Verification panel ---------------------------------------------------------------

const STATUS_BADGES = {
	ok: ['OK', 'ok'],
	missing: ['Missing', 'error'],
	'size-mismatch': ['Size mismatch', 'warn']
};

export function fileStatusBadge(status) {
	const [label, kind] = STATUS_BADGES[status] || [status, 'muted'];

	return badge(label, kind);
}

/** "3 OK · 1 missing" badges for a verifyTitle() result. */
export function verificationSummary(verify) {
	const counts = { ok: 0, missing: 0, 'size-mismatch': 0 };

	for (const file of verify.files || []) {
		counts[file.status] = (counts[file.status] || 0) + 1;
	}

	if (!verify.tmd) {
		return h('span', badge('No readable title.tmd', 'warn'));
	}

	const complete = !counts.missing && !counts['size-mismatch'];

	return h('span', { style: { display: 'inline-flex', gap: '6px', flexWrap: 'wrap' } },
		badge(complete ? 'Complete' : 'Incomplete', complete ? 'ok' : 'error'),
		counts.ok ? badge(`${counts.ok} OK`, 'ok') : null,
		counts.missing ? badge(`${counts.missing} missing`, 'error') : null,
		counts['size-mismatch'] ? badge(`${counts['size-mismatch']} size mismatch`, 'warn') : null);
}

/** Table of the files a TMD expects (from verifyTitle()). */
export function verificationTable(verify, { directory, contents = [] } = {}) {
	const byFile = new Map();

	for (const content of contents) {
		byFile.set(`${content.file}.app`, content);
	}

	const flags = content => {
		if (!content) {
			return null;
		}

		return [
			content.encrypted ? 'encrypted' : null,
			content.hasH3 ? 'hashed (.h3)' : null,
			content.optional ? 'optional' : null
		].filter(Boolean).join(', ') || null;
	};

	return table([
		{ key: 'name', label: 'File', render: file => mono(file.name) },
		{ key: 'content', label: 'Content', render: file => {
			const content = byFile.get(file.name.toLowerCase());

			return content ? h('span', { class: 'muted' }, `#${content.index}`, flags(content) ? ` · ${flags(content)}` : '') : null;
		} },
		{ key: 'expectedSize', label: 'Expected', class: 'num', render: file => (file.expectedSize === null ? 'any' : fmt.bytes(file.expectedSize)) },
		{ key: 'actualSize', label: 'On disk', class: 'num', render: file => (file.actualSize === null ? '—' : fmt.bytes(file.actualSize)) },
		{ key: 'status', label: 'Status', render: file => fileStatusBadge(file.status) },
		{ key: 'actions', label: '', class: 'actions', render: file => (directory && file.actualSize !== null
			? button('Download', () => download('cdn/download', { path: joinPath(directory, file.name) }), 'small')
			: null) }
	], verify.files || [], { empty: verify.tmd ? 'The TMD lists no contents.' : 'Without a readable title.tmd the contents cannot be checked.' });
}

/** Definition-list rows describing a parsed TMD. */
export function tmdDetails(tmd) {
	return definitionList([
		['Title ID', mono(tmd.titleId)],
		['Title version', String(tmd.titleVersion)],
		['Contents', String(tmd.contentCount)],
		['Download size', `${fmt.bytes(tmd.rawSize)} (${fmt.number(tmd.rawSize)} bytes)`],
		['System version', mono(tmd.systemVersion)],
		['Title type', mono(`0x${Number(tmd.titleType).toString(16).padStart(8, '0')}`)],
		['Group ID', mono(`0x${Number(tmd.groupId).toString(16).padStart(4, '0')}`)],
		['Boot content', String(tmd.bootContent)],
		['Signature', `${tmd.signatureType} · ${tmd.issuer}`]
	]);
}

// ---- Page -------------------------------------------------------------------------------

let teardown = [];

function folderNotice(path) {
	if (path === '') {
		return h('div', { class: 'notice' },
			'This is the titles folder that the CDN serves at ', mono('/ccs/download/<title ID>/<file>'), '. ',
			'Each platform (', mono('wup'), ' Wii U, ', mono('ctr'), ' 3DS) has one folder per category (',
			mono('title'), ', ', mono('patch'), ', ', mono('aoc'), ', ', mono('demo'), ', ', mono('system'),
			') holding one folder per title ID with ', mono('title.tmd'), ', ', mono('cetk'), ', ', mono('<id>.app'), ' and ', mono('<id>.h3'), ' files.');
	}

	const parts = path.split('/');

	if (parts.length === 2 && ['wup', 'ctr'].includes(parts[0]) && ['title', 'patch', 'aoc', 'demo', 'system'].includes(parts[1])) {
		return h('div', { class: 'notice' },
			'Create one folder per title ID (16 hex digits) here, or drop a whole title folder onto the upload area. ',
			'Uploading a ', mono('title.tmd'), ' into a title folder adds the title to the title database; a ',
			mono('title.tik'), ' or ', mono('cetk'), ' is imported into the ticket library.');
	}

	return null;
}

function crumbs(path) {
	const parts = path ? path.split('/') : [];
	const nodes = [path ? h('a', { href: cdnHash('') }, 'titles') : h('strong', 'titles')];

	parts.forEach((part, index) => {
		nodes.push(h('span', { class: 'muted' }, '/'));
		nodes.push(index === parts.length - 1 ? h('strong', part) : h('a', { href: cdnHash(parts.slice(0, index + 1).join('/')) }, part));
	});

	return h('nav', { class: 'crumbs', 'aria-label': 'Folder' }, nodes);
}

function titlePanel(listing, refresh) {
	const title = listing.title;
	const heading = `Title ${title.titleId}`;

	if (title.misplaced) {
		return section(heading,
			h('div', { class: 'notice warn' },
				'The CDN looks for this title ID in ', mono(title.expectedDirectory), ' (its category is ', mono(title.expectedCategory),
				'), so consoles cannot download the files in this folder.'),
			button(`Move to ${title.expectedDirectory}`, async () => {
				const moved = await act(api.post('cdn/rename', { from: listing.path, to: title.expectedDirectory }), 'Folder moved');

				if (moved) {
					navigate(cdnHash(moved.to));
				}
			}, 'primary'));
	}

	if (!title.served) {
		return section(heading,
			h('div', { class: 'notice warn' },
				'Another folder with the same title ID (', h('a', { href: cdnHash(title.servedDirectory) }, title.servedDirectory),
				') is served for this title; this one is ignored. Merge the two folders.'));
	}

	const record = title.record
		? h('a', { href: `#/titles/${title.record.id}` }, title.record.name || 'Open in Titles')
		: button('Add to title database', async () => {
			const created = await act(api.post('titles', { title_id: title.titleId, platform: title.platform }), 'Title added');

			if (created) {
				refresh();
			}
		}, 'small');

	return section(heading,
		h('div', { class: 'grid' },
			definitionList([
				['Platform', platformBadge(title.platform)],
				['Category', title.category],
				['Title database', record],
				['Files', verificationSummary(title)],
				['Ticket (title.tik)', title.hasTicket ? badge('Present', 'ok') : badge('None', 'muted')],
				['Common ticket (cetk)', title.hasCetk ? badge('Present', 'ok') : badge('None', 'muted')]
			]),
			title.tmd ? tmdDetails(title.tmd) : h('div', { class: 'notice warn' }, 'No readable title.tmd in this folder: upload one to check the contents.')),
		h('h3', 'Contents'),
		verificationTable(title, { directory: listing.path }),
		title.extra && title.extra.length
			? h('p', { class: 'muted', style: { marginTop: '10px' } }, 'Not referenced by the TMD: ', title.extra.map((name, index) => [index ? ', ' : '', mono(name)]))
			: null);
}

async function renameEntry(entry) {
	const parent = parentOf(entry.path);

	await formDialog({
		title: `Rename ${entry.type === 'dir' ? 'folder' : 'file'}`,
		fields: [{
			name: 'name',
			label: 'New name',
			value: entry.name,
			required: true,
			mono: true,
			help: 'A path containing "/" (for example wup/patch/0005000E10101A00) moves it, relative to the titles folder.'
		}],
		submitLabel: 'Rename',
		onSubmit: async values => {
			const name = String(values.name || '').trim();

			if (!name) {
				throw new Error('Enter a name');
			}

			const to = name.includes('/') ? joinPath(name) : joinPath(parent, name);
			await api.post('cdn/rename', { from: entry.path, to });
			toast(`Renamed to ${to}`);
		}
	});
}

async function deleteEntry(entry) {
	const isDir = entry.type === 'dir';
	const confirmed = await confirmDialog(
		isDir ? `Delete the folder ${entry.path} and everything in it? This cannot be undone.` : `Delete ${entry.path}? This cannot be undone.`,
		{ title: isDir ? 'Delete folder' : 'Delete file', confirmLabel: 'Delete', danger: true });

	if (!confirmed) {
		return false;
	}

	return Boolean(await act(api.del('cdn/file', { path: entry.path, recursive: isDir ? 1 : 0 }), 'Deleted'));
}

function listingTable(listing, refresh) {
	const rows = [];

	if (listing.parent !== null) {
		rows.push({ name: '..', path: listing.parent, type: 'dir', up: true });
	}

	rows.push(...listing.entries);

	const nameCell = entry => {
		if (entry.up) {
			return h('a', { href: cdnHash(entry.path) }, '↑ Parent folder');
		}

		const label = entry.type === 'dir'
			? h('a', { href: cdnHash(entry.path) }, mono(`${entry.name}/`))
			: mono(entry.name);

		return h('span', { style: { display: 'inline-flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
			label,
			entry.title ? h('a', { href: `#/titles/${entry.title.id}`, class: 'muted' }, entry.title.name || 'title database') : null,
			entry.temporary ? badge('incomplete upload', 'warn') : null,
			entry.broken ? badge('broken link', 'error') : entry.link ? badge('link', 'muted') : null);
	};

	return table([
		{ key: 'name', label: 'Name', render: nameCell },
		{ key: 'size', label: 'Size', class: 'num', render: entry => (entry.type === 'file' ? fmt.bytes(entry.size) : h('span')) },
		{ key: 'modified', label: 'Modified', render: entry => (entry.up ? h('span') : h('span', { title: fmt.date(entry.modified) }, fmt.ago(entry.modified))) },
		{ key: 'actions', label: '', class: 'actions', render: entry => {
			if (entry.up) {
				return h('span');
			}

			return h('span', null,
				entry.type === 'file' && !entry.broken ? button('Download', () => download('cdn/download', { path: entry.path }), 'small') : null,
				entry.protected ? null : button('Rename', async () => {
					await renameEntry(entry);
					refresh();
				}, 'small'),
				entry.protected ? null : button('Delete', async () => {
					if (await deleteEntry(entry)) {
						refresh();
					}
				}, 'small'));
		} }
	], rows, {
		empty: 'This folder is empty.',
		onRowClick: entry => {
			if (entry.type === 'dir') {
				navigate(cdnHash(entry.path));
			}
		}
	});
}

function folderStats(listing) {
	if (!listing.entries.length) {
		return h('p', { class: 'muted', style: { margin: '0 0 8px' } }, 'This folder is empty.');
	}

	const dirs = listing.entries.filter(entry => entry.type === 'dir').length;
	const files = listing.entries.filter(entry => entry.type === 'file');
	const total = files.reduce((sum, entry) => sum + (entry.size || 0), 0);

	return h('p', { class: 'muted', style: { margin: '0 0 8px' } },
		`${dirs} folder${dirs === 1 ? '' : 's'}, ${files.length} file${files.length === 1 ? '' : 's'}`,
		files.length ? ` · ${fmt.bytes(total)}` : '');
}

export default {
	id: 'cdn',
	title: 'Raw CDN',
	group: 'Content',
	order: 25,

	async render(root, route) {
		const path = joinPath(route.query.get('path') || '');
		const body = h('div', loading());
		let listing = null;

		const refresh = async () => {
			try {
				listing = await api.get('cdn/list', { path });
			} catch (error) {
				listing = null;
				mount(body, errorBox(error), h('p', { style: { marginTop: '12px' } },
					path ? h('a', { href: cdnHash(parentOf(path)) }, '↑ Back to the parent folder') : null));
				return;
			}

			mount(body,
				folderNotice(listing.path),
				listing.title ? titlePanel(listing, refresh) : null,
				section(null, folderStats(listing), listingTable(listing, refresh)));
		};

		const queueFiles = async files => {
			const maxBytes = listing ? listing.maxUploadBytes : 0;
			// Files dropped straight into this folder can be checked against the listing up front
			const existing = new Set(listing ? listing.entries.filter(entry => entry.type === 'file').map(entry => entry.name) : []);
			const clashes = files.filter(entry => !entry.relativePath.includes('/') && existing.has(entry.relativePath)).map(entry => entry.relativePath);
			let overwriteKnown = false;
			let selected = files;

			if (clashes.length) {
				const choice = await confirmReplace(clashes);

				if (!choice) {
					return;
				}

				overwriteKnown = choice === 'replace';

				if (choice === 'skip') {
					selected = files.filter(entry => !clashes.includes(entry.relativePath));
				}
			}

			uploads.add(selected.map(entry => {
				const target = joinPath(path, entry.relativePath);

				return {
					file: entry.file,
					path: 'cdn/file',
					query: { path: target },
					label: target,
					maxBytes,
					overwrite: overwriteKnown && clashes.includes(entry.relativePath)
				};
			}));
		};

		const newFolder = () => formDialog({
			title: 'New folder',
			fields: [{
				name: 'name',
				label: 'Folder name',
				required: true,
				mono: true,
				help: /^(wup|ctr)\/(title|patch|aoc|demo|system)$/.test(path) ? 'Title folders are named after the title ID (16 hex digits).' : null
			}],
			submitLabel: 'Create',
			onSubmit: async values => {
				const name = String(values.name || '').trim();

				if (!name) {
					throw new Error('Enter a name');
				}

				const created = await api.post('cdn/mkdir', { path: joinPath(path, name) });
				toast(`Created ${created.path}`);
				navigate(cdnHash(created.path));
			}
		});

		mount(root,
			pageHeader('Raw CDN',
				button('New folder', newFolder),
				button('Refresh', () => refresh())),
			h('div', { style: { marginBottom: '14px' } }, crumbs(path)),
			fileDropzone({
				text: `Drop files or folders here to upload them into /${path}`,
				folders: true,
				onFiles: files => queueFiles(files)
			}),
			uploads.element,
			body);

		// Show new files when uploads into this folder (or below it) finish
		teardown.push(uploads.onIdle(finished => {
			if (finished.some(item => item.status === 'done' && item.query && (item.query.path === path || item.query.path.startsWith(`${path}/`) || !path))) {
				refresh();
			}
		}));

		await refresh();
	},

	destroy() {
		for (const stop of teardown) {
			stop();
		}

		teardown = [];
	}
};
