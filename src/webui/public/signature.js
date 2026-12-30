import { badge, h } from './lib.js';

const statuses = {
	verified: ['Verified', 'ok', 'Matches the bundled Nintendo retail ticket signer.'],
	unsigned: ['Unsigned', 'muted', 'The signature field is empty.'],
	invalid: ['Invalid', 'warn', 'Does not verify against the expected retail signer.'],
	unknown: ['Unverified', 'muted', 'Unsupported format, unknown signer or unreadable ticket.']
};

export function signatureBadge(status) {
	const [label, color, reason] = statuses[status] || statuses.unknown;

	return h('span', { title: reason + ' Informational only. This does not affect ticket delivery.' }, badge(label, color));
}
