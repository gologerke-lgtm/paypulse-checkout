import crypto from 'node:crypto';
import { normalizeKenyanPhone } from './mpesaReconcile.js';

export class DarajaClient {
  constructor(config = {}) {
    this.env = (config.env || process.env.DARAJA_ENV || 'sandbox').toLowerCase();
    this.consumerKey = config.consumerKey || process.env.DARAJA_CONSUMER_KEY || '';
    this.consumerSecret = config.consumerSecret || process.env.DARAJA_CONSUMER_SECRET || '';
    this.shortCode = config.shortCode || process.env.DARAJA_SHORTCODE || '174379';
    this.passkey = config.passkey || process.env.DARAJA_PASSKEY || 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919';
    this.transactionType = config.transactionType || process.env.DARAJA_TX_TYPE || 'CustomerPayBillOnline';
    this.callbackBaseUrl = (config.callbackBaseUrl || process.env.APP_URL || 'http://localhost:8400').replace(/\/$/, '');
    this.baseUrl = this.env === 'production'
      ? 'https://safaricom.co.ke'
      : 'https://safaricom.co.ke';
  }

  get isSandboxSimulated() {
    return !this.consumerKey || !this.consumerSecret;
  }

  formatTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return (
      date.getFullYear() +
      pad(date.getMonth() + 1) +
      pad(date.getDate()) +
      pad(date.getHours()) +
      pad(date.getMinutes()) +
      pad(date.getSeconds())
    );
  }

  buildPassword(timestamp) {
    return Buffer.from(`${this.shortCode}${this.passkey}${timestamp}`).toString('base64');
  }

  async getAccessToken() {
    if (this.isSandboxSimulated) {
      return 'simulated_daraja_token_' + crypto.randomBytes(6).toString('hex');
    }
    const auth = Buffer.from(`${this.consumerKey}:${this.consumerSecret}`).toString('base64');
    const res = await fetch(`${this.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${auth}` }
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Daraja OAuth failed (${res.status}): ${errText}`);
    }
    const data = await res.json();
    return data.access_token;
  }

  async initiateStkPush({ phone, amountKes, accountRef = 'PayPulse', description = 'Payment' }) {
    const normalizedPhone = normalizeKenyanPhone(phone);
    if (!normalizedPhone || normalizedPhone.length !== 12) {
      throw new Error('Valid Kenyan phone number required (e.g. 0712345678 or 254712345678)');
    }
    const amount = Math.round(Number(amountKes));
    if (!Number.isFinite(amount) || amount < 1) {
      throw new Error('Amount must be at least KES 1');
    }

    const timestamp = this.formatTimestamp();
    const password = this.buildPassword(timestamp);
    const callbackUrl = `${this.callbackBaseUrl}/api/daraja/stk-callback`;

    if (this.isSandboxSimulated) {
      const mockCode = 'TJ' + crypto.randomBytes(4).toString('hex').toUpperCase();
      return {
        simulated: true,
        MerchantRequestID: 'sim_mr_' + crypto.randomBytes(5).toString('hex'),
        CheckoutRequestID: 'ws_CO_' + timestamp + '_' + crypto.randomBytes(4).toString('hex'),
        ResponseCode: '0',
        ResponseDescription: 'Success. Request accepted for processing (Sandbox Simulation)',
        CustomerMessage: 'Success. Request accepted for processing',
        mockReceiptCode: mockCode,
        phone: normalizedPhone,
        amountKes: amount,
        accountRef: String(accountRef).slice(0, 12)
      };
    }

    const token = await this.getAccessToken();
    const payload = {
      BusinessShortCode: this.shortCode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: this.transactionType,
      Amount: amount,
      PartyA: normalizedPhone,
      PartyB: this.shortCode,
      PhoneNumber: normalizedPhone,
      CallBackURL: callbackUrl,
      AccountReference: String(accountRef || 'PayPulse').slice(0, 12),
      TransactionDesc: String(description || 'Payment').slice(0, 13)
    };

    const res = await fetch(`${this.baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!res.ok || data.ResponseCode !== '0') {
      throw new Error(data.errorMessage || data.ResponseDescription || 'STK Push failed');
    }
    return { simulated: false, ...data, phone: normalizedPhone, amountKes: amount, accountRef };
  }
}

export function parseStkCallback(body) {
  const stk = body?.Body?.stkCallback;
  if (!stk) return { ok: false, error: 'Missing Body.stkCallback payload' };

  if (Number(stk.ResultCode) !== 0) {
    return {
      ok: false,
      cancelled: true,
      resultCode: stk.ResultCode,
      error: stk.ResultDesc || 'STK transaction not completed'
    };
  }

  const items = stk.CallbackMetadata?.Item || [];
  const meta = {};
  for (const entry of items) {
    if (entry && entry.Name) meta[entry.Name] = entry.Value;
  }

  const code = String(meta.MpesaReceiptNumber || '').trim().toUpperCase();
  const amountKes = Number(meta.Amount || 0);
  const senderPhone = normalizeKenyanPhone(meta.PhoneNumber);

  if (!code || amountKes <= 0) {
    return { ok: false, error: 'Missing MpesaReceiptNumber or Amount in callback metadata' };
  }

  const receiptHash = crypto
    .createHash('sha256')
    .update(`${code}:${amountKes.toFixed(2)}:DARAJA_STK`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();

  return {
    ok: true,
    record: {
      code,
      amountKes,
      currency: 'KES',
      channel: 'DARAJA_STK',
      counterparty: senderPhone || 'M-PESA CUSTOMER',
      senderPhone,
      accountRef: stk.CheckoutRequestID || null,
      timestampRaw: String(meta.TransactionDate || new Date().toISOString()),
      balanceKes: null,
      isReversal: false,
      receiptHash,
      rawText: `Daraja STK ${code} KES ${amountKes} from ${senderPhone}`
    }
  };
}

export function parseC2bConfirmation(body) {
  const code = String(body?.TransID || '').trim().toUpperCase();
  const amountKes = Number(body?.TransAmount || 0);
  if (!code || !Number.isFinite(amountKes) || amountKes <= 0) {
    return { ok: false, error: 'Invalid Daraja C2B payload: missing TransID or TransAmount' };
  }

  const fullName = [body.FirstName, body.MiddleName, body.LastName]
    .filter(Boolean)
    .join(' ')
    .trim()
    .toUpperCase();
  const senderPhone = normalizeKenyanPhone(body.MSISDN);
  const accountRef = body.BillRefNumber ? String(body.BillRefNumber).trim() : null;
  const channel = accountRef ? 'DARAJA_C2B_PAYBILL' : 'DARAJA_C2B_TILL';

  const receiptHash = crypto
    .createHash('sha256')
    .update(`${code}:${amountKes.toFixed(2)}:${channel}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();

  return {
    ok: true,
    record: {
      code,
      amountKes,
      currency: 'KES',
      channel,
      counterparty: fullName || senderPhone || 'C2B CUSTOMER',
      senderPhone,
      accountRef,
      timestampRaw: String(body.TransTime || new Date().toISOString()),
      balanceKes: body.OrgAccountBalance ? Number(body.OrgAccountBalance) : null,
      isReversal: false,
      receiptHash,
      rawText: `Daraja C2B ${code} KES ${amountKes} ${fullName} ${accountRef || ''}`.trim()
    }
  };
}
