// Pushmore automatic title delivery (Wii U): GET /pushmore/r/<token>,
// /pushmo/d/<token>/<revision>, /pushmo/c/<countryListId>/<revision>.
// Placeholder router; the full implementation replaces this module.

const express = require('express');

function createPushmoreRouter() {
	return express.Router();
}

module.exports = {
	createPushmoreRouter
};
