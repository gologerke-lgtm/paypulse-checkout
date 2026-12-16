import crypto from 'node:crypto';

export class PaymentGateway {
  constructor(secretKey = process.env.PAYSTACK_SECRET_KEY || '') {
    this.secretKey = secretKey;
    this.baseUrl = 'https://paystack.co';
  }

  isConfigured() {
    return Boolean(this.secretKey && !this.secretKey.includes('replace_with'));
  }

  verifyWebhookSignature(rawBody, signatureHeader) {
    if (!this.secretKey || !signatureHeader) return false;
    const expected = crypto
      .createHmac('sha512', this.secretKey)
      .update(rawBody)
      .digest('hex');

    const expectedBuf = Buffer.from(expected, 'utf8');
    const actualBuf = Buffer.from(String(signatureHeader), 'utf8');
    if (expectedBuf.length !== actualBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  async initializeCheckout({ email, amountKes, reference, callbackUrl, metadata = {}, channels = ['card', 'mobile_money'] }) {
    if (!this.isConfigured()) {
      // Local sandbox fallback when testing without live Paystack keys
      return {
        status: true,
        sandbox: true,
        data: {
          authorization_url: `${callbackUrl}?reference=${encodeURIComponent(reference)}&sandbox=1`,
          access_code: `sandbox_${crypto.randomBytes(6).toString('hex')}`,
          reference
        }
      };
    }

    const res = await fetch(`${this.baseUrl}/transaction/initialize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email,
        amount: Math.round(Number(amountKes) * 100), // Paystack expects subunits (cents)
        currency: 'KES',
        reference,
        callback_url: callbackUrl,
        channels,
        metadata
      })
    });

    const data = await res.json();
    if (!res.ok || !data.status) {
      throw new Error(data.message || 'Failed to initialize Paystack transaction');
    }
    return data;
  }

  async verifyTransaction(reference) {
    if (!this.isConfigured()) {
      return {
        status: true,
        sandbox: true,
        data: { status: 'success', reference, channel: 'mobile_money' }
      };
    }

    const res = await fetch(`${this.baseUrl}/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: {
        Authorization: `Bearer ${this.secretKey}`
      }
    });

    const data = await res.json();
    if (!res.ok || !data.status) {
      throw new Error(data.message || 'Verification failed');
    }
    return data;
  }
}
