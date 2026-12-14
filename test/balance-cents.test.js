// eShop balances down to one cent: admin top-ups, eCards and what consoles see.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, DEVICE_IDS } = require('./helpers');

function registerDevice(t, platform, { country = 'US', region = 'USA' } = {}) {
	const { services } = t.app;
	const ctx = { deviceId: DEVICE_IDS[platform], platform, get: () => undefined, memo: (key, fn) => fn() };

	return services.devices.register(services.devices.fromRequest(ctx), { country, region });
}

function auth(device) {
	return { DeviceToken: `ST-${device.device_token}`, AccountId: device.account_id };
}

test('a balance of one cent is added by the admin and shown to consoles as 0.01', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const device = registerDevice(app, 'wup');
	const admin = await app.admin();

	// Admin adds exactly 1 cent (amounts are stored in the smallest unit)
	const added = await admin.post(`ecs/devices/${device.id}/balance`, { delta: 1, note: 'one cent' });
	assert.equal(added.status, 200, JSON.stringify(added.data));
	assert.equal(added.data.balance, 1);
	assert.equal(added.data.balance_text, '0.01');

	// Consoles see 0.01 USD by default (decimal amounts)
	let response = await app.soap('ecs', 'GetAccountStatus', auth(device));
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(response.body.Balance, { Amount: '0.01', Currency: 'USD' });

	response = await app.soap('ecs', 'AccountCheckBalance', auth(device));
	assert.deepEqual(response.body.Balance, { Amount: '0.01', Currency: 'USD' });

	// Another cent: 0.02; the transaction list records both
	await admin.post(`ecs/devices/${device.id}/balance`, { delta: 1 });
	response = await app.soap('ecs', 'GetAccountStatus', auth(device));
	assert.equal(response.body.Balance.Amount, '0.02');

	const transactions = await admin.get('ecs/transactions', { query: { device_ref: device.id } });
	assert.equal(transactions.status, 200);
	assert.equal(transactions.data.items.length, 2);

	// Setting the remaining balance directly on the device works too
	const edited = await admin.put(`devices/${device.id}`, { balance: 1 });
	assert.equal(edited.status, 200, JSON.stringify(edited.data));
	response = await app.soap('ecs', 'GetAccountStatus', auth(device));
	assert.equal(response.body.Balance.Amount, '0.01');

	// The shopdeck-style integer format is still available
	app.app.settings.set('ecs.amountFormat', 'integer');
	response = await app.soap('ecs', 'GetAccountStatus', auth(device));
	assert.equal(response.body.Balance.Amount, '1');
});

test('one-cent eCards and zero-decimal currencies', async t => {
	const app = await startTestApp();
	t.after(() => app.close());
	const device = registerDevice(app, 'wup');
	const { ecs } = app.app.services;

	const card = ecs.createECard({ code: '1000000000000001', type: 'points', amount: 1, currency: 'USD' });
	let response = await app.soap('ecs', 'CheckECard', { ...auth(device), ECardId: card.code });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	const amount = [].concat(response.body.ECardAttributes).find(attribute => attribute.Name === 'Amount');
	assert.equal(amount.Value, '0.01');

	response = await app.soap('ecs', 'AccountReplenishment', { ...auth(device), ECardId: card.code });
	assert.equal(response.body.ErrorCode, '0', response.xml);
	assert.deepEqual(response.body.Balance, { Amount: '0.01', Currency: 'USD' });

	// Yen has no decimal places: 1 is one yen, written as "1"
	const japanese = registerDevice(app, 'ctr', { country: 'JP', region: 'JPN' });
	ecs.adjustBalance(japanese, 1, { type: 'ADJUST' });
	response = await app.soap('ecs', 'GetAccountStatus', auth(app.app.services.devices.findById(japanese.id)), { platform: 'ctr' });
	assert.deepEqual(response.body.Balance, { Amount: '1', Currency: 'JPY' });
});
