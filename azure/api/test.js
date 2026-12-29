'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const api = require('./index');

const validRegistration = {
  name: 'Test Participant',
  mobile: '8459014341',
  email: 'runner@example.com',
  education: 'College',
  address: 'Tirora',
  district: '',
  gender: 'Other',
  age: '20',
  bloodGroup: '',
  category: 'Boys 7km',
  paymentMode: 'Cash'
};

test('validates registrations and converts age to a number', function () {
  const result = api._test.validateRegistration(validRegistration);
  assert.equal(result.age, 20);
  assert.equal(result.paymentMode, 'Cash');
});

test('rejects invalid registration data', function () {
  assert.throws(function () {
    api._test.validateRegistration(Object.assign({}, validRegistration, { age: '121' }));
  }, /valid age/);
});

test('excludes unpaid online attempts from admin registrations but keeps cash due entries', function () {
  const records = api._test.filterConfirmedRegistrations([
    { PaymentStatus: 'Pending', PaymentMode: 'Online' },
    { PaymentStatus: 'Cash Due', PaymentMode: 'Cash' },
    { PaymentStatus: 'Paid', PaymentMode: 'Online' }
  ]);
  assert.deepEqual(records.map(function (record) { return record.PaymentStatus; }), ['Cash Due', 'Paid']);
});

test('checks the shared admin password on login and admin requests', function () {
  const testPassword = ['admin', 'test', 'password'].join('-');
  process.env.ADMIN_PASSWORD = testPassword;
  const result = api._test.login(testPassword);
  assert.equal(result.success, true);
  assert.doesNotThrow(function () {
    api._test.requireAdmin({ headers: { authorization: 'Bearer ' + testPassword } });
  });
  assert.throws(function () {
    api._test.requireAdmin({ headers: { authorization: 'Bearer invalid' } });
  }, /Sign in/);
});

test('rejects cross-origin calls that are not configured', async function () {
  process.env.ALLOWED_ORIGINS = 'https://marathon.example';
  const context = { log: { error: function () {} } };
  await api(context, {
    url: 'https://function.example/api/admin/login',
    method: 'POST',
    headers: { origin: 'https://attacker.example' },
    body: { password: 'anything' }
  });
  assert.equal(context.res.status, 403);
});

test('allows preflight and returns CORS headers for the configured site origin', async function () {
  const allowedOrigin = 'https://lemon-pebble-085ebec00.6.azurestaticapps.net';
  process.env.ALLOWED_ORIGINS = allowedOrigin;
  const context = { log: { error: function () {} } };
  await api(context, {
    url: 'https://function.example/api/admin/login',
    method: 'OPTIONS',
    headers: { origin: allowedOrigin }
  });
  assert.equal(context.res.status, 204);
  assert.equal(context.res.headers['Access-Control-Allow-Origin'], allowedOrigin);
  assert.match(context.res.headers['Access-Control-Allow-Headers'], /Authorization/);
});

test('uses the configured Azure Table URL and SAS token for writes', async function () {
  process.env.AZURE_TABLE_URL = 'https://storage.example/Registrations';
  process.env.AZURE_TABLE_SAS_TOKEN = 'sig=abc&sp=raud';
  const originalFetch = global.fetch;
  let captured;
  global.fetch = async function (url, options) {
    captured = { url: new URL(url), options: options };
    return new Response(null, { status: 204 });
  };
  try {
    await api._test.tableRequest(
      'MERGE',
      "(PartitionKey='registrations',RowKey='1234')",
      { PaymentStatus: 'Paid' }
    );
    assert.equal(
      captured.url.pathname,
      "/Registrations(PartitionKey='registrations',RowKey='1234')"
    );
    assert.equal(captured.url.searchParams.get('sig'), 'abc');
    assert.equal(captured.options.method, 'MERGE');
    assert.equal(captured.options.headers['If-Match'], '*');
  } finally {
    global.fetch = originalFetch;
  }
});
