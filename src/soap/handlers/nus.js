// NUS: NetUpdateSOAP (urn:nus.wsapi.broadon.com), Version 1.0, all three methods
// (kinnay NUS-Server.md method list): GetSystemTitleHash, GetSystemUpdate,
// GetSystemCommonETicket. Wii U, vWii, Old 3DS and New 3DS.
//
// NUS requests carry no DeviceToken or AccountId (cleaninty §2.1): the console
// is identified by DeviceId, RegionId, CountryCode and, on the Wii U in vWii
// mode, VirtualDeviceType 7. NUS responses have no ServiceStandbyMode (every
// captured response: yifanlu 3DS dump, nusserver, Pretendo), so standbyField
// is off. The lists, hashes and bodies come from services/nus.js, which the
// admin preview (/api/nus/preview) uses as well.

const { NusError } = require('../../services/nus');

/** Run a service call; NusError becomes a SOAP error (ErrorCode + ErrorMessage). */
function soapCall(ctx, fn) {
	try {
		return fn();
	} catch (error) {
		if (error instanceof NusError) {
			ctx.fail(error.code, error.message);
		}

		throw error;
	}
}

/**
 * Common request checks: the official NUS answers 1301 to a Version other than 1.0
 * (Cemu napi.h NUS_SOAP_INVALID_VERSION). Returns { platform, variant, region }.
 */
function begin(ctx) {
	const version = ctx.get('Version');

	if (version !== undefined && version !== '1.0' && ctx.settings.get('nus.strictVersion')) {
		const [code, message] = ctx.services.nus.ERRORS.INVALID_VERSION;
		ctx.fail(code, message);
	}

	return ctx.services.nus.targetFromRequest(ctx);
}

module.exports = {
	service: 'nus',
	standbyField: false,
	actions: {
		/**
		 * Request: Version, MessageId, DeviceId, RegionId, CountryCode[, VirtualDeviceType][, Language, SerialNo]
		 * (yifanlu 3DS capture, cleaninty nus.py:29-70). Response: TitleHash, 32 upper-case hex digits
		 * (kinnay NUS-Server.md, cleaninty nus.py:219-221). The console stops when it equals its saved hash.
		 */
		async GetSystemTitleHash(ctx) {
			const target = begin(ctx);

			return soapCall(ctx, () => ({ TitleHash: ctx.services.nus.titleHash(target) }));
		},

		/**
		 * Request: header fields plus TitleVersion* { TitleId, Version } of the installed titles
		 * (yifanlu capture; ninupdates sends none and an Attribute element). The response lists the
		 * console's whole update list: ContentPrefixURL, UncachedContentPrefixURL, TitleVersion*
		 * { TitleId %016X, Version, FsSize (3DS), TicketSize, TMDSize, RawSize (Wii U / vWii) },
		 * UploadAuditData, TitleHash (kinnay NUS-Server.md; element order from nusserver and the
		 * real 3DS capture).
		 */
		async GetSystemUpdate(ctx) {
			const target = begin(ctx);

			return soapCall(ctx, () => ctx.services.nus.systemUpdateBody(target, ctx.request && ctx.request.hostname));
		},

		/**
		 * Request: TitleId repeated (%016X; Cemu sends one, the 3DS many). Response: CommonETicket
		 * repeated (base64 common ticket, request order) then Certs repeated (base64 certificate)
		 * (cleaninty nus.py:303-321, Cemu napi_ec.cpp:153-176, nusserver.py:168-175).
		 * Tickets come only from the ticket library or the titles' cetk files, exactly as stored.
		 */
		async GetSystemCommonETicket(ctx) {
			const target = begin(ctx);

			try {
				return ctx.services.nus.commonTicketBody(target.platform, target.variant, ctx.getAll('TitleId'));
			} catch (error) {
				if (error instanceof NusError && error.missing) {
					ctx.logger.warn(`[NUS] ${ctx.deviceId} asked for common tickets that are not in the ticket library or on disk: ${error.missing.join(', ')}`);
				}

				if (error instanceof NusError) {
					ctx.fail(error.code, error.message);
				}

				throw error;
			}
		}
	}
};
