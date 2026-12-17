import { DarajaClient, parseStkCallback, parseC2bConfirmation } from './daraja.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LedgerStore } from './store.js';
import { PaymentGateway } from './gateway.js';
import { RateLimiter } from './rateLimit.js';

if (fs.existsSync('.env')) {
  for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const PORT = Number(process.env.PORT || 8400);
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
const ADMIN_TOKEN = process.env.MERCHANT_ADMIN_TOKEN || 'pp_admin_secret_123';

const daraja = new DarajaClient({ callbackBaseUrl: APP_URL });
const store = new LedgerStore();
const gateway = new PaymentGateway(process.env.PAYSTACK_SECRET_KEY);
const limiter = new RateLimiter({
  windowMs: 60_000,
  maxRequests: Number(process.env.RATE_LIMIT_MAX || 60)
});

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-token'
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function isAuthorizedAdmin(req) {
  const headerToken = req.headers['x-admin-token'] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  return headerToken === ADMIN_TOKEN;
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, APP_URL);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-token'
    });
    return res.end();
  }

  try {
    if (pathname.startsWith('/api/')) {
      const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local';
      const rl = limiter.check(String(ip));
      if (!rl.allowed) return sendJson(res, 429, { error: 'Too many requests, try again shortly' });
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'paypulse-checkout',
        sandboxMode: !gateway.isConfigured(),
        timestamp: new Date().toISOString()
      });
    }

    if (req.method === 'GET' && pathname === '/api/products') {
      return sendJson(res, 200, { products: store.listProducts() });
    }

    if (req.method === 'POST' && pathname === '/api/checkout') {
      const payload = JSON.parse((await readBody(req)) || '{}');
      const { productSlug, email, phone, channel = 'mobile_money', customAmountKes } = payload;

      const product = store.getProductBySlug(productSlug);
      if (!product) return sendJson(res, 404, { error: 'Product not found' });
      if (!email || !email.includes('@')) return sendJson(res, 400, { error: 'Valid buyer email is required' });

      const amountKes = customAmountKes ? Math.max(50, Number(customAmountKes)) : product.priceKes;
      const reference = `PP_${Date.now()}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      store.createPendingTransaction({
        reference,
        productId: product.id,
        email: email.trim().toLowerCase(),
        phone: phone ? phone.trim() : null,
        amountKes,
        channel
      });

      const initRes = await gateway.initializeCheckout({
        email: email.trim().toLowerCase(),
        amountKes,
        reference,
        callbackUrl: `${APP_URL}/checkout/callback`,
        channels: channel === 'card' ? ['card'] : ['mobile_money', 'card'],
        metadata: { productId: product.id, productSlug: product.slug, phone: phone || '' }
      });

      return sendJson(res, 200, {
        reference,
        amountKes,
        currency: 'KES',
        sandbox: Boolean(initRes.sandbox),
        checkoutUrl: initRes.data.authorization_url
      });
    }

    if (req.method === 'POST' && pathname === '/api/webhooks/paystack') {
      const rawBody = await readBody(req);
      const signature = req.headers['x-paystack-signature'];

      if (gateway.isConfigured() && !gateway.verifyWebhookSignature(rawBody, signature)) {
        store.logWebhook({ event: 'invalid_signature', status: 'rejected' });
        return sendJson(res, 401, { error: 'Invalid webhook signature' });
      }

      const event = JSON.parse(rawBody || '{}');
      store.logWebhook({
        event: event.event || 'unknown',
        reference: event.data?.reference || null,
        status: 'received'
      });

      if (event.event === 'charge.success' && event.data?.reference) {
        const result = store.fulfillTransaction(event.data.reference, {
          channel: event.data.channel,
          gatewayId: event.data.id
        });
        return sendJson(res, 200, { received: true, fulfilled: Boolean(result) });
      }

      return sendJson(res, 200, { received: true });
    }

    if (req.method === 'GET' && pathname === '/checkout/callback') {
      const reference = url.searchParams.get('reference');
      if (!reference) return sendHtml(res, 400, '<h1>Missing transaction reference</h1>');

      const verification = await gateway.verifyTransaction(reference);
      if (verification.data?.status !== 'success') {
        return sendHtml(res, 402, `<h1>Payment not completed (${verification.data?.status || 'pending'})</h1>`);
      }

      const fulfilled = store.fulfillTransaction(reference, {
        channel: verification.data.channel || 'mobile_money',
        verifiedAt: new Date().toISOString()
      });

      if (!fulfilled) {
        return sendHtml(res, 404, '<h1>Transaction reference not found in ledger</h1>');
      }

      const { transaction, license } = fulfilled;
      const product = store.getProductBySlug(transaction.productId);

      return sendHtml(res, 200, `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Receipt & License — PayPulse</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b0f19; color: #f1f5f9; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1rem; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 16px; max-width: 480px; width: 100%; padding: 2rem; box-shadow: 0 20px 40px rgba(0,0,0,.4); }
    .badge { display: inline-block; background: #064e3b; color: #34d399; padding: 4px 12px; border-radius: 999px; font-size: .8rem; font-weight: 600; }
    .key-box { background: #030712; border: 1px dashed #38bdf8; padding: 1rem; border-radius: 10px; font-family: monospace; font-size: 1.1rem; color: #38bdf8; text-align: center; margin: 1.2rem 0; user-select: all; }
    .btn { display: block; text-align: center; background: #10b981; color: #052e16; font-weight: 700; text-decoration: none; padding: .85rem; border-radius: 10px; margin-top: 1rem; }
    .meta { color: #94a3b8; font-size: .9rem; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">PAID • KES ${transaction.amountKes.toLocaleString()}</span>
    <h2 style="margin: .75rem 0 .25rem;">${product?.name || 'Digital Purchase'}</h2>
    <p class="meta">Receipt Ref: <code>${transaction.reference}</code><br>Sent to: <strong>${transaction.email}</strong></p>
    <div class="key-box">${license.key}</div>
    <p class="meta">Save this license key. You can verify it anytime via <code>/api/licenses/verify?key=${license.key}</code>.</p>
    ${product?.downloadUrl ? `<a class="btn" href="${product.downloadUrl}" target="_blank">Access Digital Download &rarr;</a>` : ''}
    <a href="/" style="display:block;text-align:center;color:#94a3b8;margin-top:1rem;font-size:.85rem;">&larr; Back to Storefront</a>
  </div>
</body>
</html>`);
    }

    if (req.method === 'GET' && pathname === '/api/licenses/verify') {
      const key = url.searchParams.get('key') || '';
      const result = store.verifyLicense(key.trim().toUpperCase());
      return sendJson(res, result.valid ? 200 : 404, result);
    }

    if (req.method === 'POST' && pathname === '/api/licenses/activate') {
      const payload = JSON.parse((await readBody(req)) || '{}');
      const key = String(payload.key || '').trim().toUpperCase();
      const deviceId = String(payload.deviceId || 'default').trim();
      const result = store.activateLicense(key, deviceId);
      return sendJson(res, result.activated ? 200 : 400, result);
    }

    if (req.method === 'POST' && pathname === '/api/admin/licenses/revoke') {
      if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized admin token' });
      const payload = JSON.parse((await readBody(req)) || '{}');
      const ok = store.revokeLicense(String(payload.key || '').trim().toUpperCase());
      return sendJson(res, ok ? 200 : 404, { revoked: ok });
    }

    if (req.method === 'GET' && pathname === '/api/admin/stats') {
      if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized admin token' });
      return sendJson(res, 200, store.getDashboardStats());
    }

    if (req.method === 'POST' && pathname === '/api/admin/products') {
      if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized admin token' });
      const payload = JSON.parse((await readBody(req)) || '{}');
      if (!payload.name || !payload.priceKes) {
        return sendJson(res, 400, { error: 'Product name and priceKes are required' });
      }
      const created = store.createProduct(payload);
      return sendJson(res, 201, { product: created });
    }

    if (req.method === 'GET') {
      const fileMap = {
        '/': 'index.html',
        '/dashboard': 'dashboard.html',
        '/widget.js': 'widget.js'
      };
      const target = fileMap[pathname];
      if (target) {
        const fullPath = path.join(path.resolve('public'), target);
        if (fs.existsSync(fullPath)) {
          const ext = path.extname(fullPath);
          const mime = ext === '.js' ? 'application/javascript' : 'text/html';
          res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8` });
          return res.end(fs.readFileSync(fullPath));
        }
      }
    }

    return
    if (req.method === 'POST' && pathname === '/api/merchants/register') {
      const payload = JSON.parse((await readBody(req)) || '{}');
      try {
        const merchant = store.registerMerchant(payload);
        return sendJson(res, 201, { merchant });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (req.method === 'GET' && pathname === '/api/merchants/me') {
      const token = req.headers['x-merchant-token'] || url.searchParams.get('token');
      const merchant = store.getMerchantByToken(token);
      if (!merchant) return sendJson(res, 401, { error: 'Invalid merchant token' });
      return sendJson(res, 200, { merchant });
    }

    
    if (req.method === 'POST' && pathname === '/api/daraja/stk-push') {
      const adminOk = isAuthorizedAdmin(req);
      const merchantToken = req.headers['x-merchant-token'];
      const merchant = !adminOk ? store.getMerchantByToken(merchantToken) : null;
      if (!adminOk && !merchant) {
        return sendJson(res, 401, { error: 'Unauthorized admin or merchant token' });
      }
      const payload = JSON.parse((await readBody(req)) || '{}');
      try {
        const stkRes = await daraja.initiateStkPush({
          phone: payload.phone,
          amountKes: payload.amountKes,
          accountRef: payload.accountRef || (merchant ? merchant.businessName : 'PayPulse'),
          description: payload.description || 'M-Pesa Payment'
        });
        // In sandbox simulation mode, optionally auto-record if simulateConfirm is true
        if (stkRes.simulated && payload.simulateConfirm) {
          const simCallback = {
            Body: {
              stkCallback: {
                MerchantRequestID: stkRes.MerchantRequestID,
                CheckoutRequestID: stkRes.CheckoutRequestID,
                ResultCode: 0,
                ResultDesc: 'The service request is processed successfully.',
                CallbackMetadata: {
                  Item: [
                    { Name: 'Amount', Value: stkRes.amountKes },
                    { Name: 'MpesaReceiptNumber', Value: stkRes.mockReceiptCode },
                    { Name: 'TransactionDate', Value: Number(daraja.formatTimestamp()) },
                    { Name: 'PhoneNumber', Value: Number(stkRes.phone) }
                  ]
                }
              }
            }
          };
          const parsed = parseStkCallback(simCallback);
          if (parsed.ok) {
            store.recordVerifiedMpesaReceipt(parsed.record, payload.note || 'Daraja STK Push');
          }
        }
        return sendJson(res, 200, stkRes);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/api/daraja/stk-callback') {
      const payload = JSON.parse((await readBody(req)) || '{}');
      const parsed = parseStkCallback(payload);
      if (!parsed.ok) {
        return sendJson(res, 200, { ResultCode: 0, ResultDesc: 'Callback logged', detail: parsed.error });
      }
      const saved = store.recordVerifiedMpesaReceipt(parsed.record, 'Daraja STK Auto-IPN');
      return sendJson(res, 200, { ResultCode: 0, ResultDesc: 'Accepted', duplicate: saved.duplicate, code: saved.receipt.code });
    }

    if (req.method === 'POST' && pathname === '/api/daraja/c2b/validation') {
      return sendJson(res, 200, { ResultCode: 0, ResultDesc: 'Accepted' });
    }

    if (req.method === 'POST' && pathname === '/api/daraja/c2b/confirmation') {
      const payload = JSON.parse((await readBody(req)) || '{}');
      const parsed = parseC2bConfirmation(payload);
      if (!parsed.ok) {
        return sendJson(res, 400, { ResultCode: 'C2B00011', ResultDesc: parsed.error });
      }
      const saved = store.recordVerifiedMpesaReceipt(parsed.record, 'Daraja C2B Auto-IPN');
      return sendJson(res, 200, { ResultCode: 0, ResultDesc: 'Success', duplicate: saved.duplicate, code: saved.receipt.code });
    }

    
    if (req.method === 'GET' && pathname === '/api/admin/export') {
      if (!isAuthorizedAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized admin token' });
      const stats = store.getDashboardStats();
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="paypulse-backup-' + new Date().toISOString().slice(0, 10) + '.json"'
      });
      return res.end(JSON.stringify({ exportedAt: new Date().toISOString(), ...stats }, null, 2));
    }

    if (req.method === 'POST' && pathname === '/api/admin/reconcile-mpesa') {
      const adminOk = isAuthorizedAdmin(req);
      const merchantToken = req.headers['x-merchant-token'];
      const merchant = !adminOk ? store.getMerchantByToken(merchantToken) : null;
      if (!adminOk && !merchant) {
        return sendJson(res, 401, { error: 'Unauthorized admin or merchant token' });
      }
      const payload = JSON.parse((await readBody(req)) || '{}');
      if (!payload.smsText) return sendJson(res, 400, { error: 'smsText is required' });

      if (merchant) {
        const quota = store.consumeMerchantQuota(merchant.id, 1);
        if (!quota.allowed) {
          return sendJson(res, 402, {
            error: quota.reason,
            upgradeRequired: true,
            upgradePriceKes: 1000,
            merchantEmail: merchant.email
          });
        }
      }

      const result = store.reconcileMpesaBulk(payload.smsText, payload.note || (merchant ? merchant.businessName : ''));
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && pathname.startsWith('/api/receipts/')) {
      const code = decodeURIComponent(pathname.slice('/api/receipts/'.length));
      const found = store.findReceipt(code);
      if (!found) return sendJson(res, 404, { verified: false, error: 'Receipt not found' });
      return sendJson(res, 200, { verified: true, ...found });
    }

    if (req.method === 'GET' && pathname.startsWith('/receipt/')) {
      const code = decodeURIComponent(pathname.slice('/receipt/'.length));
      const found = store.findReceipt(code);
      if (!found) return sendHtml(res, 404, '<h1>Receipt not found or unverified</h1>');
      const r = found.receipt;
      const amount = Number(r.amountKes || 0).toLocaleString();
      const refCode = r.code || r.reference;
      const payer = r.counterparty || r.email || 'Verified Customer';
      const channel = r.channel || 'MPESA';
      const hash = r.receiptHash || r.id || 'VERIFIED';
      const shareText = encodeURIComponent(`Payment Confirmed: KES ${amount} (Ref: ${refCode}). Verify receipt: ${APP_URL}/receipt/${refCode}`);
      return sendHtml(res, 200, `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Official Receipt ${refCode} – PayPulse</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b0f19; color: #f1f5f9; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1rem; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 16px; max-width: 440px; width: 100%; padding: 2rem; box-shadow: 0 20px 40px rgba(0,0,0,.45); }
    .badge { display: inline-block; background: #064e3b; color: #34d399; padding: 5px 14px; border-radius: 999px; font-size: .8rem; font-weight: 700; letter-spacing: .04em; }
    .amount { font-size: 2.25rem; font-weight: 800; margin: .75rem 0 .25rem; color: #fff; }
    .row { display: flex; justify-content: space-between; padding: .65rem 0; border-bottom: 1px solid #1f2937; font-size: .92rem; }
    .row span:first-child { color: #94a3b8; }
    .hash { background: #030712; border: 1px dashed #38bdf8; color: #38bdf8; padding: .75rem; border-radius: 10px; font-family: monospace; text-align: center; margin: 1.25rem 0; font-size: .9rem; }
    .btn { display: block; text-align: center; background: #22c55e; color: #052e16; font-weight: 700; text-decoration: none; padding: .9rem; border-radius: 10px; margin-top: 1rem; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">✓ VERIFIED PAYMENT RECEIPT</span>
    <div class="amount">KES ${amount}</div>
    <p style="color:#94a3b8;margin-top:0">Official Digital Proof of Payment</p>
    <div class="row"><span>M-Pesa / Ref Code</span><strong>${refCode}</strong></div>
    <div class="row"><span>Payer / Account</span><strong>${payer}</strong></div>
    <div class="row"><span>Channel</span><strong>${channel}</strong></div>
    ${r.accountRef ? `<div class="row"><span>Account No.</span><strong>${r.accountRef}</strong></div>` : ''}
    ${r.timestampRaw ? `<div class="row"><span>M-Pesa Time</span><strong>${r.timestampRaw}</strong></div>` : ''}
    <div class="hash">Verification Seal: ${hash}</div>
    <a class="btn" href="https://wa.me{shareText}" target="_blank">Share Receipt on WhatsApp &rarr;</a>
  </div>
</body>
</html>`);
    }
 sendJson(res, 404, { error: 'Route not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve('src/server.js')) {
  server.listen(PORT, () => {
    console.log(`PayPulse Checkout running on ${APP_URL} (sandbox=${!gateway.isConfigured()})`);
  });
}
