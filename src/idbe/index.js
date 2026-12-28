// IDBE (icon data) server for consoles:
//   GET/HEAD /icondata/<id>/<TITLEID>.idbe            latest icon data of a title
//   GET/HEAD /icondata/<id>/<TITLEID>-<version>.idbe  icon data of one title version
// <id> is (titleId >> 8) & 0xFF as two hex digits; Nintendo's server ignores it
// (kinnay's wiki, "IDBE Server"), so it is only checked to be short hex.
//
// Answers on every hostname. The platform comes from the hostname when it is an
// IDBE hostname (idbe-wup.cdn.*, idbe-ctr.cdn.* or the ones set on the Domains
// page), otherwise from the title ID. Files come from
// <titles>/<platform>/idbe/<TITLEID>[-<version>].idbe (app.services.idbe).
// Updates and DLC (0005000E..., 0005000C...) use the icon of their base title
// (00050000...), whose latest file answers any update version. For other titles a
// versioned request falls back to the unversioned file (setting
// idbe.versionFallback), and missing files can be fetched from the upstream
// IDBE server on demand (setting idbe.proxyUpstream).

const express = require('express');
const { matchHost, platformForTitleId, normalizeTitleId } = require('../lib/platforms');

// Format inferred: any one or two hex digits are accepted for <id> (Nintendo ignores it)
// and title IDs are matched case-insensitively (the wiki says they are upper case)
const ID_PATTERN = /^[0-9a-fA-F]{1,2}$/;
const FILE_PATTERN = /^([0-9a-fA-F]{16})(?:-(\d{1,10}))?\.idbe$/;

function createIdbeRouter(app) {
	const router = express.Router();

	const send = (response, file, next) => {
		response.sendFile(file, {
			headers: { 'Content-Type': 'application/octet-stream' },
			cacheControl: true,
			maxAge: 600 * 1000,
			lastModified: true,
			// The path is built from validated parts, so dot-folders in the titles path are fine
			dotfiles: 'allow'
		}, error => {
			if (error && !response.headersSent) {
				if (error.status === 404 || error.code === 'ENOENT') {
					return response.sendStatus(404);
				}

				next(error);
			}
		});
	};

	const handler = async (request, response, next) => {
		const idbe = app.services.idbe;
		const match = FILE_PATTERN.exec(request.params.file);

		if (!idbe || !match || !ID_PATTERN.test(request.params.id)) {
			return response.sendStatus(404);
		}

		const titleId = normalizeTitleId(match[1]);
		const version = match[2] !== undefined ? Number(match[2]) : null;

		if (version !== null && version > 0xFFFFFFFF) {
			return response.sendStatus(404);
		}

		const host = app.services.domains ? app.services.domains.match(request.hostname) : matchHost(request.hostname);
		const platform = host && host.kind === 'idbe' && host.platform ? host.platform : platformForTitleId(titleId);

		if (!platform) {
			return response.sendStatus(404);
		}

		// An update's version number says nothing about the base title's icon versions, so the
		// base title's latest icon always answers for it
		const iconId = idbe.iconTitleId(platform, titleId);
		const fallback = iconId !== titleId || Boolean(app.settings.get('idbe.versionFallback'));

		try {
			let file = idbe.findFile(platform, titleId, version, { fallback }) || idbe.findFile(platform, iconId, version, { fallback });

			// Never proxy a request made by another instance's mirror (or by ourselves
			// through DNS that points the upstream hostname back at this server)
			if (!file && app.settings.get('idbe.proxyUpstream') && !request.get(idbe.PROXY_LOOP_HEADER)) {
				try {
					file = await idbe.ensureFromUpstream(platform, iconId, version);

					if (!file && version !== null && fallback) {
						file = await idbe.ensureFromUpstream(platform, iconId, null);
					}
				} catch (error) {
					app.logger.warn(`[IDBE] ${platform} ${titleId}${version !== null ? `-${version}` : ''}: upstream download failed: ${error.message}`);

					return response.sendStatus(502);
				}
			}

			if (!file) {
				app.logger.warn(`[IDBE] ${platform} ${request.params.file} not found`);

				return response.sendStatus(404);
			}

			send(response, file, next);
		} catch (error) {
			next(error);
		}
	};

	router.get('/icondata/:id/:file', handler);
	router.head('/icondata/:id/:file', handler);

	return router;
}

module.exports = {
	createIdbeRouter
};
