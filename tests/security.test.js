import test from 'node:test';
import assert from 'node:assert/strict';
import { server } from '../src/server.js';

test('License seat activation limits, revocation, and admin auth enforcement', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  // 1. Unauthorized admin request must return 401
  const unauth = await fetch(`${baseUrl}/api/admin/stats`);
  assert.equal(unauth.status, 401);

  // 2. Create & fulfill a checkout
  const chk = await fetch(`${baseUrl}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ productSlug: 'node-api-starter', email: 'seats@test.ke' })
  }).then((r) => r.json());

  await fetch(`${baseUrl}/api/webhooks/paystack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'charge.success', data: { reference: chk.reference } })
  });

  const stats = await fetch(`${baseUrl}/api/admin/stats`, {
    headers: { 'x-admin-token': 'pp_admin_secret_123' }
  }).then((r) => r.json());
  const tx = stats.recentTransactions.find((x) => x.reference === chk.reference);
  const key = tx.licenseKey;

  // 3. Activate 3 devices (allowed), 4th device must be blocked
  for (const dev of ['macbook-1', 'linux-2', 'win-3']) {
    const act = await fetch(`${baseUrl}/api/licenses/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, deviceId: dev })
    }).then((r) => r.json());
    assert.equal(act.activated, true);
  }

  const fourth = await fetch(`${baseUrl}/api/licenses/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, deviceId: 'device-4' })
  });
  assert.equal(fourth.status, 400);

  // 4. Revoke license via admin API and confirm verification fails
  const rev = await fetch(`${baseUrl}/api/admin/licenses/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-token': 'pp_admin_secret_123' },
    body: JSON.stringify({ key })
  }).then((r) => r.json());
  assert.equal(rev.revoked, true);

  const checkAfter = await fetch(`${baseUrl}/api/licenses/verify?key=${key}`);
  assert.equal(checkAfter.status, 404);
});
