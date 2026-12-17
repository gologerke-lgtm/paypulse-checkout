import { reconcileBulkMpesa } from "./mpesaReconcile.js";
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = path.resolve('data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_STATE = {
  products: [
    {
      id: 'prod_starter_kit',
      slug: 'node-api-starter',
      name: 'Zero-Dep Node.js API & Webhook Starter Kit',
      description: 'Production-ready Node.js boilerplate with Paystack, M-Pesa, JWT auth, and rate limiting.',
      priceKes: 1500,
      currency: 'KES',
      downloadUrl: 'https://github.com',
      active: true,
      createdAt: new Date().toISOString()
    }
  ],
  transactions: [],
  licenses: [],
  webhookLogs: [],
  mpesaReceipts: [],
  merchants: []
};

export class LedgerStore {
  constructor(filePath = STORE_PATH) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      this.#write(DEFAULT_STATE);
    }
  }

  #read() {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  #write(state) {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  listProducts() {
    return this.#read().products.filter((p) => p.active);
  }

  getProductBySlug(slug) {
    return this.#read().products.find((p) => p.slug === slug || p.id === slug) || null;
  }

  createProduct({ name, slug, description, priceKes, downloadUrl = '' }) {
    const state = this.#read();
    const cleanSlug = (slug || name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    if (state.products.some((p) => p.slug === cleanSlug)) {
      throw new Error(`Product slug "${cleanSlug}" already exists`);
    }

    const product = {
      id: `prod_${crypto.randomBytes(6).toString('hex')}`,
      slug: cleanSlug,
      name,
      description: description || '',
      priceKes: Number(priceKes),
      currency: 'KES',
      downloadUrl,
      active: true,
      createdAt: new Date().toISOString()
    };

    state.products.push(product);
    this.#write(state);
    return product;
  }

  createPendingTransaction({ reference, productId, email, phone, amountKes, channel }) {
    const state = this.#read();
    const existing = state.transactions.find((t) => t.reference === reference);
    if (existing) return existing;

    const tx = {
      id: `tx_${crypto.randomBytes(6).toString('hex')}`,
      reference,
      productId,
      email,
      phone: phone || null,
      amountKes: Number(amountKes),
      channel: channel || 'paystack',
      status: 'pending',
      licenseKey: null,
      createdAt: new Date().toISOString(),
      paidAt: null
    };

    state.transactions.push(tx);
    this.#write(state);
    return tx;
  }

  fulfillTransaction(reference, gatewayMeta = {}) {
    const state = this.#read();
    const tx = state.transactions.find((t) => t.reference === reference);
    if (!tx) return null;

    // Idempotency guard: if already paid, return existing transaction + license
    if (tx.status === 'success') {
      const existingLicense = state.licenses.find((l) => l.transactionRef === reference);
      return { transaction: tx, license: existingLicense, alreadyProcessed: true };
    }

    const rawKey = `PP-${crypto.randomBytes(3).toString('hex').toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const downloadToken = crypto.randomBytes(16).toString('hex');

    tx.status = 'success';
    tx.paidAt = new Date().toISOString();
    tx.licenseKey = rawKey;
    tx.gatewayMeta = gatewayMeta;

    const license = {
      key: rawKey,
      productId: tx.productId,
      transactionRef: tx.reference,
      buyerEmail: tx.email,
      downloadToken,
      status: 'active',
      activations: 0,
      maxActivations: 3,
      createdAt: tx.paidAt
    };

    state.licenses.push(license);
    this.#write(state);
    return { transaction: tx, license, alreadyProcessed: false };
  }

  verifyLicense(key) {
    const state = this.#read();
    const lic = state.licenses.find((l) => l.key === key);
    if (!lic) return { valid: false, reason: 'License key not found' };
    if (lic.status !== 'active') return { valid: false, reason: 'License revoked' };

    const product = state.products.find((p) => p.id === lic.productId);
    return {
      valid: true,
      key: lic.key,
      buyerEmail: lic.buyerEmail,
      productName: product ? product.name : 'Digital Product',
      downloadUrl: product ? product.downloadUrl : null,
      activations: lic.activations,
      maxActivations: lic.maxActivations,
      issuedAt: lic.createdAt
    };
  }

  
  activateLicense(key, deviceId = "default-device") {
    const state = this.#read();
    const lic = state.licenses.find((l) => l.key === key);
    if (!lic) return { activated: false, reason: "License key not found" };
    if (lic.status !== "active") return { activated: false, reason: "License revoked" };

    lic.devices = lic.devices || [];
    if (!lic.devices.includes(deviceId)) {
      if (lic.devices.length >= lic.maxActivations) {
        return { activated: false, reason: `Max activations reached (${lic.maxActivations}/${lic.maxActivations})` };
      }
      lic.devices.push(deviceId);
      lic.activations = lic.devices.length;
      this.#write(state);
    }
    return { activated: true, key: lic.key, activations: lic.activations, maxActivations: lic.maxActivations };
  }

  revokeLicense(key) {
    const state = this.#read();
    const lic = state.licenses.find((l) => l.key === key);
    if (!lic) return false;
    lic.status = "revoked";
    this.#write(state);
    return true;
  }

  logWebhook(entry) {
    const state = this.#read();
    state.webhookLogs.unshift({
      id: `wh_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...entry
    });
    state.webhookLogs = state.webhookLogs.slice(0, 50);
    this.#write(state);
  }

  reconcileMpesaBulk(rawText, note = "") {
    const state = this.#read();
    state.mpesaReceipts = state.mpesaReceipts || [];
    const existingCodes = new Set(state.mpesaReceipts.map((r) => r.code));
    const report = reconcileBulkMpesa(rawText, existingCodes);
    const now = new Date().toISOString();

    for (const item of report.parsed) {
      state.mpesaReceipts.push({
        ...item,
        note: String(note || "").trim() || null,
        reconciledAt: now
      });
    }
    this.#write(state);
    return {
      addedCount: report.parsed.length,
      duplicateCount: report.duplicates.length,
      rejectedCount: report.rejected.length,
      netTotalKes: report.netTotalKes,
      parsed: report.parsed,
      duplicates: report.duplicates,
      rejected: report.rejected
    };
  }

  
  recordVerifiedMpesaReceipt(record, note = '') {
    const state = this.#read();
    state.mpesaReceipts = state.mpesaReceipts || [];
    const code = String(record?.code || '').toUpperCase();
    if (!code) throw new Error('Invalid receipt record');
    const existing = state.mpesaReceipts.find((r) => r.code === code);
    if (existing) return { duplicate: true, receipt: existing };

    const saved = {
      ...record,
      code,
      note: String(note || '').trim() || null,
      reconciledAt: new Date().toISOString()
    };
    state.mpesaReceipts.push(saved);
    this.#write(state);
    return { duplicate: false, receipt: saved };
  }

  findReceipt(codeOrRef) {
    const state = this.#read();
    const q = String(codeOrRef || "").trim().toUpperCase();
    const mpesa = (state.mpesaReceipts || []).find((r) => r.code === q);
    if (mpesa) return { source: "mpesa", receipt: mpesa };
    const tx = (state.transactions || []).find((t) => t.reference.toUpperCase() === q && t.status === "success");
    if (tx) return { source: "checkout", receipt: tx };
    return null;
  }

  
  registerMerchant({ businessName, email, phone }) {
    const state = this.#read();
    state.merchants = state.merchants || [];
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!businessName || !normalizedEmail) {
      throw new Error('businessName and email are required');
    }
    const existing = state.merchants.find((m) => m.email === normalizedEmail);
    if (existing) return existing;

    const merchant = {
      id: 'mer_' + crypto.randomBytes(6).toString('hex'),
      apiToken: 'ppm_' + crypto.randomBytes(16).toString('hex'),
      businessName: String(businessName).trim(),
      email: normalizedEmail,
      phone: String(phone || '').trim(),
      plan: 'free',
      freeQuotaUsed: 0,
      freeQuotaLimit: 5,
      proExpiresAt: null,
      createdAt: new Date().toISOString()
    };
    state.merchants.push(merchant);
    this.#write(state);
    return merchant;
  }

  getMerchantByToken(token) {
    if (!token) return null;
    const state = this.#read();
    const m = (state.merchants || []).find((x) => x.apiToken === token);
    if (!m) return null;
    const isProActive = m.plan === 'pro' && m.proExpiresAt && new Date(m.proExpiresAt) > new Date();
    return { ...m, isProActive };
  }

  upgradeMerchantToPro(email, days = 30) {
    const state = this.#read();
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const m = (state.merchants || []).find((x) => x.email === normalizedEmail);
    if (!m) return null;
    const base = m.proExpiresAt && new Date(m.proExpiresAt) > new Date() ? new Date(m.proExpiresAt) : new Date();
    base.setDate(base.getDate() + days);
    m.plan = 'pro';
    m.proExpiresAt = base.toISOString();
    this.#write(state);
    return m;
  }

  consumeMerchantQuota(merchantId, count = 1) {
    const state = this.#read();
    const m = (state.merchants || []).find((x) => x.id === merchantId);
    if (!m) return { allowed: false, reason: 'Merchant not found' };
    const isPro = m.plan === 'pro' && m.proExpiresAt && new Date(m.proExpiresAt) > new Date();
    if (isPro) return { allowed: true, plan: 'pro' };
    if ((m.freeQuotaUsed || 0) + count > (m.freeQuotaLimit || 5)) {
      return {
        allowed: false,
        plan: 'free',
        used: m.freeQuotaUsed,
        limit: m.freeQuotaLimit,
        reason: 'Free tier limit (5 reconciliations) reached. Upgrade to Pro (KES 1,000/mo) for unlimited access.'
      };
    }
    m.freeQuotaUsed = (m.freeQuotaUsed || 0) + count;
    this.#write(state);
    return { allowed: true, plan: 'free', remaining: m.freeQuotaLimit - m.freeQuotaUsed };
  }

  getDashboardStats() {
    const state = this.#read();
    const paid = state.transactions.filter((t) => t.status === 'success');
    const totalRevenueKes = paid.reduce((sum, t) => sum + t.amountKes, 0);
    const mpesaList = state.mpesaReceipts || [];
    const mpesaReconciledKes = mpesaList.reduce((sum, r) => sum + (r.isReversal ? -r.amountKes : r.amountKes), 0);
    return {
      totalRevenueKes,
      mpesaReconciledKes,
      mpesaCount: mpesaList.length,
      merchantCount: (state.merchants || []).length,
      recentMpesaReceipts: mpesaList.slice(-20).reverse(),
      totalSales: paid.length,
      pendingCount: state.transactions.filter((t) => t.status === 'pending').length,
      activeLicenses: state.licenses.filter((l) => l.status === 'active').length,
      products: state.products,
      recentTransactions: state.transactions.slice(-15).reverse(),
      recentWebhooks: state.webhookLogs.slice(0, 10)
    };
  }
}
