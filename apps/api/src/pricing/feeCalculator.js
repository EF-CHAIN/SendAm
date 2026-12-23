'use strict';

// Dynamic corridor fee and margin calculator (#997).
//
// A flat percentage fee loses money on micro-payments: the Stellar network fee
// and the off-ramp banking charge are fixed costs that a 1% fee cannot recover
// on a small transfer, so the platform ends up subsidising the payment. Every
// fee is therefore priced with an affine formula and clamped:
//
//   fee = clamp(amount * ratePercentage + baseCost, minFee, maxFee)
//
// `baseCost` is the fixed per-payment cost and doubles as the margin floor: a
// rule is only accepted when `minFee` is strictly greater than `baseCost`, and
// the calculator re-applies that floor itself, so the realised margin
// (`fee - baseCost`) is positive for every transaction size. A fee that would
// equal or exceed the amount is rejected instead of producing a negative or
// zero net — the payment is simply below the smallest chargeable amount.
//
// Rules are matched most-specific-first per corridor: exact `SRC:DST`, then
// `SRC:*`, then `*:DST`, then `*:*`. They are persisted in `FeeRule` and
// edited through the admin API, so pricing can be re-tuned without a deploy.

const config = require('../config/env');
const { getAssetRule, parseUnits, formatUnits } = require('../utils/money');

const WILDCARD = '*';
const RULE_PRECISION = 7;
const MINOR_UNIT = 1n;
const BASIS_POINTS = 10000n;

const FEE_RULE_MATCH = Object.freeze({
  CORRIDOR: 'corridor',
  SOURCE: 'source',
  TARGET: 'target',
  DEFAULT: 'default',
});

const FEE_RULE_ERROR_CODES = Object.freeze({
  INVALID_RULE: 'FEE_RULE_INVALID',
  INVALID_PRICE: 'FEE_RULE_PRICE_INVALID',
  EXCEEDS_AMOUNT: 'FEE_EXCEEDS_AMOUNT',
  VOUCHER_INVALID: 'VOUCHER_INVALID',
  VOUCHER_EXPIRED: 'VOUCHER_EXPIRED',
  VOUCHER_CAP_EXCEEDED: 'VOUCHER_CAP_EXCEEDED',
  VOUCHER_USER_LIMIT_EXCEEDED: 'VOUCHER_USER_LIMIT_EXCEEDED',
});

class FeeRuleError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FeeRuleError';
    this.code = code;
    this.details = details;
    this.statusCode = 400;
  }
}

const normalizeCurrency = (value, fallback = WILDCARD) => {
  const code = String(value ?? '').trim().toUpperCase();
  return code === '' ? fallback : code;
};

const corridorKey = (sourceCurrency, targetCurrency) => (
  `${normalizeCurrency(sourceCurrency)}:${normalizeCurrency(targetCurrency)}`
);

const precisionOf = (asset) => {
  try {
    return getAssetRule(asset).precision;
  } catch (_error) {
    return RULE_PRECISION;
  }
};

const defaultRateBps = () => {
  const configured = Number(config.pricing?.feeRateBps);
  return Number.isInteger(configured) && configured >= 0 && configured <= 10000 ? configured : 100;
};

// Fallbacks used when no matching FeeRule row exists (fresh database, admin
// API outage, unit tests without a Prisma client). Mirrors the seed rows in
// prisma/migrations/20261124020000_add_fee_rule/migration.sql.
const buildDefaultFeeRules = () => {
  const rateBps = defaultRateBps();
  return [
    // Defaults keep the historical 1% for normal-sized payments and only add a
    // floor for micro-payments. Operators raise baseCost per corridor to recover
    // fixed network/off-ramp charges, and the minFee floor keeps margins positive.
    { sourceCurrency: 'XLM', targetCurrency: WILDCARD, rateBps, baseCost: '0', minFee: '0.0100000', maxFee: null, priority: 10 },
    { sourceCurrency: 'USDC', targetCurrency: WILDCARD, rateBps, baseCost: '0', minFee: '0.0200000', maxFee: null, priority: 10 },
    { sourceCurrency: 'NGN', targetCurrency: WILDCARD, rateBps, baseCost: '0', minFee: '40.00', maxFee: null, priority: 10 },
    { sourceCurrency: 'GHS', targetCurrency: WILDCARD, rateBps, baseCost: '0', minFee: '0.50', maxFee: null, priority: 10 },
    { sourceCurrency: 'USD', targetCurrency: WILDCARD, rateBps, baseCost: '0', minFee: '0.20', maxFee: null, priority: 10 },
    { sourceCurrency: WILDCARD, targetCurrency: WILDCARD, rateBps, baseCost: '0', minFee: '0.20', maxFee: null, priority: 0 },
  ].map((rule, index) => ({
    ...rule,
    id: null,
    version: 0,
    active: true,
    description: 'Built-in default fee schedule',
    source: 'builtin',
    __order: index,
  }));
};

const DEFAULT_FEE_RULES = Object.freeze(buildDefaultFeeRules());

const parseDecimal = (value, field, { asset, allowNull = false } = {}) => {
  if (value === null || value === undefined || value === '') {
    if (allowNull) return null;
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_RULE, `${field} is required.`);
  }
  const text = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_RULE, `${field} must be a non-negative decimal string.`);
  }
  // Canonicalize to the precision the fee will actually be charged in whenever
  // the rule's currency is a known asset; otherwise validate at rule precision.
  const precision = asset ? precisionOf(asset) : RULE_PRECISION;
  let units;
  try {
    units = parseUnits(text, precision);
  } catch (_error) {
    throw new FeeRuleError(
      FEE_RULE_ERROR_CODES.INVALID_RULE,
      `${field} supports at most ${precision} decimal places for ${asset || 'the configured asset'}.`,
    );
  }
  return formatUnits(units, precision);
};

/**
 * Validate and canonicalize a fee rule (from the admin API, the database or the
 * built-in defaults). Guarantees the margin invariant: minFee > baseCost.
 */
const normalizeFeeRule = (input = {}) => {
  const rateBps = Number(input.rateBps ?? 0);
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10000) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_RULE, 'rateBps must be an integer between 0 and 10000.');
  }

  const sourceCurrency = normalizeCurrency(input.sourceCurrency);
  const targetCurrency = normalizeCurrency(input.targetCurrency);
  const feeAsset = sourceCurrency === WILDCARD ? null : sourceCurrency;

  const baseCost = parseDecimal(input.baseCost ?? '0', 'baseCost', { asset: feeAsset });
  const minFee = parseDecimal(input.minFee, 'minFee', { asset: feeAsset });
  const maxFee = parseDecimal(input.maxFee, 'maxFee', { asset: feeAsset, allowNull: true });

  const baseUnits = parseUnits(baseCost, feeAsset ? precisionOf(feeAsset) : RULE_PRECISION);
  const minUnits = parseUnits(minFee, feeAsset ? precisionOf(feeAsset) : RULE_PRECISION);
  if (minUnits <= baseUnits) {
    throw new FeeRuleError(
      FEE_RULE_ERROR_CODES.INVALID_RULE,
      `minFee (${minFee}) must be greater than baseCost (${baseCost}) so every payment keeps a positive margin.`,
    );
  }
  if (maxFee != null) {
    const maxUnits = parseUnits(maxFee, feeAsset ? precisionOf(feeAsset) : RULE_PRECISION);
    if (maxUnits < minUnits) {
      throw new FeeRuleError(
        FEE_RULE_ERROR_CODES.INVALID_RULE,
        `maxFee (${maxFee}) must be greater than or equal to minFee (${minFee}).`,
      );
    }
  }

  const priority = Number(input.priority ?? 0);
  if (!Number.isInteger(priority)) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_RULE, 'priority must be an integer.');
  }

  return {
    id: input.id ?? null,
    sourceCurrency,
    targetCurrency,
    rateBps,
    baseCost,
    minFee,
    maxFee,
    priority,
    active: input.active === undefined ? true : Boolean(input.active),
    version: Number.isInteger(Number(input.version)) ? Number(input.version) : 1,
    description: input.description ?? null,
    source: input.source || 'database',
    // Preserved through re-normalization so a priced quote can report which
    // tier of the schedule matched it.
    match: input.match ?? null,
  };
};

const specificityOf = (rule, sourceCurrency, targetCurrency) => {
  const source = normalizeCurrency(rule.sourceCurrency);
  const target = normalizeCurrency(rule.targetCurrency);
  const sourceMatches = source === WILDCARD || source === sourceCurrency;
  const targetMatches = target === WILDCARD || target === targetCurrency;
  if (!sourceMatches || !targetMatches) return null;
  if (source !== WILDCARD && target !== WILDCARD) return 0; // exact corridor
  if (source !== WILDCARD) return 1; // source-only
  if (target !== WILDCARD) return 2; // target-only
  return 3; // global fallback
};

const MATCH_BY_SPECIFICITY = [
  FEE_RULE_MATCH.CORRIDOR,
  FEE_RULE_MATCH.SOURCE,
  FEE_RULE_MATCH.TARGET,
  FEE_RULE_MATCH.DEFAULT,
];

/**
 * Pick the rule that applies to a corridor. Most specific match wins; ties are
 * broken by higher `priority`, then the newer rule version, then source order
 * (database rules before built-in defaults).
 */
const expiryTime = (rule) => {
  const value = rule?.expiresAt ?? rule?.validUntil;
  if (value === null || value === undefined || value === '') return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) ? time : null;
};

const resolveFeeRule = ({ rules = [], sourceCurrency, targetCurrency, asset, now = Date.now() } = {}) => {
  const source = normalizeCurrency(sourceCurrency || asset);
  const target = normalizeCurrency(targetCurrency || source);
  const currentTime = now instanceof Date ? now.getTime() : Number(now);

  const candidates = rules
    .filter((rule) => {
      if (!rule || rule.active === false) return false;
      const expiresAt = expiryTime(rule);
      return expiresAt === null || expiresAt > currentTime;
    })
    .map((rule, index) => {
      const specificity = specificityOf(rule, source, target);
      if (specificity === null) return null;
      let normalized;
      try {
        normalized = normalizeFeeRule(rule);
      } catch (_error) {
        // A persisted rule that violates the margin invariant must never price
        // a payment; skip it and fall through to the next candidate.
        return null;
      }
      return {
        ...normalized,
        match: MATCH_BY_SPECIFICITY[specificity],
        __specificity: specificity,
        __order: index,
      };
    })
    .filter(Boolean);

  if (!candidates.length) {
    const fallback = DEFAULT_FEE_RULES.find((rule) => specificityOf(rule, source, target) === 3);
    return fallback ? { ...normalizeFeeRule(fallback), match: FEE_RULE_MATCH.DEFAULT } : null;
  }

  candidates.sort((left, right) => (
    left.__specificity - right.__specificity
    || right.priority - left.priority
    || right.version - left.version
    || left.__order - right.__order
  ));

  const winner = candidates[0];
  const rule = { ...winner };
  delete rule.__specificity;
  delete rule.__order;
  return rule;
};

const divideRounded = (units, numerator, denominator) => {
  const product = units * numerator;
  const quotient = product / denominator;
  const remainder = product % denominator;
  return remainder * 2n >= denominator ? quotient + 1n : quotient;
};

/**
 * Validates and applies a promo or loyalty fee voucher to a computed fee.
 * Enforces expiry, global max-redemption cap, per-user usage limit, and
 * guarantees the applied discount never exceeds the total fee (netFee >= 0).
 *
 * @param {object} options
 * @param {string|number} options.fee - total fee before voucher discount
 * @param {string} options.asset - currency code of the fee
 * @param {object} options.voucher - voucher definition ({ amount?, discountBps?, maxDiscountAmount?, expiresAt?, maxRedemptions?, redeemedCount?, maxPerUser?, active? })
 * @param {number} [options.userRedemptionCount=0] - existing redemptions by this user for the voucher
 * @param {Date} [options.now=new Date()] - current timestamp for expiry checks
 * @returns {{ originalFee: string, requestedDiscount: string, discountApplied: string, netFee: string, cappedAtFee: boolean, currency: string }}
 */
const applyVoucherDiscount = ({
  fee,
  asset,
  voucher,
  userRedemptionCount = 0,
  now = new Date(),
} = {}) => {
  const assetRule = getAssetRule(asset);
  const code = assetRule.code;
  const precision = assetRule.precision;

  let feeUnits;
  try {
    feeUnits = parseUnits(String(fee), precision);
  } catch (_error) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_PRICE, `Fee must be a decimal string with at most ${precision} places.`);
  }
  if (feeUnits < 0n) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_PRICE, 'Fee must not be negative.');
  }

  if (!voucher || typeof voucher !== 'object' || voucher.active === false) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, 'Voucher is missing or inactive.');
  }

  if (voucher.asset && normalizeCurrency(voucher.asset) !== code) {
    throw new FeeRuleError(
      FEE_RULE_ERROR_CODES.VOUCHER_INVALID,
      `Voucher asset ${normalizeCurrency(voucher.asset)} does not match fee currency ${code}.`
    );
  }

  if (voucher.expiresAt !== undefined && voucher.expiresAt !== null) {
    const expiresAt = voucher.expiresAt instanceof Date ? voucher.expiresAt : new Date(voucher.expiresAt);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
      throw new FeeRuleError(
        FEE_RULE_ERROR_CODES.VOUCHER_EXPIRED,
        'Voucher has expired and can no longer be redeemed.',
        { expiresAt: Number.isFinite(expiresAt.getTime()) ? expiresAt.toISOString() : null }
      );
    }
  }

  if (voucher.maxRedemptions !== undefined && voucher.maxRedemptions !== null) {
    const maxRedemptions = Number(voucher.maxRedemptions);
    const redeemedCount = Number(voucher.redeemedCount ?? 0);
    if (!Number.isInteger(maxRedemptions) || maxRedemptions < 1) {
      throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, 'voucher.maxRedemptions must be a positive integer.');
    }
    if (redeemedCount >= maxRedemptions) {
      throw new FeeRuleError(
        FEE_RULE_ERROR_CODES.VOUCHER_CAP_EXCEEDED,
        'Voucher has reached its maximum redemption cap.',
        { maxRedemptions, redeemedCount }
      );
    }
  }

  if (voucher.maxPerUser !== undefined && voucher.maxPerUser !== null) {
    const maxPerUser = Number(voucher.maxPerUser);
    const userCount = Number(userRedemptionCount ?? 0);
    if (!Number.isInteger(maxPerUser) || maxPerUser < 1) {
      throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, 'voucher.maxPerUser must be a positive integer.');
    }
    if (userCount >= maxPerUser) {
      throw new FeeRuleError(
        FEE_RULE_ERROR_CODES.VOUCHER_USER_LIMIT_EXCEEDED,
        'Per-user redemption limit reached for this voucher.',
        { maxPerUser, userRedemptionCount: userCount }
      );
    }
  }

  let requestedUnits = 0n;
  if (voucher.amount !== undefined && voucher.amount !== null && voucher.amount !== '') {
    try {
      requestedUnits = parseUnits(String(voucher.amount), precision);
    } catch (_error) {
      throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, 'voucher.amount must be a valid decimal string.');
    }
    if (requestedUnits < 0n) {
      throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, 'voucher.amount must be non-negative.');
    }
  } else if (voucher.discountBps !== undefined && voucher.discountBps !== null) {
    const discountBps = Number(voucher.discountBps);
    if (!Number.isInteger(discountBps) || discountBps < 0 || discountBps > 10000) {
      throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, 'voucher.discountBps must be an integer between 0 and 10000.');
    }
    requestedUnits = divideRounded(feeUnits, BigInt(discountBps), BASIS_POINTS);
    if (voucher.maxDiscountAmount !== undefined && voucher.maxDiscountAmount !== null) {
      const capUnits = parseUnits(String(voucher.maxDiscountAmount), precision);
      if (capUnits >= 0n && requestedUnits > capUnits) {
        requestedUnits = capUnits;
      }
    }
  } else {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, 'Voucher must specify either amount or discountBps.');
  }

  // Strictly guarantee voucher discount never exceeds total fee (no negative net fee).
  const cappedAtFee = requestedUnits > feeUnits;
  const appliedUnits = cappedAtFee ? feeUnits : requestedUnits;
  const netFeeUnits = feeUnits - appliedUnits;

  return {
    originalFee: formatUnits(feeUnits, precision),
    requestedDiscount: formatUnits(requestedUnits, precision),
    discountApplied: formatUnits(appliedUnits, precision),
    netFee: formatUnits(netFeeUnits, precision),
    cappedAtFee,
    currency: code,
  };
};

/**
 * Price a payment with the clamped tiered formula.
 *
 * @param {object} options
 * @param {string|number} options.amount - gross amount in `asset`
 * @param {string} options.asset - currency the fee is charged in
 * @param {object} options.rule - normalized fee rule (see normalizeFeeRule)
 * @param {object} [options.voucher] - optional promo/fee voucher to apply against the computed fee
 * @param {number} [options.userRedemptionCount=0] - prior redemptions by this user for `voucher`
 * @param {Date} [options.now=new Date()] - current timestamp for voucher expiry checks
 * @returns {object} fee, clamp state, margin and net amount as decimal strings
 */
const calculateFee = ({ amount, asset, rule, voucher, userRedemptionCount = 0, now = new Date() } = {}) => {
  const assetRule = getAssetRule(asset);
  const code = assetRule.code;
  const precision = assetRule.precision;

  let amountUnits;
  try {
    amountUnits = parseUnits(String(amount), precision);
  } catch (_error) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_PRICE, `Amount must be a decimal string with at most ${precision} places.`);
  }
  if (amountUnits <= 0n) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_PRICE, 'Amount must be greater than zero.');
  }

  const normalized = normalizeFeeRule({ ...(rule || {}), sourceCurrency: rule?.sourceCurrency || code });
  const baseUnits = parseUnits(normalized.baseCost, precision);
  const minUnits = parseUnits(normalized.minFee, precision);
  const maxUnits = normalized.maxFee == null ? null : parseUnits(normalized.maxFee, precision);

  const variableUnits = divideRounded(amountUnits, BigInt(normalized.rateBps), BASIS_POINTS);
  const rawUnits = variableUnits + baseUnits;

  // Margin guarantee, applied independently of the stored rule: the fee can
  // never fall to (or below) the fixed cost, even if a legacy row predates the
  // validation in normalizeFeeRule.
  const floorUnits = minUnits > baseUnits ? minUnits : baseUnits + MINOR_UNIT;
  const capUnits = maxUnits === null ? null : maxUnits;

  let feeUnits = rawUnits;
  let clamped = null;
  if (feeUnits < floorUnits) {
    feeUnits = floorUnits;
    clamped = 'min';
  }
  if (capUnits !== null && feeUnits > capUnits) {
    // A cap below the floor would break the margin invariant; validation
    // rejects such rules, but never let one through silently.
    feeUnits = capUnits < floorUnits ? floorUnits : capUnits;
    clamped = capUnits < floorUnits ? 'min' : 'max';
  }

  if (feeUnits >= amountUnits) {
    throw new FeeRuleError(
      FEE_RULE_ERROR_CODES.EXCEEDS_AMOUNT,
      `Amount ${formatUnits(amountUnits, precision)} ${code} is below the minimum chargeable amount for this corridor (minimum fee ${normalized.minFee} ${code}).`,
      {
        asset: code,
        amount: formatUnits(amountUnits, precision),
        minFee: normalized.minFee,
        minChargeableAmount: formatUnits(floorUnits + MINOR_UNIT, precision),
        ruleId: normalized.id,
        corridor: `${normalized.sourceCurrency}:${normalized.targetCurrency}`,
      },
    );
  }

  const marginUnits = feeUnits - baseUnits;
  let finalFeeUnits = feeUnits;
  let voucherBreakdown = null;
  if (voucher) {
    voucherBreakdown = applyVoucherDiscount({
      fee: formatUnits(feeUnits, precision),
      asset: code,
      voucher,
      userRedemptionCount,
      now,
    });
    finalFeeUnits = parseUnits(voucherBreakdown.netFee, precision);
  }

  return {
    fee: formatUnits(finalFeeUnits, precision),
    currency: code,
    amount: formatUnits(amountUnits, precision),
    netAmount: formatUnits(amountUnits - finalFeeUnits, precision),
    variableFee: formatUnits(variableUnits, precision),
    baseCost: formatUnits(baseUnits, precision),
    minFee: formatUnits(minUnits, precision),
    maxFee: capUnits === null ? null : formatUnits(capUnits, precision),
    clamped,
    margin: formatUnits(marginUnits, precision),
    marginPositive: marginUnits > 0n,
    // Realised fee in basis points (integer math, two decimal places).
    effectiveRateBps: Number((finalFeeUnits * BASIS_POINTS * 100n) / amountUnits) / 100,
    ...(voucherBreakdown
      ? {
        feeBeforeVoucher: voucherBreakdown.originalFee,
        voucherDiscount: voucherBreakdown.discountApplied,
        voucherCappedAtFee: voucherBreakdown.cappedAtFee,
      }
      : {}),
    rule: {
      id: normalized.id,
      sourceCurrency: normalized.sourceCurrency,
      targetCurrency: normalized.targetCurrency,
      rateBps: normalized.rateBps,
      baseCost: normalized.baseCost,
      minFee: normalized.minFee,
      maxFee: normalized.maxFee,
      version: normalized.version,
      priority: normalized.priority,
      source: normalized.source,
      match: normalized.match || null,
    },
  };
};

/** Price `amount` with whichever of `rules` matches the corridor. */
const priceWithRules = ({ amount, asset, sourceCurrency, targetCurrency, rules = DEFAULT_FEE_RULES, now } = {}) => {
  const rule = resolveFeeRule({ rules, sourceCurrency, targetCurrency, asset, now });
  if (!rule) {
    throw new FeeRuleError(FEE_RULE_ERROR_CODES.INVALID_RULE, `No fee rule configured for ${corridorKey(sourceCurrency, targetCurrency)}.`);
  }
  return calculateFee({ amount, asset, rule });
};

module.exports = {
  WILDCARD,
  FEE_RULE_MATCH,
  FEE_RULE_ERROR_CODES,
  FeeRuleError,
  DEFAULT_FEE_RULES,
  corridorKey,
  normalizeCurrency,
  normalizeFeeRule,
  resolveFeeRule,
  applyVoucherDiscount,
  calculateFee,
  priceWithRules,
};
