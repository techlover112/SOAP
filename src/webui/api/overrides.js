const { XMLValidator } = require('fast-xml-parser');
const { loadHandlers } = require('../../soap');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Database } = require('../../database');
const { Settings } = require('../../database/settings');
const { SoapContext, methodResult, buildResponse } = require('../../soap/endpoint');
const { badRequest, notFound, intParam, requireString, optionalInt, optionalString, updateRow } = require('../http');

module.exports = function register(router, app) {
	const { db } = app;
	const handlers = loadHandlers();
	function row(id) {
		const result = db.get('SELECT * FROM soap_overrides WHERE id = ?', [intParam(id)]);
		if (!result) throw notFound();
		return result;
	}
	function validate(body) {
		const { service, platform = '*', mode = 'append', xml = '', enabled = true } = body;
		const action = requireString(body, 'action', { pattern: /^[A-Za-z][A-Za-z0-9_]{0,63}$/ });
		if (!Object.hasOwn(handlers, service) || !['*', 'ctr', 'wup'].includes(platform) || !['append', 'replace'].includes(mode)) throw badRequest('Invalid service, platform or mode');
		if (typeof xml !== 'string' || /<!DOCTYPE|<\?xml/i.test(xml) || XMLValidator.validate('<root>' + xml + '</root>') !== true) throw badRequest('Enter a well-formed XML fragment');
		if (![true, false, 0, 1].includes(enabled)) throw badRequest('Invalid enabled flag');
		return { service, platform, action, mode, xml, enabled: Number(enabled), error_code: optionalInt(body, 'error_code') ?? null, error_message: optionalString(body, 'error_message') ?? null, notes: optionalString(body, 'notes') ?? null };
	}
	router.get('/overrides/actions', (req, res) => res.json(Object.fromEntries(Object.entries(handlers).map(([service, handler]) => [service, Object.keys(handler.actions).sort().map(action => ({ action, implemented: true }))]))));
	router.post('/overrides/preview', async (req, res) => {
		const values = validate(req.body);
		const { service, action } = values;
		const platform = values.platform === '*' ? app.settings.get('soap.defaultPlatform') : values.platform;
		const fields = { Version: service === 'nus' ? '1.0' : '2.0', DeviceId: '0', MessageId: 'preview' };
		const handler = handlers[service];
		const makeContext = shared => new SoapContext({ app: shared, request: req, service, action, platform, fields });
		let ctx = makeContext(app);
		let result;
		if (values.mode === 'replace' || !Object.hasOwn(handler.actions, action)) {
			result = await methodResult(ctx, handler.actions, values);
		} else {
			// Even an empty IAS request can register a device. Use an isolated snapshot
			// and load only SOAP services, so previews never start background work.
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soap-preview-'));
			let snapshot;
			try {
				const file = path.join(dir, 'preview.db');
				db.run('VACUUM INTO ?', [file]);
				snapshot = new Database(file);
				const shared = { ...app, db: snapshot, settings: new Settings(snapshot), services: {} };
				for (const name of ['cas', 'countries', 'devices', 'domains', 'ecs', 'nus', 'purchases', 'tickets', 'title-db']) {
					const key = name === 'title-db' ? 'titleDb' : name;
					shared.services[key] = require('../../services/' + name).create(shared);
				}
				ctx = makeContext(shared);
				result = await methodResult(ctx, handler.actions, values);
			} finally {
				snapshot?.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		}
		res.json({ xml: buildResponse({ service, action, ctx, ...result, standby: Boolean(app.settings.get(service + '.standbyMode')), standbyField: handler.standbyField ?? service !== 'nus' }) });
	});
	router.get('/overrides', (req, res) => res.json({ items: db.all('SELECT * FROM soap_overrides ORDER BY service, action, platform, id'), total: db.get('SELECT COUNT(*) AS n FROM soap_overrides').n }));
	router.post('/overrides', (req, res) => {
		const values = validate(req.body);
		const result = db.run('INSERT INTO soap_overrides (service,platform,action,mode,xml,enabled,error_code,error_message,notes,created_at,updated_at) VALUES (:service,:platform,:action,:mode,:xml,:enabled,:error_code,:error_message,:notes,:now,:now)', { ...values, now: Date.now() });
		res.status(201).json(row(result.lastInsertRowid));
	});
	router.get('/overrides/:id', (req, res) => res.json(row(req.params.id)));
	router.put('/overrides/:id', (req, res) => {
		const old = row(req.params.id);
		updateRow(db, 'soap_overrides', old.id, validate({ ...old, ...req.body }));
		res.json(row(old.id));
	});
	router.delete('/overrides/:id', (req, res) => {
		db.run('DELETE FROM soap_overrides WHERE id = ?', [row(req.params.id).id]);
		res.json({ deleted: true });
	});
};
