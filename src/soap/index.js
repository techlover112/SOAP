// Mounts the four SOAP services. Handler modules are loaded from ./handlers
// (one file per service code: nus.js, ias.js, ecs.js, cas.js).
//
// Each service answers on its standard path on any hostname; the platform
// (Wii U / 3DS) comes from the hostname (ecs.wup.shop.*, ecs.c.shop.* ...),
// or else the DeviceId / User-Agent in the request.

const fs = require('fs');
const path = require('path');
const express = require('express');
const { createSoapEndpoint } = require('./endpoint');
const { SERVICE_PATHS } = require('../lib/platforms');

const HANDLERS_DIR = path.join(__dirname, 'handlers');

function loadHandlers() {
	const handlers = {};

	if (!fs.existsSync(HANDLERS_DIR)) {
		return handlers;
	}

	for (const file of fs.readdirSync(HANDLERS_DIR).filter(name => name.endsWith('.js')).sort()) {
		const module = require(path.join(HANDLERS_DIR, file));

		if (!module.service || !SERVICE_PATHS[module.service]) {
			throw new Error(`soap/handlers/${file} must export a known service code`);
		}

		handlers[module.service] = module;
	}

	return handlers;
}

function createSoapRouter(app) {
	const router = express.Router();
	const handlers = loadHandlers();

	for (const [service, servicePath] of Object.entries(SERVICE_PATHS)) {
		const module = handlers[service] || { service, actions: {} };

		router.post(servicePath, createSoapEndpoint(app, module));
		router.get(servicePath, (request, response) => {
			response.status(405).set('Allow', 'POST').type('text/plain').send(`${service.toUpperCase()} SOAP endpoint: POST a SOAP envelope`);
		});

		app.logger.info(`[SOAP] ${service.toUpperCase()} on ${servicePath} (${Object.keys(module.actions || {}).length} actions)`);
	}

	return router;
}

module.exports = {
	createSoapRouter,
	loadHandlers
};
