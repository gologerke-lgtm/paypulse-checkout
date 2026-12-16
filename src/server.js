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

    return sendJson(res, 404, { error: 'Route not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve('src/server.js')) {
  server.listen(PORT, () => {
    console.log(`PayPulse Checkout running on ${APP_URL} (sandbox=${!gateway.isConfigured()})`);
  });
}
