import crypto from 'node:crypto';

export function normalizeKenyanPhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length === 12) return digits;
  if (digits.startsWith('0') && digits.length === 10) return '254' + digits.slice(1);
  return digits || null;
}

export function parseMpesaSms(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { ok: false, error: 'Empty SMS text' };
  }

  const text = rawText.replace(/\s+/g, ' ').trim();
  const codeMatch = text.match(/^([A-Z0-9]{10})\s+Confirmed\./i);
  if (!codeMatch) {
    return { ok: false, error: 'Invalid or missing 10-char M-Pesa confirmation code' };
  }
  const code = codeMatch[1].toUpperCase();

  const isReversal = /reversed/i.test(text);
  const amountMatch = text.match(/Ksh\s?([\d,]+(?:\.\d{1,2})?)/i);
  if (!amountMatch) {
    return { ok: false, error: 'Could not extract KES amount' };
  }
  const amountKes = parseFloat(amountMatch[1].replace(/,/g, ''));

  const dateMatch = text.match(/on\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\s+at\s+(\d{1,2}:\d{2}\s?[AP]M)/i);
  const timestampRaw = dateMatch ? `${dateMatch[1]} ${dateMatch[2]}` : null;

  const balanceMatch = text.match(/New M-PESA balance is Ksh\s?([\d,]+(?:\.\d{1,2})?)/i);
  const balanceKes = balanceMatch ? parseFloat(balanceMatch[1].replace(/,/g, '')) : null;

  let channel = 'UNKNOWN';
  let counterparty = null;
  let senderPhone = null;
  let accountRef = null;

  const receivedMatch = text.match(/received\s+Ksh[\d,.]+\s+from\s+([A-Z\s.'-]+?)\s+(0\d{9}|\+?254\d{9})\s+on/i);
  const paybillMatch = text.match(/sent\s+to\s+(.+?)\s+for\s+account\s+([^\s]+)\s+on/i);
  const tillMatch = text.match(/paid\s+to\s+(.+?)\.\s*on/i) || text.match(/paid\s+to\s+(.+?)\s+on\s+\d/i);

  if (isReversal) {
    channel = 'REVERSAL';
  } else if (receivedMatch) {
    channel = 'MPESA_RECEIVE';
    counterparty = receivedMatch[1].trim().toUpperCase();
    senderPhone = normalizeKenyanPhone(receivedMatch[2]);
  } else if (paybillMatch) {
    channel = 'MPESA_PAYBILL';
    counterparty = paybillMatch[1].trim().toUpperCase();
    accountRef = paybillMatch[2].trim();
  } else if (tillMatch) {
    channel = 'MPESA_TILL';
    counterparty = tillMatch[1].trim().toUpperCase();
  }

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
      counterparty,
      senderPhone,
      accountRef,
      timestampRaw,
      balanceKes,
      isReversal,
      receiptHash,
      rawText: text
    }
  };
}

export function reconcileBulkMpesa(bulkText, existingCodes = new Set()) {
  if (!bulkText || typeof bulkText !== 'string') {
    return { parsed: [], duplicates: [], rejected: [], netTotalKes: 0 };
  }

  const chunks = bulkText
    .split(/(?=\b[A-Z0-9]{10}\s+Confirmed\.)/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const seenInBatch = new Set();
  const parsed = [];
  const duplicates = [];
  const rejected = [];
  let netTotalKes = 0;

  for (const chunk of chunks) {
    const res = parseMpesaSms(chunk);
    if (!res.ok) {
      rejected.push({ raw: chunk, reason: res.error });
      continue;
    }

    const { code, amountKes, isReversal } = res.record;
    if (existingCodes.has(code) || seenInBatch.has(code)) {
      duplicates.push(res.record);
      continue;
    }

    seenInBatch.add(code);
    parsed.push(res.record);
    netTotalKes += isReversal ? -amountKes : amountKes;
  }

  return { parsed, duplicates, rejected, netTotalKes };
}
