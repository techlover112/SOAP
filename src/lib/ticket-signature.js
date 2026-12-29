// Pin the bundled retail signer. Never trust issuer text or mutable delivery certificates.
const crypto = require('node:crypto');
const { parseCertificates, parseTicket, SIGNATURE_TYPES } = require('./binary');
const defaults = require('./certs');

function publicKey(cert) {
	const sig = SIGNATURE_TYPES[cert.data.readUInt32BE()];
	const offset = 4 + sig.size + sig.padding + 0x88;
	const size = cert.keyType === 1 ? 256 : 512;
	const n = cert.data.subarray(offset, offset + size).toString('base64url');
	const e = cert.data.subarray(offset + size, offset + size + 4).toString('hex').replace(/^(00)+/, '');

	return crypto.createPublicKey({ format: 'jwk', key: { kty: 'RSA', n, e: Buffer.from(e, 'hex').toString('base64url') } });
}

function verifyBlock(buffer, key) {
	const type = buffer.readUInt32BE();
	const sig = SIGNATURE_TYPES[type];
	const start = 4 + sig.size + sig.padding;

	return crypto.verify(type === 0x10004 ? 'sha256' : 'sha1', buffer.subarray(start), key, buffer.subarray(4, 4 + sig.size));
}

const signers = new Map();
function signatureStatus(data, platform) {
	try {
		const buffer = Buffer.from(data);
		const ticket = parseTicket(buffer);
		const type = buffer.readUInt32BE();
		const sig = SIGNATURE_TYPES[type];

		if (buffer.subarray(4, 4 + sig.size).every(byte => !byte)) {
			return 'unsigned';
		}

		if (![0x10004, 0x10001].includes(type) || ticket.formatVersion !== 1 || ticket.size < 0x2A4) {
			return 'unknown';
		}

		if (!signers.has(platform)) {
			const [ca, xs] = defaults[platform].map(value => parseCertificates(Buffer.from(value, 'base64'))[0]);

			if (xs.name !== 'XS0000000c' || !verifyBlock(xs.data, publicKey(ca))) {
				return 'unknown';
			}
			signers.set(platform, { issuer: xs.issuer + '-' + xs.name, key: publicKey(xs) });
		}

		const signer = signers.get(platform);

		if (ticket.issuer !== signer.issuer) {
			return 'unknown';
		}

		return verifyBlock(buffer.subarray(0, ticket.size), signer.key) ? 'verified' : 'invalid';
	} catch {
		return 'unknown';
	}
}

module.exports = { signatureStatus, verifyBlock, publicKey };
