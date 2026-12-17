import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LedgerStore } from '../src/store.js';

test('Multi-merchant SaaS enforces 5-receipt free quota and unlocks 30-day Pro on payment', () => {
  const tmpFile = path.join(os.tmpdir(), `pp_saas_${Date.now()}.json`);
  const store = new LedgerStore(tmpFile);

  const merchant = store.registerMerchant({
    businessName: 'Kahawa Fresh Mart',
    email: 'owner@kahawamart.co.ke',
    phone: '0712345678'
  });
  assert.ok(merchant.apiToken.startsWith('ppm_'));
  assert.equal(merchant.plan, 'free');

  for (let i = 1; i <= 5; i++) {
    const q = store.consumeMerchantQuota(merchant.id, 1);
    assert.equal(q.allowed, true);
  }

  const blocked = store.consumeMerchantQuota(merchant.id, 1);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /Upgrade to Pro/);

  const upgraded = store.upgradeMerchantToPro('owner@kahawamart.co.ke', 30);
  assert.equal(upgraded.plan, 'pro');

  const afterPro = store.consumeMerchantQuota(merchant.id, 1);
  assert.equal(afterPro.allowed, true);
  assert.equal(afterPro.plan, 'pro');

  fs.rmSync(tmpFile, { force: true });
});
