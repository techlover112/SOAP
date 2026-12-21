// Meaning of the titleType and taskType attributes, and of the results NIM writes to its status
// file. Source: static trace of nimboss.elf and console runs (docs/handoff/pushmore-ecs-handoff.md).
// The labels describe observed behaviour; Nintendo's enum names are unknown. Any 0-255 value is
// still accepted: verified says how much is known about it.

const TITLE_TYPES = [
	{ value: 0, label: 'Ordinary title', verified: true, description: 'Games, apps and demos. The kind (e.g. demo) comes from the title ID prefix.' },
	{ value: 1, label: 'Update', verified: true, description: 'Use the update\'s own title ID (0005000E...). NIM also checks the rights of the base application.' },
	{ value: 2, label: 'Add-on content (DLC)', verified: false, description: 'Inferred: installed-version handling differs, and an equal version can still be delivered.' }
];

const TASK_TYPES = [
	{ value: 0, label: 'Default', verified: true, description: 'Default of the package initializer. Parsed by the console; subject to the normal push setting.' },
	{ value: 1, label: 'Automatic title update', verified: true, description: 'Written by NIM\'s own update builder after a version check. Setting it does not prove Pushmore runs the full update workflow.' },
	{ value: 2, label: 'Unknown', verified: false, description: 'Meaning unresolved. Follows the same push setting as 0 and 1.' },
	{ value: 3, label: 'Push delivery', verified: true, description: 'Needs nn.nim.auto_title_delivery.push_delivery_enabled on the console, else the task fails with 0xA0535700. Reached the rights check on hardware.' }
];

const STATUS_CONDITIONS = [
	{ value: 0, name: 'unregistered' },
	{ value: 1, name: 'succeeded' },
	{ value: 2, name: 'failed' },
	{ value: 3, name: 'skipped' }
];

const RESULTS = [
	{
		result: 0xA0535500,
		name: 'AUTO_TITLE_DELIVERY_RIGHTS_NOT_FOUND',
		description: 'The console has no installed ticket for this title ID (error 105-1706). The status alone cannot tell a missing ticket from one the console rejected or could not look up. Check the request log for AccountGetETickets and the record\'s ticket ID and file.'
	},
	{
		result: 0xA0535700,
		name: 'AUTO_TITLE_DELIVERY_PUSH_DELIVERY_DISABLED',
		description: 'Task type 3 while push delivery is disabled on the console.'
	}
];

/** The title type for a title category (title | demo | patch | aoc ...). */
function titleTypeForCategory(category) {
	return category === 'patch' ? 1 : (category === 'aoc' ? 2 : 0);
}

/** { hex, name, description } for a <status result="..."> value, or null when it is not a u32. */
function describeResult(value) {
	const text = String(value === undefined || value === null ? '' : value).trim();

	// NIM may write the value signed or unsigned
	if (!/^-?\d{1,10}$/.test(text)) {
		return null;
	}

	const number = Number(text) >>> 0;
	const known = RESULTS.find(entry => entry.result === number);

	return {
		hex: `0x${number.toString(16).toUpperCase().padStart(8, '0')}`,
		name: known ? known.name : null,
		description: known ? known.description : null
	};
}

module.exports = {
	TITLE_TYPES,
	TASK_TYPES,
	STATUS_CONDITIONS,
	RESULTS,
	titleTypeForCategory,
	describeResult
};
