// Minimal, order-preserving XML writer for SOAP responses.
//
// toXml('Root', value) renders value as follows:
//   string / number / bigint  -> escaped text
//   boolean                   -> "true" / "false"
//   Buffer / Uint8Array       -> base64 text
//   null / undefined          -> element omitted
//   Array                     -> the element repeated once per item (empty array -> nothing)
//   plain object              -> child elements, in insertion order
//   raw(xml)                  -> inserted verbatim (used for admin-defined overrides)
// Keys starting with "@" on a plain object become attributes.

class RawXml {
	constructor(xml) {
		this.xml = String(xml || '');
	}
}

function raw(xml) {
	return new RawXml(xml);
}

function escapeText(text) {
	return String(text)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

function escapeAttribute(text) {
	return escapeText(text).replace(/"/g, '&quot;');
}

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function scalarText(value) {
	if (typeof value === 'boolean') {
		return value ? 'true' : 'false';
	}

	if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
		return Buffer.from(value).toString('base64');
	}

	return escapeText(value);
}

/** Render the children of an object (no wrapping element). */
function childrenXml(object) {
	let out = '';

	for (const [key, value] of Object.entries(object)) {
		if (key.startsWith('@')) {
			continue;
		}

		out += toXml(key, value);
	}

	return out;
}

function toXml(name, value) {
	if (value === null || value === undefined) {
		return '';
	}

	if (value instanceof RawXml) {
		return value.xml;
	}

	if (Array.isArray(value)) {
		return value.map(item => toXml(name, item)).join('');
	}

	if (isPlainObject(value)) {
		let attributes = '';

		for (const [key, attribute] of Object.entries(value)) {
			if (key.startsWith('@') && attribute !== null && attribute !== undefined) {
				attributes += ` ${key.slice(1)}="${escapeAttribute(attribute)}"`;
			}
		}

		return `<${name}${attributes}>${childrenXml(value)}</${name}>`;
	}

	return `<${name}>${scalarText(value)}</${name}>`;
}

module.exports = {
	RawXml,
	raw,
	toXml,
	childrenXml,
	escapeText,
	escapeAttribute,
	isPlainObject
};
