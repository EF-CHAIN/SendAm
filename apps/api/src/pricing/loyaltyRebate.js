const { formatUnits, parseUnits, percentage, subtract, compare } = require('../utils/money');
const { calculateQuoteFee } = require('./feeRule.service');
const { applyVoucherDiscount, FeeRuleError, FEE_RULE_ERROR_CODES } = require('./feeCalculator');

const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const THRESHOLDS = {
  XLM: [100, 1000],
  USDC: [100, 1000],
  NGN: [100_000, 1_000_000],
  GHS: [1000, 10_000],
};
const TIERS = [
  { name: 'gold', discountBps: 2500, cashbackBps: 1000 },
  { name: 'silver', discountBps: 1000, cashbackBps: 500 },
  { name: 'standard', discountBps: 0, cashbackBps: 0 },
];

const availableVoucher = {
  earnedBy: { status: 'success' },
  OR: [{ redeemedById: null }, { redeemedBy: { status: { in: ['failed', 'expired', 'cancelled'] } } }],
};

// `detail: true` additionally returns the fee-rule breakdown so the caller can
// persist which corridor rule priced the quote. The default return shape stays
// `{ fee }` / `{ fee, loyalty }` for existing callers.
const priceLoyaltyFee = async ({ db, userId, asset, amount, targetCurrency, now = new Date(), detail = false }) => {
  // The base fee comes from the corridor fee schedule (#997): a percentage plus
  // a fixed cost, clamped between the corridor floor and cap so small payments
  // still cover the Stellar/off-ramp charges. Loyalty discounts and vouchers
  // are applied on top of that base.
  const feeQuote = await calculateQuoteFee({
    db,
    asset,
    amount,
    sourceCurrency: asset,
    targetCurrency: targetCurrency || asset,
  });
  const baseFee = feeQuote.fee;
  if (!userId || !THRESHOLDS[asset] || !db.feeVoucher) {
    return detail ? { fee: baseFee, feeQuote } : { fee: baseFee };
  }

  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const payments = await db.transaction.findMany({
    where: { userId, type: 'send', status: 'success', asset, updatedAt: { gte: cutoff } },
    select: { amount: true, metadata: true, updatedAt: true },
  });
  const precision = 7; // All supported Stellar assets can settle at stroop precision.
  const volume = payments.reduce((sum, payment) => {
    const confirmedAt = new Date(payment.metadata?.confirmedAt || payment.updatedAt);
    if (!(confirmedAt >= cutoff && confirmedAt <= now)) return sum;
    const path = payment.metadata?.pathPayment;
    return sum + parseUnits(path ? path.sourceDebit || '0' : payment.amount, precision);
  }, 0n);

  const tierIndex = THRESHOLDS[asset].findLastIndex((minimum) => volume >= parseUnits(minimum, precision));
  const tier = TIERS[1 - tierIndex];
  const discountedFee = subtract(baseFee, percentage(baseFee, asset, tier.discountBps), asset);
  const vouchers = compare(discountedFee, '0', asset) > 0
    ? await db.feeVoucher.findMany({
      where: { userId, asset, ...availableVoucher },
      orderBy: [{ createdAt: 'asc' }, { earnedById: 'asc' }],
      select: { earnedById: true, amount: true },
    })
    : [];
  const isVoucherValidAt = (entry) => {
    if (!entry) return false;
    if (entry.expiresAt) {
      const exp = entry.expiresAt instanceof Date ? entry.expiresAt : new Date(entry.expiresAt);
      if (!Number.isFinite(exp.getTime()) || exp.getTime() <= now.getTime()) return false;
    }
    if (entry.maxRedemptions != null && Number(entry.redeemedCount ?? 0) >= Number(entry.maxRedemptions)) {
      return false;
    }
    if (entry.maxPerUser != null && Number(entry.userRedemptionCount ?? 0) >= Number(entry.maxPerUser)) {
      return false;
    }
    return true;
  };

  const eligibleVouchers = vouchers.filter(isVoucherValidAt);
  const voucher = eligibleVouchers.find((entry) => compare(entry.amount, discountedFee, asset) <= 0)
    || eligibleVouchers[0]
    || null;

  let fee = discountedFee;
  let appliedVoucherAmount = null;
  if (voucher) {
    const applied = applyVoucherDiscount({
      fee: discountedFee,
      asset,
      voucher: {
        amount: voucher.amount,
        expiresAt: voucher.expiresAt,
        maxRedemptions: voucher.maxRedemptions,
        redeemedCount: voucher.redeemedCount,
        maxPerUser: voucher.maxPerUser,
      },
      userRedemptionCount: voucher.userRedemptionCount ?? 0,
      now,
    });
    fee = applied.netFee;
    appliedVoucherAmount = compare(voucher.amount, discountedFee, asset) <= 0
      ? voucher.amount
      : applied.discountApplied;
  }

  const result = {
    fee,
    loyalty: {
      tier: tier.name,
      volume: formatUnits(volume, precision),
      discountBps: tier.discountBps,
      rewardAmount: percentage(fee, asset, tier.cashbackBps),
      ...(voucher
        ? {
          voucherId: voucher.earnedById,
          voucherAmount: appliedVoucherAmount,
          ...(voucher.expiresAt ? { voucherExpiresAt: new Date(voucher.expiresAt).toISOString() } : {}),
        }
        : {}),
    },
  };
  return detail ? { ...result, feeQuote } : result;
};

const redeemVoucher = async ({ db, transaction, loyalty, now = new Date() }) => {
  if (!loyalty?.voucherId) return;

  if (loyalty.voucherExpiresAt) {
    const expiresAt = new Date(loyalty.voucherExpiresAt);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
      throw new FeeRuleError(
        FEE_RULE_ERROR_CODES.VOUCHER_EXPIRED,
        'This fee voucher has expired. Request a new quote.'
      );
    }
  }

  const result = await db.feeVoucher.updateMany({
    where: {
      earnedById: loyalty.voucherId,
      userId: transaction.userId,
      asset: transaction.asset,
      ...availableVoucher,
    },
    data: { redeemedById: transaction.id },
  });
  if (result.count !== 1) {
    throw Object.assign(new Error('This fee voucher has already been applied. Request a new quote.'), { statusCode: 409 });
  }
};

/**
 * Releases a voucher hold tied to a transaction that failed or was cancelled
 * prior to submission, allowing the user to redeem the voucher on a future send.
 */
const releaseVoucherHold = async ({ db, transactionId, voucherId, userId }) => {
  if (!db?.feeVoucher || !transactionId) {
    return { released: false, count: 0 };
  }
  const where = {
    redeemedById: transactionId,
    ...(voucherId ? { earnedById: voucherId } : {}),
    ...(userId ? { userId } : {}),
  };
  const result = await db.feeVoucher.updateMany({
    where,
    data: { redeemedById: null },
  });
  return { released: result.count > 0, count: result.count };
};

/**
 * Atomic in-process promo voucher hold & redemption registry enforcing
 * single-use, global maxRedemptions, per-user maxPerUser caps, expiry, and
 * rollback on pre-submission payment failure.
 */
const createPromoVoucherManager = (initialVouchers = []) => {
  const vouchers = new Map();
  const holds = new Map(); // holdKey -> { code, userId, transactionId, status }

  for (const v of initialVouchers) {
    const code = String(v.code || v.id).trim().toUpperCase();
    vouchers.set(code, {
      ...v,
      code,
      maxRedemptions: Number(v.maxRedemptions ?? 1),
      maxPerUser: Number(v.maxPerUser ?? 1),
      activeCount: Number(v.redeemedCount ?? 0),
      userCounts: new Map(Object.entries(v.userCounts || {})),
    });
  }

  const holdVoucher = ({ code, userId, transactionId, fee, asset, now = new Date() }) => {
    const key = String(code || '').trim().toUpperCase();
    const record = vouchers.get(key);
    if (!record) {
      throw new FeeRuleError(FEE_RULE_ERROR_CODES.VOUCHER_INVALID, `Unknown voucher code "${key}".`);
    }
    const holdId = `${key}:${transactionId}`;
    if (holds.has(holdId)) {
      throw Object.assign(new Error('Voucher hold already exists for this transaction.'), { statusCode: 409 });
    }

    const userCount = record.userCounts.get(userId) || 0;
    const pricing = applyVoucherDiscount({
      fee,
      asset,
      voucher: {
        ...record,
        redeemedCount: record.activeCount,
      },
      userRedemptionCount: userCount,
      now,
    });

    // Atomically reserve both global and per-user redemption slots synchronously
    record.activeCount += 1;
    record.userCounts.set(userId, userCount + 1);
    holds.set(holdId, { code: key, userId, transactionId, status: 'held' });

    return { holdId, code: key, ...pricing };
  };

  const commitHold = ({ code, transactionId }) => {
    const key = String(code || '').trim().toUpperCase();
    const holdId = `${key}:${transactionId}`;
    const hold = holds.get(holdId);
    if (!hold || hold.status !== 'held') {
      throw Object.assign(new Error('No active voucher hold found for this transaction.'), { statusCode: 409 });
    }
    hold.status = 'committed';
    return { committed: true, holdId };
  };

  const releaseHold = ({ code, transactionId }) => {
    const key = String(code || '').trim().toUpperCase();
    const holdId = `${key}:${transactionId}`;
    const hold = holds.get(holdId);
    if (!hold || hold.status !== 'held') {
      return { released: false };
    }
    const record = vouchers.get(key);
    if (record) {
      record.activeCount = Math.max(0, record.activeCount - 1);
      const current = record.userCounts.get(hold.userId) || 0;
      if (current <= 1) record.userCounts.delete(hold.userId);
      else record.userCounts.set(hold.userId, current - 1);
    }
    hold.status = 'released';
    holds.delete(holdId);
    return { released: true, holdId };
  };

  return { holdVoucher, commitHold, releaseHold };
};

const hasLoyaltyReward = (transaction) => {
  const amount = transaction.metadata?.loyalty?.rewardAmount;
  return transaction.type === 'send' && Boolean(amount) && compare(amount, '0', transaction.asset) > 0;
};

const creditVoucher = async ({ db, transaction }) => {
  if (!hasLoyaltyReward(transaction)) return;
  const { rewardAmount: amount } = transaction.metadata.loyalty;
  await db.feeVoucher.upsert({
    where: { earnedById: transaction.id },
    create: { earnedById: transaction.id, userId: transaction.userId, asset: transaction.asset, amount },
    update: {},
  });
};

module.exports = {
  priceLoyaltyFee,
  redeemVoucher,
  releaseVoucherHold,
  createPromoVoucherManager,
  creditVoucher,
  hasLoyaltyReward,
};
