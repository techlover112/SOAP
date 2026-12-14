const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { badRequest, notFound, intParam, conflict } = require('../http');

module.exports = function register(router, app) {
	const { db, settings, auth } = app;
	function known(key) {
		const entry = settings.list().find(item => item.key === key);
		if (!entry) throw notFound('Unknown setting');
		return entry;
	}
	router.get('/settings', (req, res) => {
		const groups = Object.create(null);
		for (const item of settings.list()) (groups[item.group] ||= []).push(item);
		res.json({ groups });
	});
	router.get('/settings/admins', (req, res) => res.json({ items: db.all('SELECT id, username, created_at, last_login_at FROM admin_users ORDER BY username') }));
	router.post('/settings/admins', (req, res) => {
		try {
			const id = auth.createUser(req.body.username, req.body.password);
			res.status(201).json({ id, username: req.body.username });
		} catch (error) {
			throw badRequest(error.message);
		}
	});
	router.delete('/settings/admins/:id', (req, res) => {
		const id = intParam(req.params.id);
		if (req.admin.user_id === id) throw conflict('You cannot remove your own account');
		db.transaction(() => {
			if (auth.userCount() <= 1) throw conflict('Keep at least one administrator');
			if (!db.run('DELETE FROM admin_users WHERE id = ?', [id]).changes) throw notFound();
		});
		res.json({ deleted: true });
	});
	router.put('/settings/password', (req, res) => {
		const { currentPassword, newPassword } = req.body;
		if (!auth.authenticate(req.admin.username, currentPassword)) throw badRequest('Current password is incorrect');
		try {
			db.transaction(() => {
				auth.setPassword(req.admin.user_id, newPassword);
				auth.destroyAllSessions(req.admin.user_id, req.admin.token_hash);
			});
		} catch (error) {
			throw badRequest(error.message);
		}
		res.json({ updated: true });
	});
	router.get('/settings/backup', async (req, res) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soap-backup-'));
		const file = path.join(dir, 'backup.db');
		try {
			db.run('VACUUM INTO ?', [file]);
			res.set('Cache-Control', 'no-store');
			await new Promise((resolve, reject) => res.download(file, 'soap-backup-' + new Date().toISOString().slice(0, 10) + '.db', error => error ? reject(error) : resolve()));
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	router.put('/settings/:key', (req, res) => {
		const entry = known(req.params.key);
		const value = req.body.value;
		if (value === undefined || (entry.type === 'boolean' && typeof value !== 'boolean')) throw badRequest('Invalid setting value');
		try {
			if (entry.key === 'domains.hosts') app.services.domains.setHosts(value);
			else if (entry.key === 'domains.schemes') app.services.domains.setSchemes(value);
			else settings.set(entry.key, value);
		} catch (error) {
			throw badRequest(error.message);
		}
		res.json({ value: settings.get(entry.key) });
	});
	router.delete('/settings/:key', (req, res) => {
		const entry = known(req.params.key);
		settings.reset(entry.key);
		res.json({ value: settings.get(entry.key) });
	});
};
