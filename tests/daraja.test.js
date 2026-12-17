import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DarajaClient, parseStkCallback, parseC2bConfirmation } from '../src/daraja.js';
import { LedgerStore } from '../src/store.js';

test('DarajaClient initiates simulated STK Push and formats Base64 password', async () => {
  const client = new DarajaClient({ shortCode: '174379' });
  const res = await client.initiateStkPush({
    phone: '0712345678',
    amountKes: 1500,
    accountRef: 'HSE-B4'
  });
  assert.equal(res.simulated, true);
  assert.equal(res.ResponseCode, '0');
  assert.equal(res.phone, '254712345678');
  assert.ok(res.mockReceiptCode.startsWith('TJ'));
});

test('Parses Daraja STK callback & C2B Paybill IPN into verified LedgerStore receipts idempotently', () => {
  const tmpFile = path.join(os.tmpdir(), `pp_daraja_${Date.now()}.json`);
  const store = new LedgerStore(tmpFile);

  // 1. STK Push Callback
  const stkPayload = {
    Body: {
      stkCallback: {
        MerchantRequestID: '29115-34620561-1',
        CheckoutRequestID: 'ws_CO_17122026114500',
        ResultCode: 0,
        ResultDesc: 'The service request is processed successfully.',
        CallbackMetadata: {
          Item: [
            { Name: 'Amount', Value: 2500 },
            { Name: 'MpesaReceiptNumber', Value: 'TJ77STK999' },
            { Name: 'TransactionDate', Value: 20261217114500 },
            { Name: 'PhoneNumber', Value: 254712345678 }
          ]
        }
      }
    }
  };

  const stkParsed = parseStkCallback(stkPayload);
  assert.equal(stkParsed.ok, true);
  const firstSave = store.recordVerifiedMpesaReceipt(stkParsed.record, 'STK Auto');
  assert.equal(firstSave.duplicate, false);

  // Replay same STK callback -> must be flagged as duplicate
  const replaySave = store.recordVerifiedMpesaReceipt(stkParsed.record, 'STK Auto');
  assert.equal(replaySave.duplicate, true);

  // 2. C2B Paybill IPN Confirmation
  const c2bPayload = {
    TransactionType: 'Pay Bill',
    TransID: 'TJ88C2B111',
    TransTime: '20261217115000',
    TransAmount: '4500.00',
    BusinessShortCode: '600988',
    BillRefNumber: 'APT-12A',
    OrgAccountBalance: '45000.00',
    MSISDN: '254722334455',
    FirstName: 'GRACE',
    LastName: 'WANJIKU'
  };

  const c2bParsed = parseC2bConfirmation(c2bPayload);
  assert.equal(c2bParsed.ok, true);
  assert.equal(c2bParsed.record.channel, 'DARAJA_C2B_PAYBILL');
  assert.equal(c2bParsed.record.accountRef, 'APT-12A');

  store.recordVerifiedMpesaReceipt(c2bParsed.record, 'C2B Auto');
  const lookup = store.findReceipt('TJ88C2B111');
  assert.equal(lookup.receipt.counterparty, 'GRACE WANJIKU');

  fs.rmSync(tmpFile, { force: true });
});
