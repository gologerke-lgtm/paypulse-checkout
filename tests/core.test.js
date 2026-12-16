import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LedgerStore } from '../src/store.js';
import { PaymentGateway } from '../src/gateway.js';

const TEST_DB = path.resolve('data/test-store.json');

test('LedgerStore creates products, fulfills transactions idempotently, and verifies licenses', () => {
  if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
  const store = new LedgerStore(TEST_DB);

  const product = store.createProduct({
    name: 'Pro Trading Signals Bot',
    slug: 'trading-bot',
    description: 'Automated MT5 webhook bridge',
    priceKes: 2500,
    downloadUrl: 'https://example.com'
  });

  assert.equal(product.priceKes, 2500);

  const tx = store.createPendingTransaction({
    reference: 'PP_REF_001',
    productId: product.id,
    email: 'buyer@example.co.ke',
    phone: '+254700000000',
    amountKes: 2500,
    channel: 'mobile_money'
  });
  assert.equal(tx.status, 'pending');

  // First webhook fulfillment
  const first = store.fulfillTransaction('PP_REF_001', { provider: 'mpesa' });
  assert.equal(first.alreadyProcessed, false);
  assert.match(first.license.key, /^PP-[A-F0-9]{6}-[A-F0-9]{6}-[A-F0-9]{6}$/);

  // Duplicate webhook replay must NOT issue a second license
  const replay = store.fulfillTransaction('PP_REF_001', { provider: 'mpesa' });
  assert.equal(replay.alreadyProcessed, true);
  assert.equal(replay.license.key, first.license.key);

  // License verification check
  const check = store.verifyLicense(first.license.key);
  assert.equal(check.valid, true);
  assert.equal(check.productName, 'Pro Trading Signals Bot');

  fs.unlinkSync(TEST_DB);
});

test('PaymentGateway validates HMAC-SHA512 webhook signatures safely', () => {
  const secret = 'sk_test_supersecretkey';
  const gateway = new PaymentGateway(secret);
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'PP_REF_001' } });

  const validSig = crypto.createHmac('sha512', secret).update(payload).digest('hex');
  assert.equal(gateway.verifyWebhookSignature(payload, validSig), true);
  assert.equal(gateway.verifyWebhookSignature(payload, 'invalid_signature'), false);
});
