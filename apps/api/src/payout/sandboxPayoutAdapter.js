'use strict';

// Deterministic SIMULATED payout-partner adapter for dev, CI, and testnet (#1241).
// Never moves real funds and is refused on production Stellar mainnet by payout/index.js.

const crypto = require('node:crypto');
const money = require('../utils/money');
const { PAYOUT_STATUSES, assertPayoutAdapter } = require('./payoutAdapter');

const SIGNATURE_HEADER = 'x-payout-signature';
const TIMESTAMP_HEADER = 'x-payout-timestamp';
const DEFAULT_TOLERANCE_SECONDS = 300;
const DEFAULT_QUOTE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_FEE_BPS = 50;

const DEFAULT_SANDBOX_RATES = Object.freeze({
  'USDC:NGN': '1600.00',
  'XLM:NGN': '480.00',
  'USD:NGN': '1600.00',
  'USDC:GHS': '15.50',
  'XLM:GHS': '4.65',
  'USDC:KES': '130.00',
  'XLM:KES': '39.00',
});

const SANDBOX_MAGIC_ACCOUNTS = Object.freeze({
  FAILED: '0000000000',
  SLOW: '1111111111',
  REVERSED: '2222222222',
  PENDING: '3333333333',
});

const assertDecimalStringInput = (value, label) => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty decimal string, never a float.`);
  }
  return value.trim();
};

const readHeader = (headers, targetName) => {
  if (!headers || typeof headers !== 'object') return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === targetName.toLowerCase());
  if (!key) return undefined;
  const value = headers[key];
  return Array.isArray(value) ? value[0] : value;
};

/**
 * Signs a raw callback payload using HMAC-SHA256 over `${timestamp}.${rawBody}`.
 */
const signSandboxConfirmation = ({ secret, timestamp, rawBody }) => {
  if (!secret || typeof secret !== 'string') {
    throw new Error('PAYOUT_SANDBOX_SECRET is required to sign or verify sandbox callbacks.');
  }
  const bodyText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const mac = crypto.createHmac('sha256', secret).update(`${timestamp}.${bodyText}`).digest('hex');
  return `sha256=${mac}`;
};

/**
 * Helper for tests to build a signed callback request `{ rawBody, headers, payload }`.
 */
const buildSignedSandboxCallback = ({
  secret,
  eventId,
  partnerReference,
  reference,
  status = 'paid',
  targetAmount,
  targetCurrency = 'NGN',
  failureReason,
  timestamp,
  now = Date.now(),
}) => {
  const ts = String(timestamp ?? Math.floor(now / 1000));
  const payload = {
    simulated: true,
    eventId: eventId || `sbx_evt_${partnerReference}_${status}`,
    partnerReference,
    ...(reference ? { reference } : {}),
    status,
    ...(targetAmount !== undefined ? { targetAmount } : {}),
    ...(targetAmount !== undefined ? { targetCurrency } : {}),
    ...(failureReason ? { failureReason } : {}),
    updatedAt: new Date(Number(ts) * 1000).toISOString(),
  };
  const rawBody = JSON.stringify(payload);
  return {
    payload,
    rawBody,
    headers: {
      'content-type': 'application/json',
      [TIMESTAMP_HEADER]: ts,
      [SIGNATURE_HEADER]: signSandboxConfirmation({ secret, timestamp: ts, rawBody }),
    },
  };
};

const outcomeForAccount = (accountNumber) => {
  if (accountNumber === SANDBOX_MAGIC_ACCOUNTS.FAILED) {
    return { status: 'failed', failureReason: 'SANDBOX_ACCOUNT_REJECTED' };
  }
  if (accountNumber === SANDBOX_MAGIC_ACCOUNTS.SLOW) {
    return { status: 'processing', failureReason: undefined };
  }
  if (accountNumber === SANDBOX_MAGIC_ACCOUNTS.REVERSED) {
    return { status: 'reversed', failureReason: 'SANDBOX_PAYOUT_REVERSED' };
  }
  if (accountNumber === SANDBOX_MAGIC_ACCOUNTS.PENDING) {
    return { status: 'pending', failureReason: undefined };
  }
  return { status: 'paid', failureReason: undefined };
};

function createSandboxPayoutAdapter({
  secret = process.env.PAYOUT_SANDBOX_SECRET,
  rates = DEFAULT_SANDBOX_RATES,
  feeBps = DEFAULT_FEE_BPS,
  quoteTtlMs = DEFAULT_QUOTE_TTL_MS,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
  now = () => Date.now(),
} = {}) {
  const quotes = new Map();
  const payoutsByReference = new Map();
  const payoutsByPartnerRef = new Map();
  let quoteCounter = 0;

  const quote = async ({ sourceAsset, sourceAmount, targetCurrency }) => {
    const rawAmount = assertDecimalStringInput(sourceAmount, 'sourceAmount');
    const srcRule = money.getAssetRule(sourceAsset);
    const tgtRule = money.getAssetRule(targetCurrency);
    const normalizedSource = money.assertValidAmount(rawAmount, srcRule.code);
    const pairKey = `${srcRule.code}:${tgtRule.code}`;
    const rate = srcRule.code === tgtRule.code ? '1.00' : rates[pairKey];
    if (!rate) {
      throw new Error(`Unsupported sandbox payout corridor: ${pairKey}`);
    }

    const grossTarget = money.convert({
      amount: normalizedSource,
      sourceAsset: srcRule.code,
      targetAsset: tgtRule.code,
      rate,
    });
    const fee = money.percentage(grossTarget, tgtRule.code, feeBps);
    const targetAmount = money.assertValidAmount(
      money.subtract(grossTarget, fee, tgtRule.code),
      tgtRule.code,
    );

    quoteCounter += 1;
    const issuedAt = now();
    const digest = crypto
      .createHash('sha256')
      .update(`${pairKey}:${normalizedSource}:${quoteCounter}`)
      .digest('hex')
      .slice(0, 12);
    const quoteId = `sbx_qt_${digest}`;
    const expiresAt = new Date(issuedAt + quoteTtlMs).toISOString();

    const record = {
      simulated: true,
      quoteId,
      sourceAsset: srcRule.code,
      sourceAmount: normalizedSource,
      targetCurrency: tgtRule.code,
      rate,
      targetAmount,
      fee,
      expiresAt,
      expiresAtMs: issuedAt + quoteTtlMs,
    };
    quotes.set(quoteId, record);
    return {
      simulated: true,
      quoteId,
      rate,
      targetAmount,
      fee,
      expiresAt,
    };
  };

  const initiatePayout = async ({ quoteId, reference, recipient, targetAmount }) => {
    if (!reference || typeof reference !== 'string' || !reference.trim()) {
      throw new Error('Payout reference is required.');
    }
    const cleanRef = reference.trim();
    const rawTarget = assertDecimalStringInput(targetAmount, 'targetAmount');
    if (
      !recipient
      || typeof recipient.accountNumber !== 'string'
      || !recipient.accountNumber.trim()
      || typeof recipient.bankCode !== 'string'
      || !recipient.bankCode.trim()
      || typeof recipient.accountName !== 'string'
      || !recipient.accountName.trim()
    ) {
      throw new Error('Recipient accountNumber, bankCode, and accountName are required.');
    }

    const existing = payoutsByReference.get(cleanRef);
    if (existing) {
      const normalizedTarget = money.assertValidAmount(rawTarget, existing.targetCurrency);
      if (
        existing.targetAmount !== normalizedTarget
        || existing.recipient.accountNumber !== recipient.accountNumber.trim()
        || existing.recipient.bankCode !== recipient.bankCode.trim()
      ) {
        throw new Error(`Idempotency conflict for payout reference "${cleanRef}".`);
      }
      return {
        simulated: true,
        partnerReference: existing.partnerReference,
        status: existing.status,
      };
    }

    const storedQuote = quotes.get(quoteId);
    if (!storedQuote) {
      throw new Error(`Unknown sandbox quoteId "${quoteId}".`);
    }
    if (now() > storedQuote.expiresAtMs) {
      throw new Error(`Sandbox quote "${quoteId}" has expired.`);
    }

    const normalizedTarget = money.assertValidAmount(rawTarget, storedQuote.targetCurrency);
    if (money.compare(normalizedTarget, storedQuote.targetAmount, storedQuote.targetCurrency) !== 0) {
      throw new Error(
        `targetAmount ${normalizedTarget} does not match quoted amount ${storedQuote.targetAmount}.`,
      );
    }

    const partnerHash = crypto.createHash('sha256').update(cleanRef).digest('hex').slice(0, 16);
    const partnerReference = `sbx_pay_${partnerHash}`;
    const { status, failureReason } = outcomeForAccount(recipient.accountNumber.trim());
    const record = {
      partnerReference,
      reference: cleanRef,
      quoteId,
      targetCurrency: storedQuote.targetCurrency,
      targetAmount: normalizedTarget,
      recipient: {
        accountNumber: recipient.accountNumber.trim(),
        bankCode: recipient.bankCode.trim(),
        accountName: recipient.accountName.trim(),
      },
      status,
      failureReason,
      updatedAt: new Date(now()).toISOString(),
    };
    payoutsByReference.set(cleanRef, record);
    payoutsByPartnerRef.set(partnerReference, record);
    return { simulated: true, partnerReference, status };
  };

  const getPayoutStatus = async (partnerReference) => {
    if (!partnerReference || typeof partnerReference !== 'string') {
      throw new Error('partnerReference is required.');
    }
    const record = payoutsByPartnerRef.get(partnerReference.trim());
    if (!record) {
      throw new Error(`Unknown sandbox partnerReference "${partnerReference}".`);
    }
    return {
      simulated: true,
      status: record.status,
      ...(record.failureReason ? { failureReason: record.failureReason } : {}),
      updatedAt: record.updatedAt,
    };
  };

  const verifyConfirmation = async ({ rawBody, headers }) => {
    if (rawBody === undefined || rawBody === null) {
      throw new Error('rawBody is required for payout callback verification.');
    }
    const signature = readHeader(headers, SIGNATURE_HEADER);
    const timestamp = readHeader(headers, TIMESTAMP_HEADER);
    if (!signature || !timestamp) {
      throw new Error('Missing payout callback signature or timestamp header.');
    }
    const tsSeconds = Number(timestamp);
    if (!Number.isFinite(tsSeconds) || Math.abs(now() / 1000 - tsSeconds) > toleranceSeconds) {
      throw new Error('Payout callback timestamp is invalid or outside the allowed tolerance.');
    }

    const bodyText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
    const expected = Buffer.from(signSandboxConfirmation({ secret, timestamp, rawBody: bodyText }));
    const received = Buffer.from(String(signature));
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
      throw new Error('Invalid payout callback signature.');
    }

    const parsed = JSON.parse(bodyText);
    if (!parsed || typeof parsed !== 'object' || !parsed.eventId || !parsed.partnerReference) {
      throw new Error('Payout callback payload must include eventId and partnerReference.');
    }
    if (!PAYOUT_STATUSES.includes(parsed.status)) {
      throw new Error(`Invalid payout callback status "${parsed.status}".`);
    }
    if (parsed.targetAmount !== undefined) {
      assertDecimalStringInput(parsed.targetAmount, 'callback.targetAmount');
      money.assertValidAmount(parsed.targetAmount, parsed.targetCurrency || 'NGN');
    }

    return {
      simulated: true,
      eventId: String(parsed.eventId),
      partnerReference: String(parsed.partnerReference),
      ...(parsed.reference ? { reference: String(parsed.reference) } : {}),
      status: parsed.status,
      ...(parsed.failureReason ? { failureReason: String(parsed.failureReason) } : {}),
      updatedAt: parsed.updatedAt || new Date(tsSeconds * 1000).toISOString(),
    };
  };

  const signCallback = (params) => buildSignedSandboxCallback({ secret, now: now(), ...params });

  return assertPayoutAdapter({
    simulated: true,
    quote,
    initiatePayout,
    getPayoutStatus,
    verifyConfirmation,
    signCallback,
  });
}

module.exports = {
  DEFAULT_SANDBOX_RATES,
  SANDBOX_MAGIC_ACCOUNTS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  buildSignedSandboxCallback,
  createSandboxPayoutAdapter,
  signSandboxConfirmation,
};
