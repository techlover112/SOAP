// Content CDN (CCS) for both platforms.
//
// Serves GET /ccs/download/<titleId>/<file> from the titles directory on the
// CCS hostnames (ccs.*, ccs.cdn.*) and the NUS CDN hostnames (nus.cdn.*).
// When the hostname does not identify the platform, the title ID does.

const express = require('express');
const { matchHost, platformForTitleId, normalizeTitleId } = require('../lib/platforms');

const FILE_PATTERN = /^(tmd(\.\d{1,5})?|cetk|[0-9a-fA-F]{8}(\.h3|\.app)?)$/;

function createCdnRouter(app) {
	const router = express.Router();

	const handler = (request, response) => {
		const { titleId, file } = request.params;
		const normalizedTitleId = normalizeTitleId(titleId);

		if (!normalizedTitleId || !FILE_PATTERN.test(file)) {
			return response.sendStatus(404);
		}

		const host = app.services.domains ? app.services.domains.match(request.hostname) : matchHost(request.hostname);
		const platform = (host && host.platform) || platformForTitleId(normalizedTitleId);

		if (!platform) {
			return response.sendStatus(404);
		}

		// DLC sold by pack: its ticket decides which packs a console owns, so it only comes from ECS
		if (file.toLowerCase() === 'cetk' && app.services.dlc.isPackTitle(platform, normalizedTitleId)) {
			return response.sendStatus(404);
		}

		const found = app.titles.resolveCdnFile(platform, normalizedTitleId, file);

		if (found) {
			recordDownload(app, platform, normalizedTitleId, file);

			return response.sendFile(found.path, {
				headers: { 'Content-Type': 'application/octet-stream' },
				cacheControl: true,
				maxAge: found.kind === 'tmd' ? 0 : 600 * 1000,
				lastModified: true,
				dotfiles: 'deny'
			}, error => {
				if (error && !response.headersSent) {
					response.sendStatus(error.status || 404);
				}
			});
		}

		// cetk for system titles may live in the ticket library instead of on disk
		if (file.toLowerCase() === 'cetk' && app.services.tickets && app.services.tickets.getCommonTicketFile) {
			const cetk = app.services.tickets.getCommonTicketFile(platform, normalizedTitleId);

			if (cetk) {
				recordDownload(app, platform, normalizedTitleId, file);
				response.set('Content-Type', 'application/octet-stream');

				return response.send(cetk);
			}
		}

		app.logger.warn(`[CDN] ${platform} ${normalizedTitleId}/${file} not found`);
		response.sendStatus(404);
	};

	router.get('/ccs/download/:titleId/:file', handler);
	router.head('/ccs/download/:titleId/:file', handler);

	return router;
}

let pendingStats = new Map();
let flushTimer = null;

/** Count downloads per title/file (batched so the CDN never waits on the database). */
function recordDownload(app, platform, titleId, file) {
	const kind = /^tmd/i.test(file) ? 'tmd' : file.toLowerCase();
	const key = `${platform}\u0000${titleId}\u0000${kind}`;
	pendingStats.set(key, (pendingStats.get(key) || 0) + 1);

	if (!flushTimer) {
		flushTimer = setTimeout(() => flushStats(app), 2000);
		flushTimer.unref();
	}
}

function flushStats(app) {
	const stats = pendingStats;
	pendingStats = new Map();
	flushTimer = null;

	try {
		app.db.transaction(() => {
			const now = Date.now();

			for (const [key, count] of stats) {
				const [platform, titleId, file] = key.split('\u0000');
				app.db.run(`INSERT INTO cdn_stats (platform, title_id, file, downloads, last_download_at)
					VALUES (?, ?, ?, ?, ?)
					ON CONFLICT(platform, title_id, file) DO UPDATE SET
						downloads = downloads + excluded.downloads,
						last_download_at = excluded.last_download_at`, [platform, titleId, file, count, now]);
			}
		});
	} catch (error) {
		app.logger.error(`[CDN] Failed to record download statistics: ${error.message}`);
	}
}

module.exports = {
	createCdnRouter,
	flushStats
};
