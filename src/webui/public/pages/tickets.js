// Ticket library: the ticket files the server sends to consoles, exactly as the
// operator supplied them (personal tickets from their own consoles, common
// tickets / cetk from Nintendo's CDN), plus the certificate chains sent with them.

import { signatureBadge } from '../signature.js';
import {
	api, h, mount, pageHeader, section, table, button, badge, formDialog, confirmDialog, toast, act, fmt, mono,
	platformBadge, PLATFORM_OPTIONS, searchBox, pager, upload, download, definitionList, loading, errorBox, modal, emptyState
} from '../lib.js';
import { editPurchase, issueCommonTickets } from './purchases.js';

const PAGE_SIZE = 50;
const MAX_FILE_SIZE = 1024 * 1024;
// Combined ticket files (a console's ticket store, as NUSspli uses) can hold many tickets
const MAX_BUNDLE_SIZE = 64 * 1024 * 1024;
// Files worth sending when a whole folder is chosen
const TICKET_FILE_NAME = /(\.tik|^cetk|\.cetk|\.zip)$/i;
const PLATFORM_NAMES = { wup: 'Wii U', ctr: '3DS' };
const SORT_OPTIONS = [
	{ value: '', label: 'Newest first' },
	{ value: 'title', label: 'Title' },
	{ value: 'ticket', label: 'Ticket ID' },
	{ value: 'console', label: 'Console ID' }
];
const RESULT_BADGES = {
	queued: ['Waiting', 'muted'],
	uploading: ['Uploading…', 'info'],
	imported: ['Imported', 'ok'],
	duplicate: ['Already in library', 'muted'],
	error: ['Error', 'error']
};

function selectBox(options, value, onChange, attrs = {}) {
	const select = h('select', { ...attrs, onChange: () => onChange(select.value) },
		options.map(option => h('option', { value: option.value, selected: String(option.value) === String(value || '') }, option.label)));

	return select;
}

function small(text) {
	return h('div', { class: 'muted', style: { fontSize: '12px' } }, text);
}

/** Open the browser's file chooser. Resolves with the chosen files (never resolves on cancel). */
function pickFiles({ multiple = false, accept, directory = false } = {}) {
	return new Promise(resolve => {
		const input = h('input', { type: 'file', multiple, accept, hidden: true, webkitdirectory: directory });

		input.addEventListener('change', () => {
			const files = [...input.files];
			input.remove();

			if (files.length) {
				resolve(files);
			}
		});
		input.addEventListener('cancel', () => input.remove());
		document.body.append(input);
		input.click();
	});
}

function kindBadge(kind) {
	return kind === 'personal'
		? h('span', { title: 'Issued to one console (works only on it)' }, badge('personal', 'info'))
		: h('span', { title: 'Console ID 0: a common ticket, as published on the CDN (cetk)' }, badge('common', 'muted'));
}

function purchaseCell(ticket) {
	const purchase = ticket.purchase;

	if (!purchase) {
		return ticket.kind === 'personal'
			? h('span', { title: 'Personal tickets are only served through their purchase record' }, badge('No record', 'warn'))
			: h('span', { class: 'muted', title: 'Common tickets work without records; issue one per console to list it as owned' }, '—');
	}

	if (ticket.kind === 'common' && ticket.purchase_count > 1) {
		return h('a', { href: `#/purchases?title_id=${ticket.title_id}` }, `${fmt.number(ticket.purchase_count)} records`);
	}

	return [
		h('a', { href: `#/purchases/${purchase.id}`, title: 'Open the purchase record' },
			badge(purchase.status, purchase.status === 'active' ? 'ok' : purchase.status === 'revoked' ? 'error' : 'muted')),
		' ',
		purchase.device_id ? mono(purchase.device_id) : badge('Unassigned', 'warn'),
		purchase.console_mismatch ? [' ', h('span', { title: 'The record belongs to a device with a different console ID' }, badge('Console mismatch', 'warn'))] : null,
		!purchase.serves ? small('Another file with this ticket ID is served for the record') : null
	];
}

export default {
	id: 'tickets',
	title: 'Ticket library',
	group: 'Tickets & accounts',
	order: 32,

	async render(root, route) {
		const query = route.query;
		const state = {
			filters: {
				q: query.get('q') || '',
				platform: query.get('platform') || '',
				kind: query.get('kind') || '',
				purchase: query.get('purchase') || '',
				sort: query.get('sort') || ''
			},
			offset: Math.max(0, Number(query.get('offset')) || 0),
			uploadPlatform: '',
			results: []
		};

		const statsHost = h('div');
		const tableHost = h('div');
		const pagerHost = h('div');
		const resultsHost = h('div');
		const certsHost = h('div', { class: 'grid' });

		function filterQuery() {
			return Object.fromEntries(Object.entries(state.filters).filter(([, value]) => value));
		}

		function syncUrl() {
			const params = new URLSearchParams(filterQuery());

			if (state.offset) {
				params.set('offset', state.offset);
			}

			const text = params.toString();
			history.replaceState(null, '', `#/tickets${text ? `?${text}` : ''}`);
		}

		// ---- Stats -----------------------------------------------------------------------

		async function loadStats() {
			try {
				const stats = await api.get('tickets/stats');
				const tile = (label, value, apply, color) => h('div', {
					class: 'stat',
					style: apply ? { cursor: 'pointer' } : null,
					onClick: apply || null
				}, h('div', { class: 'value', style: color && value ? { color: `var(--${color})` } : null }, fmt.number(value)), h('div', { class: 'label' }, label));
				const only = changes => () => {
					state.filters = { ...state.filters, platform: '', kind: '', purchase: '', ...changes };
					rebuildLibrary();
				};

				mount(statsHost, h('div', { class: 'stats' },
					tile('Tickets', stats.total, only({})),
					tile('Personal', stats.personal, only({ kind: 'personal' })),
					tile('Common (cetk)', stats.common, only({ kind: 'common' })),
					tile('Wii U', stats.wup, only({ platform: 'wup' })),
					tile('3DS', stats.ctr, only({ platform: 'ctr' })),
					tile('Personal without record', stats.personal_without_purchase, only({ kind: 'personal', purchase: 'without' }), 'warn')));
			} catch (error) {
				mount(statsHost, errorBox(error));
			}
		}

		// ---- Upload ----------------------------------------------------------------------

		function renderResults() {
			if (!state.results.length) {
				mount(resultsHost);
				return;
			}

			const done = state.results.filter(result => !['queued', 'uploading'].includes(result.status)).length;

			mount(resultsHost,
				h('div', { class: 'toolbar' },
					h('strong', `${done} of ${state.results.length} result(s)`),
					done === state.results.length ? button('Clear results', () => {
						state.results = [];
						renderResults();
					}, 'small') : null),
				table([
					{ key: 'name', label: 'File', render: result => [h('div', result.file.name), small(fmt.bytes(result.file.size))] },
					{
						key: 'status', label: 'Result', render: result => {
							const [text, kind] = RESULT_BADGES[result.status];

							return [badge(text, kind), result.message ? small(result.message) : null];
						}
					},
					{
						key: 'ticket', label: 'Ticket', render: result => result.ticket ? [
							mono(result.ticket.ticket_id), ' ', kindBadge(result.ticket.kind),
							small([result.ticket.title_name, result.ticket.title_id, PLATFORM_NAMES[result.ticket.platform]].filter(Boolean).join(' · '))
						] : null
					},
					{
						key: 'purchase', label: 'Purchase record', render: result => {
							if (!result.ticket) {
								return null;
							}

							if (!result.purchase) {
								return result.ticket.kind === 'common'
									? h('span', { class: 'muted' }, 'Not needed (common ticket)')
									: h('span', { class: 'muted' }, 'Not created (automatic records are off in Settings)');
							}

							return [
								h('a', { href: `#/purchases/${result.purchase.id}` }, result.purchaseCreated ? `Created #${result.purchase.id}` : `Existing #${result.purchase.id}`),
								small(result.purchase.device_id
									? `Assigned to ${result.purchase.device_id} (account ${result.purchase.account_id || '—'})`
									: 'Unassigned: no device with this console ID yet')
							];
						}
					},
					{
						key: 'certificates', label: 'Certificates in file', render: result => {
							if (!result.certificates || !result.certificates.length) {
								return null;
							}

							return [
								small(result.certificates.map(cert => cert.name).join(', ')),
								result.certificatesMatch === false
									? button(`Use for ${PLATFORM_NAMES[result.ticket.platform]}`, () => replaceCerts(result.ticket.platform, result.file), 'small', {
										title: 'Replace the configured certificate chain with the one in this file'
									})
									: small('Same as the configured chain')
							];
						}
					}
				], state.results));
		}

		async function uploadFiles(files) {
			const batch = files.map(file => ({ file, status: 'queued' }));
			state.results = [...batch, ...state.results.filter(result => !['queued', 'uploading'].includes(result.status))];
			renderResults();

			let imported = 0;
			let failed = 0;

			for (const result of batch) {
				if (result.file.size > MAX_BUNDLE_SIZE) {
					Object.assign(result, { status: 'error', message: 'Larger than 64 MiB: split it into smaller files' });
					failed++;
					renderResults();
					continue;
				}

				result.status = 'uploading';
				renderResults();

				try {
					// One file may hold several tickets (cetk, or a combined ticket-store file as NUSspli uses)
					const response = await upload('tickets/import', result.file, {
						method: 'POST',
						query: { platform: state.uploadPlatform || undefined }
					});
					const count = response.results.length;
					const rows = response.results.map((entry, index) => ({
						file: result.file,
						status: entry.error ? 'error' : entry.created ? 'imported' : 'duplicate',
						message: [
							entry.file ? `In ${entry.file}` : null,
							count > 1 ? `ticket ${index + 1} of ${count}${entry.file ? '' : ` (offset 0x${entry.offset.toString(16).toUpperCase()})`}` : null,
							entry.error
						].filter(Boolean).join(', ') || null,
						ticket: entry.ticket,
						purchase: entry.purchase,
						purchaseCreated: entry.purchase_created,
						certificates: index === count - 1 ? response.certificates : [],
						certificatesMatch: index === count - 1 ? response.certificates_match : null
					}));

					for (const error of response.errors) {
						rows.push({ file: result.file, status: 'error', message: `${error.file ? `${error.file}: ` : ''}at offset 0x${error.offset.toString(16).toUpperCase()}: ${error.error}` });
					}

					imported += response.imported;
					failed += rows.filter(row => row.status === 'error').length;
					// A newer batch may have dropped this entry from the list: then show its rows first
					const position = state.results.indexOf(result);

					if (position === -1) {
						state.results.unshift(...rows);
					} else {
						state.results.splice(position, 1, ...rows);
					}
				} catch (error) {
					Object.assign(result, { status: 'error', message: error.message });
					failed++;
				}

				renderResults();
			}

			toast(`${imported} ticket(s) imported${failed ? `, ${failed} problem(s)` : ''}`, failed ? 'error' : 'ok');
			await Promise.all([loadStats(), loadTickets()]);
		}

		/** Import every ticket file in a chosen folder (e.g. a dumped Wii U ticket store or NUSspli packages). */
		async function uploadFolder() {
			const files = (await pickFiles({ multiple: true, directory: true })).filter(file => TICKET_FILE_NAME.test(file.name));

			if (!files.length) {
				toast('No .tik or cetk files in that folder', 'error');
				return;
			}

			await uploadFiles(files);
		}

		function uploadSection() {
			const dropzone = h('div', {
				class: 'dropzone',
				role: 'button',
				tabindex: '0',
				style: { cursor: 'pointer' },
				onClick: () => pickFiles({ multiple: true }).then(uploadFiles),
				onKeydown: event => {
					if (event.key === 'Enter' || event.key === ' ') {
						event.preventDefault();
						pickFiles({ multiple: true }).then(uploadFiles);
					}
				}
			},
				h('strong', 'Drop ticket files here'),
				h('div', 'title.tik, cetk, combined ticket files that hold many tickets (the Wii U ticket store NUSspli uses), or a .zip full of ticket files. Several at once. Click to choose files.'));

			dropzone.addEventListener('dragover', event => {
				event.preventDefault();
				dropzone.classList.add('over');
			});
			dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'));
			dropzone.addEventListener('drop', event => {
				event.preventDefault();
				dropzone.classList.remove('over');

				const files = [...(event.dataTransfer ? event.dataTransfer.files : [])];

				if (files.length) {
					uploadFiles(files);
				}
			});

			return section('Add tickets',
				h('p', { class: 'muted' }, 'Personal tickets (dumped from your own consoles) get a purchase record automatically and are assigned to the console they were issued to. Common tickets can be issued to any number of consoles, one record each. Certificates appended to a file (as in cetk) are not stored with the ticket; the chain below is sent instead.'),
				h('div', { class: 'toolbar' },
					h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, 'Platform',
						selectBox([{ value: '', label: 'Detect from the title ID' }, ...PLATFORM_OPTIONS], state.uploadPlatform, value => {
							state.uploadPlatform = value;
						}))),
				dropzone,
				resultsHost);
		}

		// ---- Library table ---------------------------------------------------------------

		let ticketsRequest = 0;

		function showTicketsPage(result) {
			mount(tableHost, table([
				{ key: 'nintendo_signature', label: 'Nintendo signature', render: ticket => signatureBadge(ticket.nintendo_signature) },
				{ key: 'ticket_id', label: 'Ticket ID', render: ticket => [mono(ticket.ticket_id), small(ticket.ticket_id_hex)] },
				{
					key: 'title_id', label: 'Title', render: ticket => [
						ticket.title_name ? h('div', ticket.title_name) : null,
						h('div', mono(ticket.title_id), ' ', platformBadge(ticket.platform))
					]
				},
				{ key: 'kind', label: 'Kind', render: ticket => kindBadge(ticket.kind) },
				{ key: 'console_id', label: 'Console ID', render: ticket => ticket.kind === 'personal' ? mono(ticket.console_id) : null },
				{ key: 'title_version', label: 'Version', class: 'num', render: ticket => ticket.title_version === null ? null : `v${ticket.title_version}` },
				{ key: 'purchase', label: 'Purchase record', render: purchaseCell },
				{ key: 'created_at', label: 'Added', render: ticket => [h('div', { title: fmt.date(ticket.created_at) }, new Date(ticket.created_at).toLocaleDateString()), small(ticket.source || '')] },
				{
					key: 'actions', label: '', class: 'actions', render: ticket => [
						button('Download', () => download(`tickets/${ticket.id}/download`), 'small'),
						button('Delete', () => deleteTicket(ticket), 'small danger')
					]
				}
			], result.items, {
				empty: Object.keys(filterQuery()).length ? 'No tickets match these filters.' : 'The ticket library is empty. Upload ticket files above or import them from the titles folder.',
				onRowClick: ticket => showDetail(ticket.id)
			}));

			mount(pagerHost, pager({
				total: result.total,
				limit: PAGE_SIZE,
				offset: state.offset,
				onChange: offset => {
					state.offset = offset;
					syncUrl();
					loadTickets();
				}
			}));
		}

		async function loadTickets() {
			const request = ++ticketsRequest;
			mount(tableHost, loading());
			mount(pagerHost);

			try {
				const result = await api.get('tickets', { ...filterQuery(), limit: PAGE_SIZE, offset: state.offset });

				if (request === ticketsRequest) {
					showTicketsPage(result);
				}
			} catch (error) {
				if (request === ticketsRequest) {
					mount(tableHost, errorBox(error));
				}
			}
		}

		function reload() {
			state.offset = 0;
			syncUrl();
			loadTickets();
		}

		const libraryToolbar = h('div', { class: 'toolbar' });

		function rebuildLibrary() {
			mount(libraryToolbar,
				searchBox('Ticket ID, title, console ID, hash…', state.filters.q, q => {
					state.filters.q = q;
					reload();
				}),
				selectBox([{ value: '', label: 'All platforms' }, ...PLATFORM_OPTIONS], state.filters.platform, value => {
					state.filters.platform = value;
					reload();
				}, { 'aria-label': 'Platform' }),
				selectBox([{ value: '', label: 'Personal and common' }, { value: 'personal', label: 'Personal' }, { value: 'common', label: 'Common (cetk)' }], state.filters.kind, value => {
					state.filters.kind = value;
					reload();
				}, { 'aria-label': 'Kind' }),
				selectBox([{ value: '', label: 'With or without record' }, { value: 'with', label: 'Has a purchase record' }, { value: 'without', label: 'No purchase record' }], state.filters.purchase, value => {
					state.filters.purchase = value;
					reload();
				}, { 'aria-label': 'Purchase record' }),
				selectBox(SORT_OPTIONS, state.filters.sort, value => {
					state.filters.sort = value;
					reload();
				}, { 'aria-label': 'Sort' }));
			reload();
		}

		// ---- Single ticket ---------------------------------------------------------------

		async function deleteTicket(ticket) {
			const ok = await confirmDialog(
				`Delete ticket ${ticket.ticket_id} (${ticket.title_name || ticket.title_id}) from the library? `
				+ 'Its purchase record stays, but consoles cannot download the ticket until you upload the file again.',
				{ title: 'Delete ticket', danger: true, confirmLabel: 'Delete' });

			if (ok && await act(api.del(`tickets/${ticket.id}`), 'Ticket deleted')) {
				await Promise.all([loadStats(), loadTickets()]);
			}
		}

		async function editNotes(ticket) {
			const saved = await formDialog({
				title: `Notes for ticket ${ticket.ticket_id}`,
				values: { notes: ticket.notes || '' },
				fields: [{ name: 'notes', label: 'Notes', type: 'textarea', rows: 4 }],
				onSubmit: values => api.put(`tickets/${ticket.id}`, { notes: values.notes })
			});

			if (saved) {
				toast('Notes saved');
				await loadTickets();
			}

			return saved;
		}

		async function showDetail(id) {
			const ticket = await act(api.get(`tickets/${id}`));

			if (!ticket) {
				return;
			}

			const parsed = ticket.parsed || {};
			const owner = ticket.console_device;

			// Links leave the page, so they close the dialog (modals live outside the page root)
			let dialog = null;
			const closeDialog = () => dialog && dialog.close();

			const linked = ticket.purchases.length ? table([
				{ key: 'id', label: 'Record', render: purchase => h('a', { href: `#/purchases/${purchase.id}`, onClick: closeDialog }, `#${purchase.id}`) },
				{ key: 'tiv', label: 'TIV', render: purchase => mono(`${purchase.ticket_id}.${purchase.tiv_version}`) },
				{ key: 'status', label: 'Status', render: purchase => badge(purchase.status, purchase.status === 'active' ? 'ok' : purchase.status === 'revoked' ? 'error' : 'muted') },
				{ key: 'device_id', label: 'Device', render: purchase => purchase.device_id ? [mono(purchase.device_id), small(`Account ${purchase.account_id || '—'}`)] : badge('Unassigned', 'warn') },
				{ key: 'ticket_ref', label: 'File', render: purchase => purchase.ticket_ref === ticket.id ? 'Linked to this file' : purchase.ticket_ref ? `Linked to file #${purchase.ticket_ref}` : 'Matched by ticket ID' }
			], ticket.purchases) : emptyState(ticket.kind === 'personal'
				? 'No purchase record. Create one so the console sees this ticket in its ticket list.'
				: 'No records yet. A common ticket works on any console: issue a record to each console that should own the title.');

			dialog = modal({
				title: `Ticket ${ticket.ticket_id}`,
				wide: true,
				content: [
					parsed.error ? h('div', { class: 'error-box' }, `The stored file could not be parsed: ${parsed.error}`) : null,
					definitionList([
						['Ticket ID', [mono(ticket.ticket_id), h('span', { class: 'muted' }, ` (hex ${ticket.ticket_id_hex})`)]],
						['Title', [ticket.title_name ? `${ticket.title_name} ` : '', mono(ticket.title_id), ' ', platformBadge(ticket.platform)]],
						['Title version', ticket.title_version === null ? null : `v${ticket.title_version}`],
						['Kind', kindBadge(ticket.kind)],
						ticket.kind === 'personal' ? ['Console ID', [mono(ticket.console_id), ' ', owner
							? h('span', { class: 'muted' }, `matches device ${owner.device_id} (account ${owner.account_id || '—'})`)
							: h('span', { class: 'muted' }, 'no device with this console ID has contacted the server yet')]] : null,
						['eShop account ID', parsed.accountId ? mono(parsed.accountId) : null],
						['Issuer', parsed.issuer ? mono(parsed.issuer) : null],
						['Nintendo signature', [signatureBadge(ticket.nintendo_signature), ' Advisory only. Delivery is unchanged.']],
						['Signature algorithm', parsed.signatureType],
						// Strings: definitionList()/h() drop a bare numeric 0
						['Format version', parsed.formatVersion === undefined ? null : String(parsed.formatVersion)],
						['CRL versions', parsed.caCrlVersion !== undefined ? `CA ${parsed.caCrlVersion}, signer ${parsed.signerCrlVersion}` : null],
						['License type', parsed.licenseType === undefined ? null : String(parsed.licenseType)],
						['Common key index', parsed.commonKeyIndex === undefined ? null : String(parsed.commonKeyIndex)],
						['Size', `${fmt.bytes(ticket.size)} (${ticket.size} bytes)`],
						['SHA-256', mono(ticket.sha256)],
						['Source', ticket.source],
						['Notes', ticket.notes ? h('div', { style: { whiteSpace: 'pre-wrap' } }, ticket.notes) : null],
						['Added', fmt.date(ticket.created_at)]
					]),
					h('h3', 'Purchase records'),
					linked
				],
				actions: [
					{
						label: 'Delete', kind: 'danger', onClick: close => {
							close();
							deleteTicket(ticket);
						}
					},
					{
						label: 'Edit notes', onClick: async close => {
							close();
							await editNotes(ticket);
						}
					},
					ticket.kind === 'common' ? {
						label: 'Issue to consoles…', onClick: async close => {
							close();

							if (await issueCommonTickets({ ticket_refs: [ticket.id], label: `Ticket ${ticket.ticket_id} for ${ticket.title_name || ticket.title_id}` })) {
								await Promise.all([loadStats(), loadTickets()]);
							}
						}
					} : null,
					ticket.kind === 'personal' && !ticket.purchases.length ? {
						label: 'Create purchase record', onClick: async close => {
							close();
							const saved = await editPurchase(null, {
								ticket_id: ticket.ticket_id,
								title_id: ticket.title_id,
								platform: ticket.platform,
								ticket_ref: ticket.id,
								device: owner ? owner.device_id : ''
							});

							if (saved) {
								await Promise.all([loadStats(), loadTickets()]);
							}
						}
					} : null,
					{ label: 'Download', kind: 'primary', onClick: () => download(`tickets/${ticket.id}/download`) }
				].filter(Boolean)
			});

			return dialog;
		}

		// --- NEW: Editable Ticket Data Form (for manual overrides) -----------------
		/** Open a form where an operator can override any of the parsed ticket metadata. */
		async function editTicketData(ticket) {
			const owner = ticket.console_device;
			const defaults = {
				title_id: parsed.titleId,
				platform: parsed.platform,
				kind: 'personal',          // default for personal tickets (common can be set too)
				version: String(parsed.formatVersion ?? 1),
				issuer: parsed.issuer,
				crl_version: parsed.caCrlVersion !== undefined ? `CA ${parsed.caCrlVersion}, signer ${parsed.signerCrlVersion}` : null,
				license_type: String(parsed.licenseType ?? 'PERMANENT'),
				common_key_index: parsed.commonKeyIndex === undefined ? '' : String(parsed.commonKeyIndex),
				console_id: owner ? String(owner.consoleId) : '',   // only meaningful for personal
			};
			const saved = await formDialog({
				title: `Edit ticket ${ticket.ticket_id}`,
				values: defaults,
				fields: [
					{ name: 'title_id', label: 'Title ID', type: 'text' },
					{ name: 'platform', label: 'Platform (wup / ctr)', type: 'select', options: PLATFORM_OPTIONS },
					{
						name: 'kind', label: 'Kind', type: 'radio-group', choices: [
							{ value: 'personal', label: 'Personal' },
							{ value: 'common', label: 'Common (cetk)' }
						]
					},
					{ name: 'version', label: 'Format version', type: 'text' },
					{ name: 'issuer', label: 'Issuer', type: 'text' },
					{ name: 'crl_version', label: 'CRL versions', type: 'text' },
					{
						name: 'license_type', label: 'License type', type: 'select', options: [
							{ value: 'PERMANENT', label: 'PERMANENT' },
							{ value: 'TIME_LIMITED', label: 'TIME LIMITED' }
						]
					},
					{ name: 'common_key_index', label: 'Common key index', type: 'text' },
					owner ? { name: 'console_id', label: 'Console ID (personal only)', type: 'text' } : null,
				].filter(Boolean),
				onSubmit: async values => api.put(`tickets/${ticket.id}`, values)
			});
			if (saved) {
				toast('Ticket data updated');
				await Promise.all([loadStats(), loadTickets()]);
				// Re‑open the detail view with fresh data.
				showDetail(ticket.id);
			}
		}
		// Wire it in: add an "Edit" button to each ticket row (or inside the detail dialog).
		function actionsCell(ticket) {
			return [
				button('Download', () => download(`tickets/${ticket.id}/download`), 'small'),
				button('Delete', () => deleteTicket(ticket), 'small danger'),
				// NEW: manual override of parsed fields
				button('Edit data…', async () => await editTicketData(ticket), 'primary')
			];
		}
		// Replace the old `actions` column definition with this new one, e.g.:
		/*
		{ key: 'actions', label: '', class: 'actions', render: actionsCell }
		*/

		// ---- Titles folder ---------------------------------------------------------------

		async function scanFolder() {
			const result = await act(api.post('tickets/scan'));

			if (!result) {
				return;
			}

			toast(`Titles folder: ${result.imported} new ticket(s), ${result.existing} already in the library, `
				+ `${result.purchases_created} purchase record(s) created${result.failed.length ? `, ${result.failed.length} failed` : ''}`,
				result.failed.length ? 'error' : 'ok');

			if (result.failed.length) {
				modal({
					title: 'Files that could not be imported',
					wide: true,
					content: table([
						{ key: 'path', label: 'File', render: entry => mono(entry.path) },
						{ key: 'error', label: 'Problem' }
					], result.failed),
					actions: [{ label: 'Close', kind: 'primary', onClick: close => close() }]
				});
			}

			await Promise.all([loadStats(), loadTickets()]);
		}

		// ---- Certificate chains ----------------------------------------------------------

		async function replaceCerts(platform, file) {
			const result = await act(upload(`tickets/certs/${platform}`, file, { method: 'PUT' }),
				`${PLATFORM_NAMES[platform]} certificate chain replaced`);

			if (result) {
				if (result.warning) {
					toast(result.warning, 'error');
				}

				state.results.forEach(entry => {
					if (entry.ticket && entry.ticket.platform === platform && entry.certificatesMatch === false && entry.file === file) {
						entry.certificatesMatch = true;
					}
				});
				renderResults();
				await loadCerts();
			}
		}

		function certCard(platform, chain) {
			return h('div', { class: 'card' },
				h('div', { class: 'toolbar', style: { justifyContent: 'space-between' } },
					h('h3', { style: { margin: 0 } }, PLATFORM_NAMES[platform]),
					chain.custom ? badge('Custom', 'info') : badge('Built-in default', 'muted')),
				table([
					{ key: 'issuer', label: 'Issuer', render: cert => mono(cert.issuer) },
					{ key: 'name', label: 'Certificate', render: cert => mono(cert.name) },
					{ key: 'size', label: 'Size', class: 'num', render: cert => fmt.bytes(cert.size) }
				], chain.certificates, { empty: 'No certificates: tickets are sent without a chain.' }),
				h('div', { class: 'toolbar', style: { marginTop: '12px', marginBottom: 0 } },
					button('Replace from file…', async () => {
						const [file] = await pickFiles();

						if (file.size > MAX_FILE_SIZE) {
							toast('That file is too large to be a cetk or certificate chain', 'error');
							return;
						}

						await replaceCerts(platform, file);
					}, 'small'),
					chain.custom ? button('Reset to default', async () => {
						if (await confirmDialog(`Use the built-in ${PLATFORM_NAMES[platform]} certificate chain again?`, { confirmLabel: 'Reset' })
							&& await act(api.del(`tickets/certs/${platform}`), 'Certificate chain reset')) {
							await loadCerts();
						}
					}, 'small') : null));
		}

		async function loadCerts() {
			try {
				const chains = await api.get('tickets/certs');
				mount(certsHost, Object.entries(chains).map(([platform, chain]) => certCard(platform, chain)));
			} catch (error) {
				mount(certsHost, errorBox(error));
			}
		}

		// ---- Layout ----------------------------------------------------------------------

		mount(root,
			pageHeader('Ticket library',
				button('Import from titles folder', scanFolder, '', { title: 'Add every title.tik and cetk found in the titles folder' }),
				button('Import a folder…', () => uploadFolder(), '', { title: 'Every .tik / cetk file in a folder, e.g. a dumped ticket store (sys/rights/ticket/apps) or NUSspli packages' }),
				button('Upload tickets…', () => pickFiles({ multiple: true }).then(uploadFiles), 'primary')),
			h('div', { class: 'notice' },
				'The server only sends ticket files you supply, byte for byte: personal tickets dumped from your own consoles and common tickets (cetk) from Nintendo\'s CDN. '
				+ 'It never creates or changes tickets, so a console can only download titles whose ticket is in this library.'),
			statsHost,
			uploadSection(),
			section('Library', libraryToolbar, tableHost, pagerHost),
			section('Certificate chains',
				h('p', { class: 'muted' }, 'Sent in the <Certs> elements of AccountGetETickets and GetSystemCommonETicket, and appended to cetk files served by the CDN. Replace a chain with one taken from any cetk file downloaded from Nintendo\'s CDN, or from a certificate chain dump.'),
				certsHost));

		rebuildLibrary();

		// #/tickets/<id> (links from the Known tickets page) opens that ticket
		if (/^\d+$/.test(route.path[0] || '')) {
			showDetail(Number(route.path[0]));
		}

		await Promise.all([loadStats(), loadCerts()]);
	}
};
