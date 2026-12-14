const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { startTestApp } = require('./helpers');

test('dashboard, request log, live response overrides and preview', async t => {
	const env = await startTestApp();
	t.after(env.close);
	const admin = await env.admin();
	for (const path of ['dashboard', 'soap-log', 'overrides', 'settings', 'settings/backup']) {
		assert.equal((await env.fetch('/admin/api/' + path)).status, 401);
	}
	const unknown = 'PreviewTest';
	await env.soap('ecs', unknown);
	const dashboard = (await admin.get('dashboard')).data;
	assert.equal(dashboard.services.find(row => row.service === 'ecs').errors, 1);
	const list = (await admin.get('soap-log', { query: { errors: 1, unhandled: 1, action: unknown } })).data;
	assert.equal(list.total, 1);
	assert.equal(list.items[0].request_xml, undefined);
	assert.match((await admin.get('soap-log/' + list.items[0].id)).data.request_xml, /PreviewTest/);
	assert.ok((await admin.get('overrides/actions')).data.nus.some(row => row.action === 'GetSystemUpdate'));
	for (const action of [unknown, 'GetStandbyMode']) {
		const template = { service: 'ecs', action, mode: 'replace', xml: '<Probe>one</Probe>' };
		assert.equal((await admin.post('overrides', { ...template, xml: '<open>' })).status, 400);
		const { data, status } = await admin.post('overrides', template);
		assert.equal(status, 201);
		const preview = await admin.post('overrides/preview', template);
		assert.match(preview.data.xml, /<Probe>one<\/Probe>/);
		assert.equal((await env.soap('ecs', action)).body.Probe, 'one');
		await admin.put('overrides/' + data.id, { mode: 'append', error_code: 91, error_message: 'Maintenance' });
		const result = (await env.soap('ecs', action)).body;
		assert.equal(result.Probe, 'one');
		assert.equal(result.ErrorCode, '91');
		assert.equal(result.ErrorMessage, 'Maintenance');
		assert.equal((await admin.del('overrides/' + data.id)).status, 200);
	}
	assert.equal((await admin.del('soap-log')).status, 200);
	assert.equal((await admin.get('soap-log')).data.total, 0);
});

test('settings, administrator sessions, consistent backup and recovery CLI', async t => {
	const env = await startTestApp();
	t.after(env.close);
	const admin = await env.admin();
	assert.ok(Object.keys((await admin.get('settings')).data.groups).length);
	assert.equal((await admin.put('settings/fake.setting', { value: 1 })).status, 404);
	assert.equal((await admin.put('settings/soap.logRetention', { value: 'bogus' })).status, 400);
	assert.equal((await admin.put('settings/ecs.standbyMode', { value: true })).data.value, true);
	assert.equal((await admin.del('settings/ecs.standbyMode')).data.value, false);
	const owner = (await admin.get('settings/admins')).data.items[0];
	assert.equal(owner.password_hash, undefined);
	assert.equal((await admin.del('settings/admins/' + owner.id)).status, 409);
	const created = await admin.post('settings/admins', { username: 'tester', password: 'fixture-password' });
	assert.equal(created.status, 201);
	const first = await env.admin({ username: 'tester', password: 'fixture-password' });
	const second = await env.admin({ username: 'tester', password: 'fixture-password' });
	assert.equal((await first.put('settings/password', { currentPassword: 'fixture-password', newPassword: 'fixture-updated' })).status, 200);
	assert.equal((await second.get('settings')).status, 401);
	assert.equal((await first.get('settings')).status, 200);
	await env.admin({ username: 'tester', password: 'fixture-updated' });
	assert.equal((await admin.del('settings/admins/' + created.data.id)).status, 200);
	const backup = await admin.get('settings/backup', { raw: true });
	assert.equal(backup.body.subarray(0, 16).toString(), 'SQLite format 3\0');
	const cli = (...args) => execFileSync(process.execPath, [require.resolve('../src/cli/admin'), ...args], { env: { ...process.env, SOAP_DATA_DIR: env.dataDir, SOAP_ADMIN_NEW_PASSWORD: 'fixture-cli-password' }, encoding: 'utf8' });
	cli('create-user', 'cli-user');
	cli('set-password', 'cli-user');
	assert.match(cli('list-users'), /cli-user/);
});

test('append preview runs the actual SOAP handler without changing console state', async t => {
	const env = await startTestApp();
	t.after(env.close);
	const admin = await env.admin();
	const preview = await admin.post('overrides/preview', { service: 'ias', action: 'GetChallenge', mode: 'append', xml: '<Extra>yes</Extra>' });
	assert.equal(preview.status, 200, JSON.stringify(preview.data));
	assert.match(preview.data.xml, /<Challenge>.+?<\/Challenge>/);
	assert.match(preview.data.xml, /<Extra>yes<\/Extra>/);
	assert.equal(env.app.db.get('SELECT COUNT(*) AS n FROM devices').n, 0);
	await env.soap('ias', 'GetChallenge');
	assert.match(env.app.db.get('SELECT response_xml FROM soap_log ORDER BY id DESC LIMIT 1').response_xml, /<Challenge>\[redacted\]<\/Challenge>/);
});
