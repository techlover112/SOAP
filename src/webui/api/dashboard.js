const { SUMMARY } = require('./soap-log');

module.exports = function register(router, app) {
	router.get('/dashboard', (req, res) => {
		const { db } = app;
		const since = Date.now() - 86400000;
		const services = ['ecs', 'ias', 'cas', 'nus'].map(service => ({
			service, standby: app.settings.get(service + '.standbyMode'),
			...db.get('SELECT COUNT(*) AS requests, COUNT(CASE WHEN error_code != 0 OR http_status >= 400 THEN 1 END) AS errors FROM soap_log WHERE service = ? AND created_at >= ?', [service, since])
		}));
		res.json({
			counts: {
				titles: db.all('SELECT platform, category, COUNT(*) AS count FROM titles GROUP BY platform, category'),
				tickets: db.all('SELECT kind, COUNT(*) AS count FROM tickets GROUP BY kind'),
				purchases: db.all('SELECT status, COUNT(*) AS count FROM purchases GROUP BY status'),
				devices: db.all('SELECT platform, status, COUNT(*) AS count FROM devices GROUP BY platform, status'),
				unknownTickets: db.get('SELECT COUNT(*) AS n FROM unknown_ticket_requests').n
			},
			services,
			unhandled: db.all('SELECT service, action, COUNT(*) AS count FROM soap_log WHERE handled = 0 AND created_at >= ? GROUP BY service, action ORDER BY count DESC', [since]),
			recent: db.all('SELECT ' + SUMMARY + ' FROM soap_log ORDER BY id DESC LIMIT 10'),
			downloads: db.all('SELECT * FROM cdn_stats ORDER BY downloads DESC LIMIT 10'),
			server: { version: require('../../../package.json').version, node: process.version, uptime: process.uptime(), databaseBytes: db.get('PRAGMA page_size').page_size * db.get('PRAGMA page_count').page_count, memory: db.file === ':memory:', webui: app.config.webui.path }
		});
	});
};
