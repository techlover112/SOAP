const { intParam, pagination, notFound } = require('../http');
const SUMMARY = 'id, created_at, platform, service, action, device_id, account_id, error_code, error_message, http_status, duration_ms, handled, ip';

module.exports = function register(router, { db }) {
	router.get('/soap-log/actions', (req, res) => res.json({ items: db.all('SELECT service, action, platform, COUNT(*) AS count, MAX(created_at) AS last_seen FROM soap_log GROUP BY service, action, platform ORDER BY service, action') }));
	router.get('/soap-log', (req, res) => {
		const conditions = [];
		const params = {};
		for (const key of ['service', 'action', 'platform', 'device_id']) {
			if (req.query[key]) {
				conditions.push(key + ' = :' + key);
				params[key] = String(req.query[key]);
			}
		}
		if (req.query.errors === '1') conditions.push('(error_code != 0 OR http_status >= 400)');
		if (req.query.unhandled === '1') conditions.push('handled = 0');
		if (req.query.since) {
			conditions.push('created_at >= :since');
			params.since = intParam(req.query.since, 'since');
		}
		const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
		res.json({
			items: db.all('SELECT ' + SUMMARY + ' FROM soap_log' + where + ' ORDER BY id DESC LIMIT :limit OFFSET :offset', { ...params, ...pagination(req.query) }),
			total: db.get('SELECT COUNT(*) AS n FROM soap_log' + where, params).n
		});
	});
	router.get('/soap-log/:id', (req, res) => {
		const row = db.get('SELECT * FROM soap_log WHERE id = ?', [intParam(req.params.id)]);
		if (!row) throw notFound();
		res.json(row);
	});
	router.delete('/soap-log', (req, res) => {
		const deleted = req.query.before === undefined ? db.run('DELETE FROM soap_log') : db.run('DELETE FROM soap_log WHERE created_at < ?', [intParam(req.query.before, 'before')]);
		res.json({ deleted: deleted.changes });
	});
};
module.exports.SUMMARY = SUMMARY;
