// Builds the Express application and the shared objects every module uses:
//   app = { config, logger, db, settings, titles, services, auth }
// server.js calls createApp() and listens; tests call it with an in-memory database.

const path = require('path');
const express = require('express');
const morgan = require('morgan');
const { loadConfig } = require('./config');
const { openDatabase } = require('./database');
const settingsModule = require('./database/settings');
const { Settings } = settingsModule;
const { TitleStore } = require('./lib/title-store');
const { loadServices } = require('./services');
const { createSoapRouter } = require('./soap');
const { createCdnRouter } = require('./cdn');
const { createIdbeRouter } = require('./idbe');
const { createPushmoreRouter } = require('./pushmore');
const { createWebUi, servesAdminHost } = require('./webui');
const defaultLogger = require('./logger');

settingsModule.define('tickets.scanOnStartup', {
	group: 'Tickets',
	default: true,
	description: 'On startup, add every title.tik and cetk found in the titles folder to the ticket library (and create purchase records for personal tickets).'
});

function importTicketsFromDisk(shared) {
	try {
		const result = shared.services.tickets.scanTitleDirectory();

		for (const ticket of result.tickets) {
			shared.services.purchases.onTicketImported(ticket);
		}

		if (result.imported || result.failed.length) {
			shared.logger.info(`[TICKETS] Imported ${result.imported} ticket(s) from the titles folder (${result.failed.length} failed)`);
		}

		for (const failure of result.failed) {
			shared.logger.warn(`[TICKETS] Could not import ${failure.path}: ${failure.error}`);
		}
	} catch (error) {
		shared.logger.error(`[TICKETS] Scanning the titles folder failed: ${error.message}`);
	}
}

/**
 * @param {object} [options]
 * @param {object} [options.config] full config (defaults to loadConfig())
 * @param {string} [options.databaseFile] overrides <data>/soap.db (':memory:' for tests)
 * @param {object} [options.logger] logger with info/warn/error/success
 * @param {boolean} [options.requestLog] log HTTP requests to the console (default true)
 */
function createApp(options = {}) {
	const config = options.config || loadConfig();
	const logger = options.logger || defaultLogger;
	const databaseFile = options.databaseFile || path.join(config.paths.data, 'soap.db');

	const db = openDatabase(databaseFile);
	const settings = new Settings(db);
	const titles = new TitleStore(config.paths.titles);

	try {
		titles.ensureLayout();
	} catch (error) {
		logger.warn(`Could not create the titles directory layout: ${error.message}`);
	}

	const shared = { config, logger, db, settings, titles, services: null, auth: null };
	shared.services = loadServices(shared);

	if (settings.get('tickets.scanOnStartup')) {
		importTicketsFromDisk(shared);
	}

	const app = express();

	app.set('etag', false);
	app.set('trust proxy', config.http.trustProxy);
	app.disable('x-powered-by');

	if (options.requestLog !== false) {
		app.use(morgan('dev'));
	}

	// Liveness probe (used by the Docker HEALTHCHECK)
	app.get('/healthz', (request, response) => {
		response.type('text/plain').send('ok');
	});

	// Console-facing services
	app.use(createSoapRouter(shared));
	app.use(createCdnRouter(shared));
	app.use(createIdbeRouter(shared));
	app.use(createPushmoreRouter(shared));

	// Web UI
	if (config.webui.enabled) {
		app.use(config.webui.path, createWebUi(shared));

		// Send browsers that open the server's root to the web UI
		app.get('/', (request, response, next) => servesAdminHost(shared, request.hostname) ? response.redirect(`${config.webui.path}/`) : next());
	}

	// 404 handler
	app.use((request, response) => {
		response.sendStatus(404);
	});

	// Error handler (four arguments so Express treats it as one)
	// eslint-disable-next-line no-unused-vars
	app.use((error, request, response, next) => {
		const status = error.status || error.statusCode || 500;

		if (status >= 500) {
			logger.error(`${request.method} ${request.originalUrl}: ${error.stack || error.message}`);
		}

		if (!response.headersSent) {
			response.status(status).json({ status, error: status >= 500 ? 'Internal server error' : error.message });
		}
	});

	shared.express = app;

	return shared;
}

module.exports = {
	createApp
};
