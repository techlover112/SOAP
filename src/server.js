process.title = 'Pretendo - SOAP';

const { createApp } = require('./app');
const logger = require('./logger');

const app = createApp();
const { port } = app.config.http;

logger.info('Starting server');

const server = app.express.listen(port, () => {
	logger.success(`Server started on port ${port}`);

	if (app.config.webui.enabled) {
		logger.info(`Web UI: http://<this host>:${port}${app.config.webui.path}/`);
	}
});

function shutdown(signal) {
	logger.info(`Received ${signal}, shutting down`);

	server.close(async () => {
		try {
			await app.services.downloader.stop();
			require('./cdn').flushStats(app);
			app.db.close();
		} catch (error) {
			logger.error(`Error while closing the database: ${error.message}`);
		}

		process.exit(0);
	});

	setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
