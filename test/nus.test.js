const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTestApp, makeTmd, makeTicket } = require('./helpers');

test('NUS selects the console variant and region and serializes each platform’s size fields', async t => {
	const env = await startTestApp();
	t.after(env.close);
	const admin = await env.admin();
	assert.equal((await env.fetch('/admin/api/nus/lists')).status, 401);
	for (const [index, variant] of ['wup', 'vwii', 'ctr', 'ktr'].entries()) {
		const platform = index < 2 ? 'wup' : 'ctr';
		const titleId = ['0005001010040100', '000000010000003A', '0004001000021000', '0004001020021000'][index];
		const scope = { platform, variant, region: 'USA' };
		const row = await admin.post('nus/titles', { ...scope, title_id: titleId, version: 12, fs_size: 16384, raw_size: 128, tmd_size: 1024, ticket_size: 848 });
		assert.equal(row.status, 201, JSON.stringify(row.data));
		const fields = { RegionId: 'USA', ...(variant === 'vwii' ? { VirtualDeviceType: '7' } : {}), ...(variant === 'ktr' ? { DeviceId: String((4n << 32n) | 0x80001234n) } : {}) };
		const update = await env.soap('nus', 'GetSystemUpdate', fields, { platform });
		assert.equal(update.body.TitleVersion.TitleId, titleId);
		assert.equal(update.body.TitleVersion[platform === 'ctr' ? 'FsSize' : 'RawSize'], platform === 'ctr' ? '16384' : '128');
		assert.equal(update.body.ServiceStandbyMode, undefined);
		assert.match(update.body.TitleHash, /^[A-F0-9]{32}$/);
		assert.equal((await env.soap('nus', 'GetSystemTitleHash', fields, { platform })).body.TitleHash, update.body.TitleHash);
		assert.equal((await env.soap('nus', 'GetSystemUpdate', { ...fields, RegionId: 'EUR' }, { platform })).body.TitleVersion, undefined);
		await admin.put('nus/hash', { ...scope, mode: 'manual', value: '1'.repeat(32) });
		assert.equal((await env.soap('nus', 'GetSystemTitleHash', fields, { platform })).body.TitleHash, '1'.repeat(32));
	}
});

test('NUS imports disk metadata, serves original common tickets and exports scope CSV', async t => {
	const env = await startTestApp();
	t.after(env.close);
	const admin = await env.admin();
	const titleId = '0005001010040100';
	const scope = { platform: 'wup', variant: 'wup', region: 'USA' };
	const dir = env.app.titles.ensureTitleDir('wup', titleId);
	const tmd = makeTmd({ titleId, version: 2 });
	const ticket = makeTicket({ titleId, consoleId: 0 });
	fs.writeFileSync(path.join(dir, 'title.tmd'), tmd);
	fs.writeFileSync(path.join(dir, 'cetk'), ticket);
	assert.equal((await admin.post('nus/import-system-folder', scope)).status, 200);
	const update = await env.soap('nus', 'GetSystemUpdate', { RegionId: 'USA' });
	assert.equal(update.body.TitleVersion.TMDSize, String(tmd.length));
	assert.equal(update.body.TitleVersion.RawSize, '16');
	const common = () => env.soap('nus', 'GetSystemCommonETicket', { TitleId: titleId });
	assert.equal((await common()).body.CommonETicket, ticket.toString('base64'));
	env.app.services.tickets.importTicket(ticket);
	fs.unlinkSync(path.join(dir, 'cetk'));
	assert.equal((await common()).body.CommonETicket, ticket.toString('base64'));
	assert.match((await admin.get('nus/export-csv', { query: scope })).data, new RegExp(titleId));
	assert.equal((await admin.get('nus/preview', { query: scope })).status, 200);
});
