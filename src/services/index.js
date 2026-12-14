// Domain services shared by the SOAP handlers and the web UI API.
//
// Every other .js file in this directory exports  create(app)  and becomes
// app.services.<fileName> (dashes become camelCase: "cas-catalog.js" -> casCatalog).
// Services are created in file-name order; a service that needs another one
// should look it up lazily (app.services.x) inside its methods, not at create time.

const fs = require('fs');
const path = require('path');

function camelCase(name) {
	return name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function loadServices(app) {
	const services = {};

	const files = fs.readdirSync(__dirname)
		.filter(file => file.endsWith('.js') && file !== 'index.js')
		.sort();

	for (const file of files) {
		const module = require(path.join(__dirname, file));

		if (typeof module.create !== 'function') {
			throw new Error(`services/${file} must export create(app)`);
		}

		services[camelCase(file.replace(/\.js$/, ''))] = module.create(app);
	}

	return services;
}

module.exports = {
	loadServices
};
