// Admin API for Pushmore automatic title delivery (Wii U). Mounted under
// <prefix>/api/pushmore/... behind login + CSRF. The logic lives in
// src/services/pushmore.js; this module validates requests and shapes responses.
//
//   GET    /pushmore/overview
//   GET    /pushmore/settings                    PUT /pushmore/settings { "pushmore.x": value }
//   GET    /pushmore/defaults                    PUT /pushmore/defaults { device_list_ref, country_list_ref }
//   GET    /pushmore/lists?kind=                 POST /pushmore/lists { kind, list_id?, name, notes }
//   GET    /pushmore/lists/next-id?kind=
//   GET    /pushmore/lists/:id                   PATCH, DELETE
//   GET    /pushmore/lists/:id/tasks             POST (one task), POST .../tasks/bulk (from titles)
//   PATCH  /pushmore/lists/:id/tasks/:task       DELETE, POST .../tasks/:task/move { delta }
//   POST   /pushmore/lists/:id/tasks/reorder { order: [task ids] }
//   GET    /pushmore/lists/:id/diff              GET /pushmore/lists/:id/preview[?format=json&revision=]
//   POST   /pushmore/lists/:id/publish { revision?, note? }    POST /pushmore/publish { lists, revision?, note? }
//   GET    /pushmore/lists/:id/revisions         GET/DELETE /pushmore/lists/:id/revisions/:rev (XML; ?download=1, ?format=json)
//   GET    /pushmore/lists/:id/export            POST /pushmore/lists/import, POST /pushmore/lists/:id/import
//   GET    /pushmore/titles?q=&category=         title picker (Wii U titles from the title database)
//   GET    /pushmore/devices?q=                  devices to link consoles to
//   GET    /pushmore/consoles                    POST, GET/PATCH/DELETE /pushmore/consoles/:id
//   GET    /pushmore/consoles/:id/revision-record | trace | candidates    POST /pushmore/consoles/:id/autolink
//   GET    /pushmore/countries                   PUT /pushmore/countries { countries?, region?, list_ref }
//   DELETE /pushmore/countries/:code
//   GET    /pushmore/log                         DELETE /pushmore/log
//   GET    /pushmore/trials                      POST /pushmore/trials/:id { device_list_ref, country_list_ref, console_ref?, revision? }
//   POST   /pushmore/tools/parse { xml }         check an autoTitleDelivery document (e.g. a console's status file)
//   POST   /pushmore/tools/record { device_list_id, device_revision, country_list_id, country_revision }

const { badRequest, intParam, pagination } = require('../http');
const { TITLE_TYPES, TASK_TYPES, STATUS_CONDITIONS, RESULTS } = require('../../lib/pushmore-types');

function settingsList(app) {
	return app.settings.list().filter(entry => entry.key.startsWith('pushmore.'));
}

function stringParam(value, max = 200) {
	return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function filename(text) {
	return String(text).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'pushmore';
}

module.exports = function register(router, app) {
	const pushmore = () => app.services.pushmore;

	// ---- Overview and settings -----------------------------------------------------

	router.get('/pushmore/overview', (request, response) => {
		response.json(pushmore().overview());
	});

	// What titleType, taskType and the console's status values mean
	router.get('/pushmore/types', (request, response) => {
		response.json({ title_types: TITLE_TYPES, task_types: TASK_TYPES, status_conditions: STATUS_CONDITIONS, results: RESULTS });
	});

	router.get('/pushmore/settings', (request, response) => {
		const items = settingsList(app);
		response.json({ items, total: items.length });
	});

	router.put('/pushmore/settings', (request, response) => {
		const body = request.body;

		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			throw badRequest('Send an object of { "pushmore.key": value }');
		}

		const known = new Map(settingsList(app).map(entry => [entry.key, entry]));
		const changes = Object.entries(body);

		for (const [key] of changes) {
			if (!known.has(key)) {
				throw badRequest(`Unknown Pushmore setting ${key}`);
			}
		}

		for (const [key, value] of changes) {
			const definition = known.get(key);

			if (definition.type === 'number') {
				const number = Number(value);
				const integerKeys = ['pushmore.revisionRetention', 'pushmore.logRetention', 'pushmore.autoLinkWindowSeconds', 'pushmore.defaultDeviceList', 'pushmore.defaultCountryList'];

				if (value === '' || value === null || !Number.isFinite(number) || (integerKeys.includes(key) && !Number.isInteger(number))) {
					throw badRequest(`${key} must be a whole number`);
				}

				if (key === 'pushmore.autoLinkWindowSeconds' && (number < 1 || number > 3600)) {
					throw badRequest('pushmore.autoLinkWindowSeconds must be between 1 and 3600');
				}

				if ((key === 'pushmore.revisionRetention' || key === 'pushmore.logRetention') && number < 0) {
					throw badRequest(`${key} cannot be negative`);
				}

				if ((key === 'pushmore.defaultDeviceList' || key === 'pushmore.defaultCountryList') && (number < -1 || number >= 0xFFFFFFFF)) {
					throw badRequest(`${key} must be -1 (none) or a list ID below 4294967295`);
				}
			}
		}

		for (const [key, value] of changes) {
			try {
				app.settings.set(key, value);
			} catch (error) {
				throw badRequest(error.message);
			}
		}

		const items = settingsList(app);
		response.json({ items, total: items.length });
	});

	router.get('/pushmore/defaults', (request, response) => {
		response.json(pushmore().getDefaults());
	});

	router.put('/pushmore/defaults', (request, response) => {
		response.json(pushmore().setDefaults(request.body || {}));
	});

	// ---- Lists --------------------------------------------------------------------------

	router.get('/pushmore/lists', (request, response) => {
		const kind = stringParam(request.query.kind);
		const items = pushmore().listLists({ kind: kind || undefined });
		response.json({ items, total: items.length });
	});

	router.get('/pushmore/lists/next-id', (request, response) => {
		response.json({ kind: request.query.kind, list_id: pushmore().nextListId(stringParam(request.query.kind)) });
	});

	router.post('/pushmore/lists', (request, response) => {
		const body = request.body || {};
		const list = pushmore().createList({ kind: body.kind, list_id: body.list_id, name: body.name, notes: body.notes, enabled: body.enabled });
		response.status(201).json(list);
	});

	// Import before /pushmore/lists/:id so "import" is not taken for an id
	router.post('/pushmore/lists/import', (request, response) => {
		const body = request.body || {};

		if (body.data === undefined || body.data === null) {
			throw badRequest('Send { data: <JSON export or XML text>, kind?, list_id?, name? }');
		}

		const result = pushmore().importList(body.data, { kind: body.kind, list_id: body.list_id, name: body.name });
		response.status(201).json(result);
	});

	router.get('/pushmore/lists/:id', (request, response) => {
		response.json(pushmore().getListDetail(intParam(request.params.id)));
	});

	router.patch('/pushmore/lists/:id', (request, response) => {
		const body = request.body || {};
		response.json(pushmore().updateList(intParam(request.params.id), {
			list_id: body.list_id,
			name: body.name,
			notes: body.notes,
			enabled: body.enabled
		}));
	});

	router.delete('/pushmore/lists/:id', (request, response) => {
		response.json(pushmore().deleteList(intParam(request.params.id)));
	});

	router.post('/pushmore/lists/:id/import', (request, response) => {
		const body = request.body || {};

		if (body.data === undefined || body.data === null) {
			throw badRequest('Send { data: <JSON export or XML text> }');
		}

		response.json(pushmore().importList(body.data, { list_ref: intParam(request.params.id) }));
	});

	router.get('/pushmore/lists/:id/export', (request, response) => {
		const data = pushmore().exportList(intParam(request.params.id));
		response.set('Content-Disposition', `attachment; filename="${filename(`pushmore-${data.kind}-list-${data.list_id}`)}.json"`);
		response.type('application/json').send(JSON.stringify(data, null, 2));
	});

	// ---- Tasks -------------------------------------------------------------------------

	router.get('/pushmore/lists/:id/tasks', (request, response) => {
		const items = pushmore().listTasks(intParam(request.params.id));
		response.json({ items, total: items.length });
	});

	router.post('/pushmore/lists/:id/tasks', (request, response) => {
		response.status(201).json(pushmore().createTask(intParam(request.params.id), request.body || {}));
	});

	router.post('/pushmore/lists/:id/tasks/bulk', (request, response) => {
		response.status(201).json(pushmore().bulkAddTitles(intParam(request.params.id), request.body || {}));
	});

	router.post('/pushmore/lists/:id/tasks/reorder', (request, response) => {
		const items = pushmore().reorderTasks(intParam(request.params.id), (request.body || {}).order);
		response.json({ items, total: items.length });
	});

	router.patch('/pushmore/lists/:id/tasks/:task', (request, response) => {
		response.json(pushmore().updateTask(intParam(request.params.id), intParam(request.params.task, 'task'), request.body || {}));
	});

	router.delete('/pushmore/lists/:id/tasks/:task', (request, response) => {
		response.json(pushmore().deleteTask(intParam(request.params.id), intParam(request.params.task, 'task')));
	});

	router.post('/pushmore/lists/:id/tasks/:task/move', (request, response) => {
		const delta = Number((request.body || {}).delta);

		if (delta !== -1 && delta !== 1) {
			throw badRequest('delta must be -1 (up) or 1 (down)');
		}

		const items = pushmore().moveTask(intParam(request.params.id), intParam(request.params.task, 'task'), delta);
		response.json({ items, total: items.length });
	});

	// ---- Publishing and revisions ------------------------------------------------------------

	router.get('/pushmore/lists/:id/diff', (request, response) => {
		response.json(pushmore().diff(intParam(request.params.id)));
	});

	router.get('/pushmore/lists/:id/preview', (request, response) => {
		const id = intParam(request.params.id);
		const preview = pushmore().preview(id, request.query.revision);

		if (request.query.format === 'json') {
			return response.json({ ...preview, bytes: Buffer.byteLength(preview.xml, 'utf8'), diff: pushmore().diff(id) });
		}

		response.type('application/xml; charset=utf-8').send(preview.xml);
	});

	router.post('/pushmore/lists/:id/publish', (request, response) => {
		const body = request.body || {};
		response.json(pushmore().publish(intParam(request.params.id), { revision: body.revision, note: body.note }));
	});

	router.post('/pushmore/publish', (request, response) => {
		const body = request.body || {};

		if (!Array.isArray(body.lists) || !body.lists.length) {
			throw badRequest('lists must be a non-empty array of list ids');
		}

		const items = pushmore().publishMany(body.lists.map(id => intParam(id, 'list')), { revision: body.revision, note: body.note });
		response.json({ items, total: items.length });
	});

	router.get('/pushmore/lists/:id/revisions', (request, response) => {
		const items = pushmore().listRevisions(intParam(request.params.id));
		response.json({ items, total: items.length });
	});

	router.get('/pushmore/lists/:id/revisions/:revision', (request, response) => {
		const list = pushmore().getList(intParam(request.params.id));
		const revision = pushmore().getRevision(list.id, request.params.revision);

		if (request.query.format === 'json') {
			return response.json(revision);
		}

		if (request.query.download) {
			response.set('Content-Disposition', `attachment; filename="${filename(`pushmore-${list.kind}-${revision.list_id}-r${revision.revision}`)}.xml"`);
		}

		response.type('application/xml; charset=utf-8').send(Buffer.from(revision.xml, 'utf8'));
	});

	router.delete('/pushmore/lists/:id/revisions/:revision', (request, response) => {
		response.json(pushmore().deleteRevision(intParam(request.params.id), request.params.revision));
	});

	// ---- Title picker and devices --------------------------------------------------------------

	router.get('/pushmore/titles', (request, response) => {
		const { limit, offset } = pagination(request.query, 50);
		const category = stringParam(request.query.category, 20);

		if (category && !['title', 'patch', 'aoc', 'demo', 'system'].includes(category)) {
			throw badRequest('Invalid category');
		}

		response.json(pushmore().searchTitles({ q: stringParam(request.query.q, 100), category: category || undefined, limit, offset }));
	});

	router.get('/pushmore/devices', (request, response) => {
		const q = stringParam(request.query.q, 100);
		const { limit, offset } = pagination(request.query, 50);
		const params = { limit, offset };
		let where = 'WHERE platform = \'wup\'';

		if (q) {
			where += ' AND (device_id LIKE :q ESCAPE \'\\\' OR account_id LIKE :q ESCAPE \'\\\' OR serial_no LIKE :q ESCAPE \'\\\' OR console_id LIKE :q ESCAPE \'\\\')';
			params.q = `%${q.replace(/[\\%_]/g, character => `\\${character}`)}%`;
		}

		const { limit: size, offset: start, ...filters } = params;
		const items = app.db.all(`SELECT id, device_id, console_id, account_id, status, country, region, serial_no, last_seen_at
			FROM devices ${where} ORDER BY last_seen_at IS NULL, last_seen_at DESC, id DESC LIMIT :size OFFSET :start`, { ...filters, size, start });
		const total = app.db.get(`SELECT COUNT(*) AS count FROM devices ${where}`, filters).count;

		response.json({ items, total });
	});

	// ---- Consoles ------------------------------------------------------------------------------

	router.get('/pushmore/consoles', (request, response) => {
		const { limit, offset } = pagination(request.query, 100);
		response.json(pushmore().listConsoles({ q: stringParam(request.query.q, 100), limit, offset }));
	});

	router.post('/pushmore/consoles', (request, response) => {
		response.status(201).json(pushmore().createConsole(request.body || {}));
	});

	router.get('/pushmore/consoles/:id', (request, response) => {
		response.json(pushmore().getConsole(intParam(request.params.id)));
	});

	router.patch('/pushmore/consoles/:id', (request, response) => {
		const body = request.body || {};
		const values = {};

		for (const key of ['token', 'label', 'notes', 'enabled', 'device_list_ref', 'country_list_ref', 'country', 'device_ref', 'link_mode']) {
			if (body[key] !== undefined) {
				values[key] = body[key];
			}
		}

		response.json(pushmore().updateConsole(intParam(request.params.id), values));
	});

	router.delete('/pushmore/consoles/:id', (request, response) => {
		response.json(pushmore().deleteConsole(intParam(request.params.id)));
	});

	router.get('/pushmore/consoles/:id/revision-record', (request, response) => {
		response.json(pushmore().consoleRevisionRecord(intParam(request.params.id)));
	});

	router.get('/pushmore/consoles/:id/trace', (request, response) => {
		const limit = Math.max(1, Math.min(Number(request.query.limit) || 200, 1000));
		response.json(pushmore().trace(intParam(request.params.id), { limit }));
	});

	router.get('/pushmore/consoles/:id/candidates', (request, response) => {
		const items = pushmore().consoleLinkCandidates(intParam(request.params.id));
		response.json({ items, total: items.length });
	});

	router.post('/pushmore/consoles/:id/autolink', (request, response) => {
		const id = intParam(request.params.id);
		const device = pushmore().tryAutoLink(id);
		response.json({ linked: Boolean(device), console: pushmore().getConsole(id) });
	});

	// ---- Countries -----------------------------------------------------------------------------

	router.get('/pushmore/countries', (request, response) => {
		response.json(pushmore().listCountries());
	});

	router.put('/pushmore/countries', (request, response) => {
		const body = request.body || {};
		response.json(pushmore().assignCountries({ countries: body.countries, region: body.region, list_ref: body.list_ref }));
	});

	router.put('/pushmore/countries/:code', (request, response) => {
		response.json(pushmore().assignCountries({ countries: [request.params.code], list_ref: (request.body || {}).list_ref }));
	});

	router.delete('/pushmore/countries/:code', (request, response) => {
		response.json(pushmore().assignCountries({ countries: [request.params.code], list_ref: null }));
	});

	// ---- Request log ---------------------------------------------------------------------------

	router.get('/pushmore/log', (request, response) => {
		const { limit, offset } = pagination(request.query, 100);
		const status = stringParam(request.query.status, 10);

		response.json(pushmore().listLog({
			route: stringParam(request.query.route, 20) || undefined,
			token: stringParam(request.query.token, 256) || undefined,
			ip: stringParam(request.query.ip, 100) || undefined,
			status: status || undefined,
			limit,
			offset
		}));
	});

	router.delete('/pushmore/log', (request, response) => {
		response.json(pushmore().clearLog());
	});

	// ---- Trials (spec section 6) -------------------------------------------------------------

	router.get('/pushmore/trials', (request, response) => {
		const service = pushmore();

		response.json({
			items: service.trials(),
			consoleFiles: service.CONSOLE_FILES,
			deviceLists: service.listLists({ kind: 'device' }).map(list => ({ id: list.id, list_id: list.list_id, name: list.name, current_revision: list.current_revision })),
			countryLists: service.listLists({ kind: 'country' }).map(list => ({ id: list.id, list_id: list.list_id, name: list.name, current_revision: list.current_revision }))
		});
	});

	router.post('/pushmore/trials/:id', (request, response) => {
		const body = request.body || {};

		if (body.device_list_ref === undefined || body.country_list_ref === undefined) {
			throw badRequest('Choose a device list and a country list');
		}

		response.json(pushmore().runTrial(intParam(request.params.id), {
			device_list_ref: intParam(body.device_list_ref, 'device_list_ref'),
			country_list_ref: intParam(body.country_list_ref, 'country_list_ref'),
			console_ref: body.console_ref === undefined || body.console_ref === null || body.console_ref === '' ? null : intParam(body.console_ref, 'console_ref'),
			revision: body.revision,
			note: body.note
		}));
	});

	// ---- Tools ---------------------------------------------------------------------------------

	router.post('/pushmore/tools/parse', (request, response) => {
		const xml = (request.body || {}).xml;

		if (typeof xml !== 'string') {
			throw badRequest('Send { xml: "<autoTitleDelivery ...>" }');
		}

		const parsed = pushmore().parse(xml);
		let roundTrip = null;

		// For a single dtl list without status elements, show whether this server would write the same bytes
		if (parsed.type === 'dtl' && parsed.lists.length === 1 && !parsed.lists[0].tasks.some(task => task.status)) {
			const list = parsed.lists[0];
			const xmlOut = pushmore().serializeList({ list_id: list.list_id }, list.tasks, list.revision);
			roundTrip = { identical: xmlOut === xml.replace(/\r\n/g, '\n').replace(/\n+$/, ''), xml: xmlOut };
		}

		response.json({ ...parsed, roundTrip });
	});

	router.post('/pushmore/tools/record', (request, response) => {
		const body = request.body || {};
		const service = pushmore();
		const record = service.encodeRevision(
			body.device_list_id === undefined || body.device_list_id === '' ? service.NOT_ADVERTISED : body.device_list_id,
			body.device_revision === undefined || body.device_revision === '' ? 0 : body.device_revision,
			body.country_list_id === undefined || body.country_list_id === '' ? service.NOT_ADVERTISED : body.country_list_id,
			body.country_revision === undefined || body.country_revision === '' ? 0 : body.country_revision
		);

		response.json(service.decodeRevision(record));
	});
};
