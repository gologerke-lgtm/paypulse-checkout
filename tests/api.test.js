import test from 'node:test';
import assert from 'node:assert/strict';
import { server } from '../src/server.js';

test('Full HTTP checkout, webhook fulfillment, and license verification flow', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(() => server.close());

  // 1. Fetch product catalog
  const prodRes = await fetch(`${baseUrl}/api/products`);
  assert.equal(prodRes.status, 200);
  const { products } = await prodRes.json();
  assert.ok(products.length >= 1);

  // 2. Initialize checkout
  const chkRes = await fetch(`${baseUrl}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      productSlug: products[0].slug,
      email: 'dev@nairobi.ke',
      phone: '+254712345678',
      channel: 'mobile_money'
    })
  });
  assert.equal(chkRes.status, 200);
  const checkout = await chkRes.json();
  assert.ok(checkout.reference.startsWith('PP_'));

  // 3. Simulate Paystack charge.success webhook
  const whRes = await fetch(`${baseUrl}/api/webhooks/paystack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: 'charge.success',
      data: { reference: checkout.reference, channel: 'mobile_money', id: 998877 }
    })
  });
  assert.equal(whRes.status, 200);
  const whJson = await whRes.json();
  assert.equal(whJson.fulfilled, true);

  // 4. Verify admin stats reflect the KES revenue & issued license
  const statsRes = await fetch(`${baseUrl}/api/admin/stats`, {
    headers: { 'x-admin-token': 'pp_admin_secret_123' }
  });
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.ok(stats.totalRevenueKes >= products[0].priceKes);
  const latestTx = stats.recentTransactions.find((x) => x.reference === checkout.reference);
  assert.ok(latestTx.licenseKey);

  // 5. Verify license via public API
  const licRes = await fetch(`${baseUrl}/api/licenses/verify?key=${latestTx.licenseKey}`);
  assert.equal(licRes.status, 200);
  const lic = await licRes.json();
  assert.equal(lic.valid, true);
  assert.equal(lic.buyerEmail, 'dev@nairobi.ke');
});
