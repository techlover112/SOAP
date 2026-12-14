// Parsing of incoming SOAP requests.
//
// Consoles POST an envelope like:
//   <SOAP-ENV:Envelope ...><SOAP-ENV:Body>
//     <ecs:GetAccountStatus xsi:type="ecs:GetAccountStatusRequestType">
//       <ecs:Version>2.0</ecs:Version><ecs:DeviceId>...</ecs:DeviceId>...
//     </ecs:GetAccountStatus>
//   </SOAP-ENV:Body></SOAP-ENV:Envelope>
// with a header "SOAPAction: urn:ecs.wsapi.broadon.com/GetAccountStatus".
//
// Namespace prefixes are stripped and every value is kept as a string, so
// 64-bit IDs (DeviceId, TicketId...) are never rounded.

const { XMLParser, XMLValidator } = require('fast-xml-parser');

const parser = new XMLParser({
	ignoreAttributes: true,
	removeNSPrefix: true,
	parseTagValue: false,
	parseAttributeValue: false,
	trimValues: true,
	processEntities: true,
	htmlEntities: false,
	ignoreDeclaration: true,
	ignorePiTags: true
});

class SoapParseError extends Error {}

/** Read the raw request body as a UTF-8 string (with a size limit). */
function readBody(request, limit) {
	return new Promise((resolve, reject) => {
		if (typeof request.rawBody === 'string') {
			return resolve(request.rawBody);
		}

		let size = 0;
		const chunks = [];

		request.on('data', chunk => {
			size += chunk.length;

			if (limit && size > limit) {
				const error = new SoapParseError('Request body too large');
				error.status = 413;
				request.destroy();
				reject(error);
				return;
			}

			chunks.push(chunk);
		});

		request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		request.on('error', reject);
	});
}

/** Action name from a SOAPAction header ("urn:ecs.wsapi.broadon.com/GetAccountStatus"). */
function actionFromHeader(header) {
	if (!header) {
		return null;
	}

	const value = String(header).trim().replace(/^"|"$/g, '');
	const action = value.split('/').pop();

	return /^[A-Za-z][A-Za-z0-9_]*$/.test(action) ? action : null;
}

/** Service code from a SOAPAction header, e.g. "ecs". */
function serviceFromHeader(header) {
	if (!header) {
		return null;
	}

	const match = /urn:([a-z]+)\.wsapi\.broadon\.com/i.exec(String(header));

	return match ? match[1].toLowerCase() : null;
}

/**
 * Parse a SOAP request body.
 * Returns { action, fields } where fields is the namespace-stripped content of
 * the operation element (values are strings, repeated elements are arrays).
 */
function parseEnvelope(xml, soapActionHeader) {
	if (!xml || !xml.trim()) {
		throw new SoapParseError('Empty request body');
	}

	const valid = XMLValidator.validate(xml);

	if (valid !== true) {
		throw new SoapParseError(`Invalid XML: ${valid.err && valid.err.msg}`);
	}

	const document = parser.parse(xml);
	const envelope = document.Envelope;

	if (!envelope || typeof envelope !== 'object' || !envelope.Body || typeof envelope.Body !== 'object') {
		throw new SoapParseError('Missing SOAP Envelope/Body');
	}

	const bodyKeys = Object.keys(envelope.Body);
	const headerAction = actionFromHeader(soapActionHeader);
	const action = headerAction || bodyKeys[0];

	if (!action) {
		throw new SoapParseError('Missing SOAP operation');
	}

	let fields = envelope.Body[action];

	// Some clients name the element differently from the SOAPAction; fall back to the first element
	if (fields === undefined && bodyKeys.length) {
		fields = envelope.Body[bodyKeys[0]];
	}

	if (Array.isArray(fields)) {
		fields = fields[0];
	}

	if (fields === null || fields === undefined || typeof fields !== 'object') {
		fields = {};
	}

	return { action, fields };
}

/** Normalise a parsed value to a string (objects with only text become that text). */
function textOf(value) {
	if (value === null || value === undefined) {
		return undefined;
	}

	if (typeof value === 'object') {
		if (Object.prototype.hasOwnProperty.call(value, '#text')) {
			return String(value['#text']);
		}

		return Object.keys(value).length === 0 ? '' : undefined;
	}

	return String(value);
}

module.exports = {
	SoapParseError,
	readBody,
	parseEnvelope,
	actionFromHeader,
	serviceFromHeader,
	textOf
};
