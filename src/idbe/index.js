// IDBE (icon data) server: GET /icondata/<id>/<TITLEID>.idbe and /icondata/<id>/<TITLEID>-<version>.idbe
// on the IDBE hostnames (idbe-wup.cdn.*, idbe-ctr.cdn.* or the configured ones).
// Placeholder router; the full implementation replaces this module.

const express = require('express');

function createIdbeRouter() {
	return express.Router();
}

module.exports = {
	createIdbeRouter
};
