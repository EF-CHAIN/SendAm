'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const money = require('../src/utils/money');
const {
  PAYOUT_STATUSES,
  REQUIRED_ADAPTER_METHODS,
  SANDBOX_MAGIC_ACCOUNTS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  assertPayoutAdapter,
  buildSignedSandboxCallback,
  createPayoutAdapter,
  createSandboxPayoutAdapter,
} = require('../src/payout');

const DECIMAL_STRING_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

/**
 * Reusable contract test suite for any PayoutAdapter implementation (#1241).
 */
function runPayoutAdapterContractSuite({
  name,
  createAdapter,
  buildSignedConfirmation,
}) {
  describe(`PayoutAdapter contract (${name})`, () => {
    it('passes assertPayoutAdapter and quotes decimal-string amounts', async () => {
      const adapter = assertPayoutAdapter(createAdapter());
      const q = await adapter.quote({
        sourceAsset: 'USDC',
        sourceAmount: '25.5000000',
        targetCurrency: 'NGN',
      });

      assert.equal(typeof q.quoteId, 'string');
      assert.ok(q.quoteId.length > 0);
      for (const field of ['rate', 'targetAmount', 'fee']) {
        assert.equal(typeof q[field], 'string', `${field} must be a decimal string`);
        assert.match(q[field], DECIMAL_STRING_RE, `${field} must be canonical decimal`);
      }
      assert.doesNotThrow(() => money.assertValidAmount(q.targetAmount, 'NGN'));
      assert.ok(Number.isFinite(Date.parse(q.expiresAt)));
      await assert.rejects(
        () => adapter.quote({ sourceAsset: 'USDC', sourceAmount: 25.5, targetCurrency: 'NGN' }),
        /decimal string/i,
      );
    });

    it('initiates payouts idempotently on reference and queries status', async () => {
      const adapter = createAdapter();
      const q = await adapter.quote({
        sourceAsset: 'USDC',
        sourceAmount: '10.0000000',
        targetCurrency: 'NGN',
      });
      const recipient = {
        accountNumber: '0123456789',
        bankCode: '058',
        accountName: 'Ada Lovelace',
      };

      const first = await adapter.initiatePayout({
        quoteId: q.quoteId,
        reference: 'ref_idem_001',
        recipient,
        targetAmount: q.targetAmount,
      });
      const second = await adapter.initiatePayout({
        quoteId: q.quoteId,
        reference: 'ref_idem_001',
        recipient,
        targetAmount: q.targetAmount,
      });

      assert.ok(PAYOUT_STATUSES.includes(first.status));
      assert.equal(second.partnerReference, first.partnerReference);
      assert.equal(second.status, first.status);

      const status = await adapter.getPayoutStatus(first.partnerReference);
      assert.equal(status.status, first.status);
      assert.ok(Number.isFinite(Date.parse(status.updatedAt)));

      await assert.rejects(
        () => adapter.initiatePayout({
          quoteId: q.quoteId,
          reference: 'ref_idem_001',
          recipient: { ...recipient, accountNumber: '9876543210' },
          targetAmount: q.targetAmount,
        }),
        /idempotency conflict/i,
      );
      await assert.rejects(() => adapter.getPayoutStatus('unknown_partner_ref'), /unknown/i);
    });

    it('verifies valid signed callbacks and rejects tampered bodies or stale timestamps', async () => {
      const fixedNow = 1_750_000_000_000;
      const adapter = createAdapter({ now: () => fixedNow });
      const valid = buildSignedConfirmation({
        eventId: 'evt_contract_1',
        partnerReference: 'sbx_pay_abc123',
        reference: 'ref_001',
        status: 'paid',
        targetAmount: '15920.00',
        now: fixedNow,
      });

      const verified = await adapter.verifyConfirmation({
        rawBody: Buffer.from(valid.rawBody, 'utf8'),
        headers: {
          [TIMESTAMP_HEADER.toUpperCase()]: valid.headers[TIMESTAMP_HEADER],
          [SIGNATURE_HEADER]: valid.headers[SIGNATURE_HEADER],
        },
      });
      assert.equal(verified.eventId, 'evt_contract_1');
      assert.equal(verified.partnerReference, 'sbx_pay_abc123');
      assert.equal(verified.status, 'paid');

      const tamperedBody = valid.rawBody.replace('"paid"', '"failed"');
      await assert.rejects(
        () => adapter.verifyConfirmation({ rawBody: tamperedBody, headers: valid.headers }),
        /signature/i,
      );

      const stale = buildSignedConfirmation({
        eventId: 'evt_stale',
        partnerReference: 'sbx_pay_abc123',
        status: 'paid',
        timestamp: Math.floor(fixedNow / 1000) - 600,
        now: fixedNow,
      });
      await assert.rejects(
        () => adapter.verifyConfirmation({ rawBody: stale.rawBody, headers: stale.headers }),
        /timestamp|tolerance/i,
      );
    });
  });
}

const TEST_SECRET = 'sandbox-test-hmac-secret-at-least-32-chars';

runPayoutAdapterContractSuite({
  name: 'sandboxPayoutAdapter',
  createAdapter: (overrides = {}) => createSandboxPayoutAdapter({
    secret: TEST_SECRET,
    ...overrides,
  }),
  buildSignedConfirmation: (params) => buildSignedSandboxCallback({
    secret: TEST_SECRET,
    ...params,
  }),
});

describe('assertPayoutAdapter shape checks', () => {
  it('rejects null, primitives, and adapters missing any required method', () => {
    assert.throws(() => assertPayoutAdapter(null), TypeError);
    assert.throws(() => assertPayoutAdapter('adapter'), TypeError);

    const complete = createSandboxPayoutAdapter({ secret: TEST_SECRET });
    for (const method of REQUIRED_ADAPTER_METHODS) {
      const broken = { ...complete };
      delete broken[method];
      assert.throws(
        () => assertPayoutAdapter(broken),
        new RegExp(`missing required method.*${method}`),
      );
    }
  });
});

describe('sandboxPayoutAdapter deterministic flags and production mainnet guard', () => {
  it('marks every response simulated: true and supports magic account outcomes', async () => {
    const adapter = createSandboxPayoutAdapter({ secret: TEST_SECRET });
    const q1 = await adapter.quote({ sourceAsset: 'USDC', sourceAmount: '5.0000000', targetCurrency: 'NGN' });
    assert.equal(q1.simulated, true);

    const failed = await adapter.initiatePayout({
      quoteId: q1.quoteId,
      reference: 'ref_magic_failed',
      recipient: { accountNumber: SANDBOX_MAGIC_ACCOUNTS.FAILED, bankCode: '058', accountName: 'Fail Case' },
      targetAmount: q1.targetAmount,
    });
    assert.equal(failed.simulated, true);
    assert.equal(failed.status, 'failed');
    const failedStatus = await adapter.getPayoutStatus(failed.partnerReference);
    assert.equal(failedStatus.simulated, true);
    assert.equal(failedStatus.status, 'failed');
    assert.ok(failedStatus.failureReason);

    const q2 = await adapter.quote({ sourceAsset: 'XLM', sourceAmount: '20.0000000', targetCurrency: 'NGN' });
    const slow = await adapter.initiatePayout({
      quoteId: q2.quoteId,
      reference: 'ref_magic_slow',
      recipient: { accountNumber: SANDBOX_MAGIC_ACCOUNTS.SLOW, bankCode: '044', accountName: 'Slow Case' },
      targetAmount: q2.targetAmount,
    });
    assert.equal(slow.status, 'processing');
  });

  it('refuses to load sandbox when NODE_ENV=production and Stellar network is public', () => {
    assert.throws(
      () => createPayoutAdapter({ nodeEnv: 'production', stellarNetwork: 'public', secret: TEST_SECRET }),
      /NODE_ENV=production.*public/i,
    );
    assert.throws(
      () => createPayoutAdapter({ provider: 'unknown', secret: TEST_SECRET }),
      /Unsupported PAYOUT_PROVIDER/i,
    );
    const testnetProd = createPayoutAdapter({
      nodeEnv: 'production',
      stellarNetwork: 'testnet',
      secret: TEST_SECRET,
    });
    assert.ok(testnetProd);
  });
});

module.exports = { runPayoutAdapterContractSuite };
