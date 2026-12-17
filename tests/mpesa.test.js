import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseMpesaSms, reconcileBulkMpesa } from '../src/mpesaReconcile.js';
import { LedgerStore } from '../src/store.js';

test('parses M-Pesa Send Money, Paybill, and rejects fake SMS without code', () => {
  const valid = parseMpesaSms(
    'TJ84K9L2M1 Confirmed. You have received Ksh2,400.00 from PETER MWANGI 0712345678 on 17/12/26 at 8:45 AM New M-PESA balance is Ksh18,900.00.'
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.record.code, 'TJ84K9L2M1');
  assert.equal(valid.record.amountKes, 2400);
  assert.equal(valid.record.senderPhone, '254712345678');

  const fake = parseMpesaSms('Confirmed. You have received Ksh9,000.00 from FAKE SENDER 0700000000.');
  assert.equal(fake.ok, false);
});

test('LedgerStore reconciles bulk M-Pesa SMS idempotently and finds receipts', () => {
  const tmpFile = path.join(os.tmpdir(), `pp_mpesa_${Date.now()}.json`);
  const store = new LedgerStore(tmpFile);

  const bulk = `
    TJ1111AAAA Confirmed. You have received Ksh1,500.00 from MARY NJERI 0722111222 on 17/12/26 at 9:00 AM New M-PESA balance is Ksh10,000.00.
    TJ1111AAAA Confirmed. You have received Ksh1,500.00 from MARY NJERI 0722111222 on 17/12/26 at 9:00 AM New M-PESA balance is Ksh10,000.00.
    TJ2222BBBB Confirmed. Ksh3,200.00 sent to NAIROBI WATER for account 884920 on 17/12/26 at 9:10 AM. New M-PESA balance is Ksh6,800.00.
  `;

  const report = store.reconcileMpesaBulk(bulk, 'Morning shift');
  assert.equal(report.addedCount, 2);
  assert.equal(report.duplicateCount, 1);
  assert.equal(report.netTotalKes, 4700);

  const receipt = store.findReceipt('tj1111aaaa');
  assert.equal(receipt.source, 'mpesa');
  assert.equal(receipt.receipt.counterparty, 'MARY NJERI');

  fs.rmSync(tmpFile, { force: true });
});
