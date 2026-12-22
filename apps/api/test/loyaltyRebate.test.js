const assert = require('node:assert/strict');
const { test, mock } = require('node:test');
const { randomInt, randomUUID } = require('node:crypto');
const {
  priceLoyaltyFee,
  redeemVoucher,
  releaseVoucherHold,
  createPromoVoucherManager,
} = require('../src/pricing/loyaltyRebate');
const {
  applyVoucherDiscount,
  calculateFee,
  FEE_RULE_ERROR_CODES,
} = require('../src/pricing/feeCalculator');

test('prices fees using only the past 30 days of confirmed volume in the source asset', async () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const db = {
    transaction: {
      findMany: async ({ where }) => {
        assert.equal(where.userId, 'user');
        assert.equal(where.asset, 'XLM');
        assert.equal(where.type, 'send');
        assert.equal(where.status, 'success');
        assert.equal(where.updatedAt.gte.toISOString(), '2026-10-21T12:00:00.000Z');
        return [
          { amount: '100', updatedAt: now },
          { amount: '1000', metadata: { confirmedAt: '2026-10-19T12:00:00Z' }, updatedAt: now },
        ];
      },
    },
    feeVoucher: { findMany: async () => [{ earnedById: 'earlier', amount: '0.1' }] },
  };
  const result = await priceLoyaltyFee({ db, userId: 'user', asset: 'XLM', amount: '50', now });
  assert.deepEqual(result, {
    fee: '0.3500000',
    loyalty: {
      tier: 'silver', volume: '100.0000000', discountBps: 1000,
      voucherId: 'earlier', voucherAmount: '0.1', rewardAmount: '0.0175000',
    },
  });
  assert.deepEqual(await priceLoyaltyFee({ db, asset: 'XLM', amount: '50' }), { fee: '0.5000000' });
});

test('anchor loyalty counts actual path spend at Stellar precision', async () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const path = { amount: '10000.00', metadata: { pathPayment: { sourceDebit: '999.9999999' } }, updatedAt: now };
  const db = {
    transaction: { findMany: async () => [path] },
    feeVoucher: { findMany: async () => [] },
  };
  const standard = await priceLoyaltyFee({ db, userId: 'user', asset: 'GHS', amount: '100', now });
  assert.equal(standard.loyalty.tier, 'standard');
  path.metadata.pathPayment.sourceDebit = '1000.0000001';
  const silver = await priceLoyaltyFee({ db, userId: 'user', asset: 'GHS', amount: '100', now });
  assert.equal(silver.loyalty.tier, 'silver');
  assert.equal(silver.fee, '0.90');
});

test('applyVoucherDiscount and calculateFee clamp voucher discount so net fee is never negative', () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const clamped = applyVoucherDiscount({
    fee: '0.5000000',
    asset: 'XLM',
    voucher: { amount: '5.0000000', maxRedemptions: 10, redeemedCount: 0, maxPerUser: 1 },
    userRedemptionCount: 0,
    now,
  });
  assert.equal(clamped.discountApplied, '0.5000000');
  assert.equal(clamped.netFee, '0.0000000');
  assert.equal(clamped.cappedAtFee, true);

  const quoted = calculateFee({
    amount: '100',
    asset: 'USDC',
    rule: { sourceCurrency: 'USDC', targetCurrency: '*', rateBps: 100, baseCost: '0', minFee: '0.0200000' },
    voucher: { amount: '2.5000000', maxRedemptions: 5, maxPerUser: 1 },
    now,
  });
  assert.equal(quoted.feeBeforeVoucher, '1.0000000');
  assert.equal(quoted.voucherDiscount, '1.0000000');
  assert.equal(quoted.fee, '0.0000000');
  assert.equal(quoted.netAmount, '100.0000000');
  assert.equal(quoted.voucherCappedAtFee, true);
});

test('enforces voucher expiry, global max-redemption cap, and per-user usage limits', async () => {
  const now = new Date('2026-11-20T12:00:00Z');

  assert.throws(
    () => applyVoucherDiscount({
      fee: '1.0000000',
      asset: 'USDC',
      voucher: { amount: '0.5000000', expiresAt: '2026-11-20T11:59:59Z' },
      now,
    }),
    { code: FEE_RULE_ERROR_CODES.VOUCHER_EXPIRED }
  );

  assert.throws(
    () => applyVoucherDiscount({
      fee: '1.0000000',
      asset: 'USDC',
      voucher: { amount: '0.5000000', maxRedemptions: 2, redeemedCount: 2 },
      now,
    }),
    { code: FEE_RULE_ERROR_CODES.VOUCHER_CAP_EXCEEDED }
  );

  assert.throws(
    () => applyVoucherDiscount({
      fee: '1.0000000',
      asset: 'USDC',
      voucher: { amount: '0.5000000', maxRedemptions: 10, redeemedCount: 1, maxPerUser: 1 },
      userRedemptionCount: 1,
      now,
    }),
    { code: FEE_RULE_ERROR_CODES.VOUCHER_USER_LIMIT_EXCEEDED }
  );

  // priceLoyaltyFee ignores expired vouchers and clamps oversized valid vouchers to 0 net fee
  const db = {
    transaction: { findMany: async () => [] },
    feeVoucher: {
      findMany: async () => [
        { earnedById: 'expired-v', amount: '0.2000000', expiresAt: '2026-11-19T00:00:00Z' },
        { earnedById: 'big-v', amount: '10.0000000', expiresAt: '2026-11-30T00:00:00Z' },
      ],
    },
  };
  const priced = await priceLoyaltyFee({ db, userId: 'u1', asset: 'XLM', amount: '50', now });
  assert.equal(priced.fee, '0.0000000');
  assert.equal(priced.loyalty.voucherId, 'big-v');
  assert.equal(priced.loyalty.voucherAmount, '0.5000000');
});

test('atomic single-use redemption allows only one concurrent send and releases hold on pre-submission failure', async () => {
  const now = new Date('2026-11-20T12:00:00Z');
  let redeemedById = null;

  const db = {
    feeVoucher: {
      updateMany: async ({ where, data }) => {
        if (data.redeemedById === null) {
          if (redeemedById === where.redeemedById && (!where.earnedById || where.earnedById === 'v-single')) {
            redeemedById = null;
            return { count: 1 };
          }
          return { count: 0 };
        }
        if (where.earnedById === 'v-single' && redeemedById === null) {
          redeemedById = data.redeemedById;
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
  };

  // 5 concurrent sends attempt to claim the same single-use voucher
  const attempts = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) => redeemVoucher({
      db,
      transaction: { id: `tx-${i}`, userId: 'u1', asset: 'USDC' },
      loyalty: { voucherId: 'v-single', voucherExpiresAt: '2026-11-21T00:00:00Z' },
      now,
    }))
  );

  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
  const failures = attempts.filter((r) => r.status === 'rejected');
  assert.equal(failures.length, 4);
  assert.ok(failures.every((f) => f.reason.statusCode === 409));

  const winningTxId = redeemedById;
  assert.ok(winningTxId);

  // Payment fails before submission -> release voucher hold
  const released = await releaseVoucherHold({ db, transactionId: winningTxId, voucherId: 'v-single', userId: 'u1' });
  assert.deepEqual(released, { released: true, count: 1 });

  // User can now cleanly redeem the voucher on a retry transaction
  await redeemVoucher({
    db,
    transaction: { id: 'tx-retry', userId: 'u1', asset: 'USDC' },
    loyalty: { voucherId: 'v-single', voucherExpiresAt: '2026-11-21T00:00:00Z' },
    now,
  });
  assert.equal(redeemedById, 'tx-retry');
});

test('createPromoVoucherManager enforces atomic per-user & global caps and restores slots on hold rollback', async () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const manager = createPromoVoucherManager([
    { code: 'WAVE50', asset: 'USDC', discountBps: 5000, maxRedemptions: 2, maxPerUser: 1, expiresAt: '2026-12-01T00:00:00Z' },
  ]);

  // Same user sends 3 concurrent quote-lock attempts -> only 1 succeeds
  const user1Attempts = await Promise.allSettled([
    Promise.resolve().then(() => manager.holdVoucher({ code: 'WAVE50', userId: 'u1', transactionId: 't1', fee: '2.0000000', asset: 'USDC', now })),
    Promise.resolve().then(() => manager.holdVoucher({ code: 'WAVE50', userId: 'u1', transactionId: 't2', fee: '2.0000000', asset: 'USDC', now })),
    Promise.resolve().then(() => manager.holdVoucher({ code: 'WAVE50', userId: 'u1', transactionId: 't3', fee: '2.0000000', asset: 'USDC', now })),
  ]);

  const won = user1Attempts.filter((r) => r.status === 'fulfilled');
  const rejected = user1Attempts.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(won[0].value.netFee, '1.0000000');
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every((r) => r.reason.code === FEE_RULE_ERROR_CODES.VOUCHER_USER_LIMIT_EXCEEDED));

  // Rollback u1's hold after payment failure -> u1 can reclaim
  const rel = manager.releaseHold({ code: 'WAVE50', transactionId: 't1' });
  assert.equal(rel.released, true);

  const retry = manager.holdVoucher({ code: 'WAVE50', userId: 'u1', transactionId: 't4', fee: '2.0000000', asset: 'USDC', now });
  assert.equal(retry.netFee, '1.0000000');
  manager.commitHold({ code: 'WAVE50', transactionId: 't4' });

  // Second user claims the 2nd global slot; third user hits global cap
  manager.holdVoucher({ code: 'WAVE50', userId: 'u2', transactionId: 't5', fee: '2.0000000', asset: 'USDC', now });
  assert.throws(
    () => manager.holdVoucher({ code: 'WAVE50', userId: 'u3', transactionId: 't6', fee: '2.0000000', asset: 'USDC', now }),
    { code: FEE_RULE_ERROR_CODES.VOUCHER_CAP_EXCEEDED }
  );
});

const databaseUrl = process.env.TEST_DATABASE_URL;

test('Horizon confirmation credits one voucher and concurrent redemptions claim it once', { skip: !databaseUrl }, async () => {
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  mock.method(require('../src/common/audit.service'), 'writeAuditLog', async () => {});
  mock.method(require('../src/common/event.service'), 'appendEvent', async () => {});
  const { reconcileStaleTransactions } = require('../src/payment/payment.reconciler');
  const userId = randomUUID();
  const phoneNumber = `+234801${randomInt(10_000_000, 100_000_000)}`;
  await db.$executeRaw`INSERT INTO "User" (id, "phoneNumber", "updatedAt") VALUES (${userId}, ${phoneNumber}, NOW())`;
  const createPayment = (options) => db.transaction.create({
    data: { userId: userId, type: 'send', asset: 'XLM', amount: '100', ...options },
  });
  try {
    const earning = await createPayment({
      status: 'pending', txHash: `test-${userId}`, metadata: { loyalty: { rewardAmount: '0.1000000' } },
      createdAt: new Date(Date.now() - 600_000),
    });
    const horizonServer = {
      transactions: () => ({
        transaction: (hash) => ({ call: async () => hash === earning.txHash ? { successful: true } : null }),
      }),
      payments: () => { throw new Error('Unexpected payment history lookup'); },
    };
    const options = { prisma: db, horizonServer };
    await reconcileStaleTransactions(options);
    await reconcileStaleTransactions(options);

    const quote = await priceLoyaltyFee({ db, userId: userId, asset: 'XLM', amount: '100' });
    assert.equal(quote.fee, '0.8000000');
    assert.equal(quote.loyalty.voucherId, earning.id);
    assert.equal(await db.feeVoucher.count({ where: { userId: userId } }), 1);

    const payments = await Promise.all([createPayment({ status: 'processing' }), createPayment({ status: 'processing' })]);
    const attempts = await Promise.allSettled(payments.map((transaction) =>
      db.$transaction((client) => redeemVoucher({ db: client, transaction, loyalty: quote.loyalty }))));
    assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal(attempts.find(({ status }) => status === 'rejected').reason.statusCode, 409);
  } finally {
    await db.transaction.deleteMany({ where: { userId } });
    await db.user.deleteMany({ where: { id: userId } });
    mock.restoreAll();
    await db.$disconnect();
  }
});
