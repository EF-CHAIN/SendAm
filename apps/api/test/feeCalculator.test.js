'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  FEE_RULE_MATCH,
  FeeRuleError,
  calculateFee,
  normalizeFeeRule,
  resolveFeeRule,
  priceWithRules,
} = require('../src/pricing/feeCalculator');
const {
  calculateQuoteFee,
  createFeeRule,
  resetFeeRuleCache,
} = require('../src/pricing/feeRule.service');

const xlmRule = {
  sourceCurrency: 'XLM',
  targetCurrency: '*',
  rateBps: 100,
  baseCost: '0.0500000',
  minFee: '0.2000000',
  maxFee: '5.0000000',
  priority: 10,
  version: 3,
};

test('clamps the fee at minFee for micro-payments and keeps the margin positive', () => {
  const quote = calculateFee({ amount: '0.5000000', asset: 'XLM', rule: xlmRule });
  assert.equal(quote.variableFee, '0.0050000');
  assert.equal(quote.fee, '0.2000000');
  assert.equal(quote.clamped, 'min');
  assert.equal(quote.margin, '0.1500000');
  assert.equal(quote.marginPositive, true);
  assert.equal(quote.netAmount, '0.3000000');
});

test('charges percentage plus base cost between the clamps', () => {
  const quote = calculateFee({ amount: '100.0000000', asset: 'XLM', rule: xlmRule });
  // 1% of 100 = 1.0, plus 0.05 base cost.
  assert.equal(quote.variableFee, '1.0000000');
  assert.equal(quote.fee, '1.0500000');
  assert.equal(quote.clamped, null);
  assert.equal(quote.margin, '1.0000000');
});

test('clamps the fee at maxFee for large payments', () => {
  const quote = calculateFee({ amount: '10000.0000000', asset: 'XLM', rule: xlmRule });
  assert.equal(quote.fee, '5.0000000');
  assert.equal(quote.clamped, 'max');
  assert.equal(quote.marginPositive, true);
});

test('margin stays positive across every transaction size the corridor can settle', () => {
  const amounts = ['0.2000001', '0.21', '1', '12.5', '999.9999999', '100000'];
  const baseUnits = 0.05;
  for (const amount of amounts) {
    const quote = calculateFee({ amount, asset: 'XLM', rule: xlmRule });
    assert.ok(Number(quote.margin) > 0, `margin must be positive for ${amount} XLM`);
    assert.ok(Number(quote.fee) > baseUnits, `fee must recover the fixed cost for ${amount} XLM`);
    assert.ok(Number(quote.netAmount) > 0, `net amount must remain positive for ${amount} XLM`);
  }
});

test('rejects a fee that would consume the whole payment', () => {
  assert.throws(
    () => calculateFee({ amount: '0.1500000', asset: 'XLM', rule: xlmRule }),
    (error) => error instanceof FeeRuleError && error.code === 'FEE_EXCEEDS_AMOUNT',
  );
});

test('a persisted rule that violates the margin invariant is never used to price a payment', () => {
  const invalid = { ...xlmRule, id: 'legacy', minFee: '0.0100000', baseCost: '0.0500000' };
  assert.throws(
    () => normalizeFeeRule(invalid),
    (error) => error.code === 'FEE_RULE_INVALID' && /greater than baseCost/.test(error.message),
  );

  const rule = resolveFeeRule({ rules: [invalid, { ...xlmRule, id: 'valid' }], sourceCurrency: 'XLM', targetCurrency: 'USDC', asset: 'XLM' });
  assert.equal(rule.id, 'valid');
});

test('rejects rules whose cap is below the floor or whose percentages are out of range', () => {
  assert.throws(
    () => normalizeFeeRule({ ...xlmRule, maxFee: '0.1000000' }),
    (error) => error.code === 'FEE_RULE_INVALID' && /maxFee/.test(error.message),
  );
  assert.throws(
    () => normalizeFeeRule({ ...xlmRule, rateBps: 10001 }),
    (error) => error.code === 'FEE_RULE_INVALID',
  );
  assert.throws(
    () => normalizeFeeRule({ ...xlmRule, baseCost: '-1' }),
    (error) => error.code === 'FEE_RULE_INVALID',
  );
});

test('resolves per-corridor rules most-specific-first', () => {
  const rules = [
    { id: 'global', sourceCurrency: '*', targetCurrency: '*', rateBps: 100, baseCost: '0.01', minFee: '0.02' },
    { id: 'target-only', sourceCurrency: '*', targetCurrency: 'USDC', rateBps: 100, baseCost: '0.02', minFee: '0.03' },
    { id: 'source-only', sourceCurrency: 'NGN', targetCurrency: '*', rateBps: 150, baseCost: '10', minFee: '25' },
    { id: 'corridor', sourceCurrency: 'NGN', targetCurrency: 'USDC', rateBps: 200, baseCost: '20', minFee: '50' },
    { id: 'inactive', sourceCurrency: 'NGN', targetCurrency: 'USDC', rateBps: 900, baseCost: '1', minFee: '2', active: false },
  ];

  const corridor = resolveFeeRule({ rules, sourceCurrency: 'NGN', targetCurrency: 'USDC', asset: 'NGN' });
  assert.equal(corridor.id, 'corridor');
  assert.equal(corridor.match, FEE_RULE_MATCH.CORRIDOR);

  const sourceOnly = resolveFeeRule({ rules, sourceCurrency: 'NGN', targetCurrency: 'XLM', asset: 'NGN' });
  assert.equal(sourceOnly.id, 'source-only');
  assert.equal(sourceOnly.match, FEE_RULE_MATCH.SOURCE);

  const targetOnly = resolveFeeRule({ rules, sourceCurrency: 'EUR', targetCurrency: 'USDC', asset: 'EUR' });
  assert.equal(targetOnly.id, 'target-only');

  const fallback = resolveFeeRule({ rules, sourceCurrency: 'GBP', targetCurrency: 'GHS', asset: 'GBP' });
  assert.equal(fallback.id, 'global');
});

test('prices per-corridor rules in the source asset precision', () => {
  const rules = [
    { id: 'ngn-usdc', sourceCurrency: 'NGN', targetCurrency: 'USDC', rateBps: 150, baseCost: '10.00', minFee: '25.00' },
  ];
  const micro = priceWithRules({ amount: '500.00', asset: 'NGN', sourceCurrency: 'NGN', targetCurrency: 'USDC', rules });
  assert.equal(micro.fee, '25.00');
  assert.equal(micro.clamped, 'min');
  assert.equal(micro.rule.id, 'ngn-usdc');

  const normal = priceWithRules({ amount: '10000.00', asset: 'NGN', sourceCurrency: 'NGN', targetCurrency: 'USDC', rules });
  // 1.5% of 10000 = 150, plus 10 fixed.
  assert.equal(normal.fee, '160.00');
  assert.equal(normal.margin, '150.00');
});

test('falls back to the built-in schedule when no rule matches or is persisted', async () => {
  resetFeeRuleCache();
  const quote = await calculateQuoteFee({ db: {}, amount: '500', asset: 'XLM', sourceCurrency: 'XLM', targetCurrency: 'USDC' });
  assert.equal(quote.rule.source, 'builtin');
  assert.equal(quote.rule.match, FEE_RULE_MATCH.SOURCE);
  assert.ok(Number(quote.margin) > 0);
});

test('overlapping corridor, partner and global rules select the most specific rule', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const rules = [
    { id: 'global-promo', sourceCurrency: '*', targetCurrency: '*', rateBps: 50, baseCost: '0.01', minFee: '0.02', maxFee: '25', priority: 9000, version: 9 },
    { id: 'partner-promo', sourceCurrency: '*', targetCurrency: 'GHS', rateBps: 75, baseCost: '1', minFee: '2', maxFee: '50', priority: 9000, version: 1 },
    { id: 'source-promo', sourceCurrency: 'NGN', targetCurrency: '*', rateBps: 100, baseCost: '2', minFee: '3', maxFee: '60', priority: 5000, version: 1 },
    { id: 'corridor-standard', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 125, baseCost: '3', minFee: '4', maxFee: '70', priority: 100, version: 1 },
    { id: 'corridor-priority', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 150, baseCost: '4', minFee: '5', maxFee: '80', priority: 800, version: 2 },
    { id: 'corridor-lower-priority', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 900, baseCost: '4', minFee: '5', maxFee: '80', priority: 799, version: 99 },
  ];

  const corridor = resolveFeeRule({ rules, sourceCurrency: 'NGN', targetCurrency: 'GHS', asset: 'NGN', now });
  assert.equal(corridor.id, 'corridor-priority');
  assert.equal(corridor.match, FEE_RULE_MATCH.CORRIDOR);
  assert.equal(corridor.priority, 800);
  assert.equal(corridor.rateBps, 150);

  const withoutCorridor = rules.filter((rule) => !rule.id.startsWith('corridor-'));
  const sourceOnly = resolveFeeRule({ rules: withoutCorridor, sourceCurrency: 'NGN', targetCurrency: 'GHS', asset: 'NGN', now });
  assert.equal(sourceOnly.id, 'source-promo');
  assert.equal(sourceOnly.match, FEE_RULE_MATCH.SOURCE);

  const targetOnly = resolveFeeRule({
    rules: rules.filter((rule) => ['global-promo', 'partner-promo'].includes(rule.id)),
    sourceCurrency: 'NGN',
    targetCurrency: 'GHS',
    asset: 'NGN',
    now,
  });
  assert.equal(targetOnly.id, 'partner-promo');
  assert.equal(targetOnly.match, FEE_RULE_MATCH.TARGET);

  const fallback = resolveFeeRule({
    rules: rules.filter((rule) => rule.id === 'global-promo'),
    sourceCurrency: 'GBP',
    targetCurrency: 'KES',
    asset: 'GBP',
    now,
  });
  assert.equal(fallback.id, 'global-promo');
  assert.equal(fallback.match, FEE_RULE_MATCH.DEFAULT);
});

test('equal specificity and priority ties resolve by newer version then source order', () => {
  const rules = [
    { id: 'older', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 100, baseCost: '1', minFee: '2', priority: 500, version: 1 },
    { id: 'newer-first', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 200, baseCost: '1', minFee: '2', priority: 500, version: 2 },
    { id: 'newer-second', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 300, baseCost: '1', minFee: '2', priority: 500, version: 2 },
  ];
  const winner = resolveFeeRule({ rules, sourceCurrency: 'NGN', targetCurrency: 'GHS', asset: 'NGN' });
  assert.equal(winner.id, 'newer-first');
  assert.equal(winner.rateBps, 200);
});

test('percentage plus flat fee clamps at exact decimal minFee and maxFee bounds', () => {
  const rules = [
    { id: 'ngn-tier', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 125, baseCost: '12.34', minFee: '25.00', maxFee: '500.00', priority: 10 },
  ];

  const micro = priceWithRules({ amount: '1000.00', asset: 'NGN', sourceCurrency: 'NGN', targetCurrency: 'GHS', rules });
  assert.equal(micro.variableFee, '12.50');
  assert.equal(micro.fee, '25.00');
  assert.equal(micro.clamped, 'min');
  assert.equal(micro.margin, '12.66');
  assert.equal(micro.netAmount, '975.00');

  const mid = priceWithRules({ amount: '10000.00', asset: 'NGN', sourceCurrency: 'NGN', targetCurrency: 'GHS', rules });
  assert.equal(mid.variableFee, '125.00');
  assert.equal(mid.fee, '137.34');
  assert.equal(mid.clamped, null);
  assert.equal(mid.margin, '125.00');
  assert.equal(mid.netAmount, '9862.66');

  const large = priceWithRules({ amount: '100000.00', asset: 'NGN', sourceCurrency: 'NGN', targetCurrency: 'GHS', rules });
  assert.equal(large.variableFee, '1250.00');
  assert.equal(large.fee, '500.00');
  assert.equal(large.clamped, 'max');
  assert.equal(large.margin, '487.66');
  assert.equal(large.netAmount, '99500.00');
});

test('inactive and expired rules are ignored for selection and pricing', async () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const rules = [
    { id: 'expired-corridor', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 900, baseCost: '1', minFee: '2', maxFee: '50', priority: 9000, expiresAt: '2026-12-20T11:59:59Z' },
    { id: 'inactive-corridor', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 901, baseCost: '1', minFee: '2', maxFee: '50', priority: 9000, active: false },
    { id: 'expired-source', sourceCurrency: 'NGN', targetCurrency: '*', rateBps: 902, baseCost: '1', minFee: '2', maxFee: '50', priority: 8000, expiresAt: new Date('2026-12-19T00:00:00Z') },
    { id: 'active-corridor', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 150, baseCost: '4', minFee: '5', maxFee: '80', priority: 10 },
    { id: 'future-corridor', sourceCurrency: 'NGN', targetCurrency: 'GHS', rateBps: 175, baseCost: '4', minFee: '5', maxFee: '80', priority: 5, expiresAt: '2026-12-20T12:00:01Z' },
  ];

  const winner = resolveFeeRule({ rules, sourceCurrency: 'NGN', targetCurrency: 'GHS', asset: 'NGN', now });
  assert.equal(winner.id, 'active-corridor');
  assert.equal(winner.match, FEE_RULE_MATCH.CORRIDOR);

  const futureWinner = resolveFeeRule({
    rules: rules.filter((rule) => rule.id !== 'active-corridor'),
    sourceCurrency: 'NGN',
    targetCurrency: 'GHS',
    asset: 'NGN',
    now: Date.parse('2026-12-20T12:00:00.500Z'),
  });
  assert.equal(futureWinner.id, 'future-corridor');

  resetFeeRuleCache();
  const db = {
    feeRule: {
      findMany: async () => [
        { id: 'expired-db', sourceCurrency: 'XLM', targetCurrency: 'USDC', rateBps: 900, baseCost: '0.02', minFee: '0.10', maxFee: '10', priority: 999, version: 1, active: true, expiresAt: new Date(Date.now() - 1000) },
        { id: 'active-db', sourceCurrency: 'XLM', targetCurrency: 'USDC', rateBps: 100, baseCost: '0.05', minFee: '0.20', maxFee: '5.00', priority: 10, version: 3, active: true },
      ],
    },
  };
  const quote = await calculateQuoteFee({ db, amount: '100.0000000', asset: 'XLM', sourceCurrency: 'XLM', targetCurrency: 'USDC' });
  assert.equal(quote.rule.id, 'active-db');
  assert.equal(quote.fee, '1.0500000');
  assert.equal(quote.margin, '1.0000000');
  resetFeeRuleCache();
});

test('admin-created rules are validated, audited and immediately usable for quoting', async () => {
  resetFeeRuleCache();
  const rows = [];
  const db = {
    feeRule: {
      findMany: async ({ where } = {}) => rows.filter((row) => !where?.active || row.active),
      findUnique: async ({ where }) => rows.find((row) => (
        where.id ? row.id === where.id : row.sourceCurrency === where.sourceCurrency_targetCurrency?.sourceCurrency
      )) || null,
      create: async ({ data }) => {
        const row = { id: `fee_${rows.length + 1}`, ...data, version: data.version ?? 1 };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const index = rows.findIndex((row) => row.id === where.id);
        rows[index] = { ...rows[index], ...data };
        return rows[index];
      },
      delete: async ({ where }) => {
        const index = rows.findIndex((row) => row.id === where.id);
        return rows.splice(index, 1)[0];
      },
    },
  };
  const created = await createFeeRule({
    db,
    actorId: 'admin_1',
    input: { sourceCurrency: 'xlm', targetCurrency: 'usdc', rateBps: 250, baseCost: '0.02', minFee: '0.1', maxFee: '10' },
  });
  assert.equal(created.sourceCurrency, 'XLM');
  assert.equal(created.targetCurrency, 'USDC');
  assert.equal(created.version, 1);

  await assert.rejects(
    () => createFeeRule({ db, input: { minFee: '0.01', baseCost: '0.05' } }),
    (error) => error.code === 'FEE_RULE_INVALID',
  );

  // The new rule takes effect for the very next quote without any cache reset.
  const quote = await calculateQuoteFee({ db, amount: '0.2', asset: 'XLM', sourceCurrency: 'XLM', targetCurrency: 'USDC' });
  assert.equal(quote.rule.id, created.id);
  assert.equal(quote.fee, '0.1000000');
  assert.equal(quote.marginPositive, true);
  resetFeeRuleCache();
});
