process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Keypair } = require('@stellar/stellar-sdk');

const injectMock = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const realFxAggregator = require('../src/pricing/fxAggregator');
const config = require('../src/config/env');
const originalPricing = { ...config.pricing };

const ratesByPair = new Map();
let failRateProvider = false;

injectMock('pricing/fxAggregator', {
  ...realFxAggregator,
  fetchAggregatedRate: async ({ sourceCurrency, targetCurrency }) => {
    if (failRateProvider) {
      throw new realFxAggregator.FxAggregatorError(
        realFxAggregator.FX_ERROR_CODES.ALL_PROVIDERS_FAILED,
        'Rate provider unavailable',
      );
    }
    const key = `${sourceCurrency}:${targetCurrency}`;
    const rate = ratesByPair.get(key);
    if (!rate) {
      throw new realFxAggregator.FxAggregatorError(
        realFxAggregator.FX_ERROR_CODES.UNSUPPORTED_PAIR,
        `No rate for ${key}`,
      );
    }
    const now = new Date();
    return {
      provider: 'stub-fx',
      sourceCurrency,
      targetCurrency,
      rate: String(rate),
      sourceTimestamp: now,
      stale: false,
      raw: { conversion_rate: Number(rate) },
    };
  },
});

const quoteStore = new Map();
const recipientWallets = new Map();
const executedPayments = [];

const senderUser = {
  id: 'u_sender_1',
  phoneNumber: '+2348000000001',
  whatsappName: 'Ada',
  locale: 'en',
  pinHash: 'hashed:1234',
  pendingSend: null,
};

const prismaMock = {
  user: {
    findUnique: async () => senderUser,
    update: async ({ data }) => {
      if ('pendingSend' in data) {
        senderUser.pendingSend = data.pendingSend && typeof data.pendingSend === 'object' && !('toJSON' in data.pendingSend)
          ? data.pendingSend
          : (data.pendingSend?.constructor?.name === 'DbNull' ? null : data.pendingSend);
      }
      if ('lastCustomerInteractionAt' in data) {
        senderUser.lastCustomerInteractionAt = data.lastCustomerInteractionAt;
      }
      return senderUser;
    },
    updateMany: async ({ data }) => {
      if (senderUser.pendingSend) {
        senderUser.pendingSend = data.pendingSend?.constructor?.name === 'DbNull' ? null : data.pendingSend;
        return { count: 1 };
      }
      return { count: 0 };
    },
  },
  alias: {
    findUnique: async () => null,
    findFirst: async () => null,
    findMany: async () => [],
  },
  contact: {
    findMany: async () => [],
  },
  transaction: {
    findFirst: async () => ({ id: 'tx_prior_1', status: 'success' }),
    findMany: async () => [{ id: 'tx_prior_1', status: 'success' }],
  },
  quote: {
    create: async ({ data }) => {
      const row = { id: `q_${quoteStore.size + 1}`, ...data, createdAt: new Date(), updatedAt: new Date() };
      quoteStore.set(row.id, row);
      return { ...row };
    },
    findUnique: async ({ where }) => {
      const q = quoteStore.get(where.id);
      return q ? { ...q } : null;
    },
    findFirst: async ({ where }) => {
      for (const q of quoteStore.values()) {
        if (where?.idempotencyKey && q.idempotencyKey === where.idempotencyKey) return { ...q };
      }
      return null;
    },
  },
  feeRule: {
    findMany: async () => [],
  },
};

injectMock('common/prisma', prismaMock);
injectMock('wallet/wallet.service', {
  createOrGetWallet: async ({ phoneNumber }) => {
    if (!recipientWallets.has(phoneNumber)) {
      recipientWallets.set(phoneNumber, {
        id: `w_${recipientWallets.size + 1}`,
        publicKey: Keypair.random().publicKey(),
      });
    }
    return recipientWallets.get(phoneNumber);
  },
});

const pricingService = require('../src/pricing/pricing.service');

injectMock('payment/payment.orchestrator', {
  executePayment: async (args) => {
    const storedQuote = args.quoteId ? quoteStore.get(args.quoteId) : null;
    if (storedQuote) {
      await pricingService.validateQuoteForExecution({
        quote: storedQuote,
        userId: args.sender.id,
        asset: args.asset,
        amount: args.amount,
      });
    }
    executedPayments.push({ ...args, validatedQuote: storedQuote });
    return {
      transaction: {
        id: 'tx_exec_1',
        status: 'success',
        amount: args.amount,
        asset: args.asset,
        destination: args.destination,
        quoteId: args.quoteId,
        createdAt: new Date(),
      },
      receipt: { transactionId: 'tx_exec_1' },
    };
  },
});

injectMock('compliance/pin.service', {
  verifyPin: (text, hash) => text === '1234' && hash === 'hashed:1234',
});

const { processMessage } = require('../src/whatsapp/assistant.service');
const { getRecipientDisplayCurrency } = require('../src/utils/validators');
const conversationFsm = require('../src/whatsapp/conversationFsm');

beforeEach(async () => {
  quoteStore.clear();
  executedPayments.length = 0;
  ratesByPair.clear();
  failRateProvider = false;
  senderUser.locale = 'en';
  senderUser.pendingSend = null;
  await conversationFsm.clearSession(senderUser.phoneNumber).catch(() => null);
  config.pricing.exchangeRateApiKey = 'test-fx-key';
  config.pricing.fxAggregatorEnabled = true;
  config.pricing.spreadBasisPoints = 0;
  config.pricing.supportedFiatCurrencies = ['NGN', 'GHS', 'KES', 'USD', 'EUR', 'GBP'];
});

afterEach(() => {
  Object.assign(config.pricing, originalPricing);
});

describe('Local-currency confirmation quote (#1275)', () => {
  test('maps recipient phone country to display currency and skips raw Stellar addresses', () => {
    assert.equal(getRecipientDisplayCurrency('+2348012345678'), 'NGN');
    assert.equal(getRecipientDisplayCurrency('+233201234567'), 'GHS');
    assert.equal(getRecipientDisplayCurrency('+254712345678'), 'KES');
    assert.equal(getRecipientDisplayCurrency('+12025550123'), null);
    assert.equal(getRecipientDisplayCurrency(Keypair.random().publicKey()), null);
  });

  test('+234 recipient shows NGN estimate with about, rate, and validity, and executes with stored quoteId', async () => {
    ratesByPair.set('USDC:NGN', '1550');
    const messages = [];
    const notify = async (_to, body) => { messages.push(body); };

    await processMessage(senderUser.phoneNumber, 'Ada', 'send 10 USDC to +2348098765432', { notify, prisma: prismaMock });

    assert.equal(messages.length, 1);
    assert.match(messages[0], /Recipient gets: about .*NGN|Recipient gets: about .*₦/i);
    assert.match(messages[0], /15,345\.00/);
    assert.match(messages[0], /Rate: 1 USDC = 1550 NGN/);
    assert.match(messages[0], /Quote valid for: 5 min/);

    assert.ok(senderUser.pendingSend.quoteId);
    assert.equal(senderUser.pendingSend.targetCurrency, 'NGN');
    assert.equal(senderUser.pendingSend.targetAmount, '15345.00');
    assert.equal(senderUser.pendingSend.rate, '1550');
    assert.ok(senderUser.pendingSend.quoteExpiresAt);

    // Submitting PIN executes payment using the stored USDC->NGN quoteId and passes validateQuoteForExecution.
    const storedQuoteId = senderUser.pendingSend.quoteId;
    await processMessage(senderUser.phoneNumber, 'Ada', '1234', { notify, prisma: prismaMock });

    assert.equal(executedPayments.length, 1);
    assert.equal(executedPayments[0].quoteId, storedQuoteId);
    assert.equal(executedPayments[0].validatedQuote.sourceCurrency, 'USDC');
    assert.equal(executedPayments[0].validatedQuote.targetCurrency, 'NGN');
  });

  test('+254 recipient shows KES estimate, rate, and validity', async () => {
    ratesByPair.set('USDC:KES', '129');
    const messages = [];
    const notify = async (_to, body) => { messages.push(body); };

    await processMessage(senderUser.phoneNumber, 'Ada', 'send 10 USDC to +254712345678', { notify, prisma: prismaMock });

    assert.equal(messages.length, 1);
    assert.match(messages[0], /Recipient gets: about .*KES/i);
    assert.match(messages[0], /1,277\.10/);
    assert.match(messages[0], /Rate: 1 USDC = 129 KES/);
    assert.match(messages[0], /Quote valid for: 5 min/);
    assert.equal(senderUser.pendingSend.targetCurrency, 'KES');
    assert.equal(senderUser.pendingSend.targetAmount, '1277.10');
    assert.equal(senderUser.pendingSend.rate, '129');
  });

  test('raw Stellar G-address shows no local-currency or rate line', async () => {
    ratesByPair.set('USDC:NGN', '1550');
    const dest = Keypair.random().publicKey();
    const messages = [];
    const notify = async (_to, body) => { messages.push(body); };

    await processMessage(senderUser.phoneNumber, 'Ada', `send 10 USDC to ${dest}`, { notify, prisma: prismaMock });

    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0], /Recipient gets:/);
    assert.doesNotMatch(messages[0], /Rate:/);
    assert.equal(senderUser.pendingSend.targetCurrency, undefined);
    assert.equal(senderUser.pendingSend.targetAmount, undefined);
    assert.equal(senderUser.pendingSend.rate, undefined);
    assert.ok(senderUser.pendingSend.quoteId);
  });

  test('rate provider failure shows no local-currency line and does not block confirmation or execution', async () => {
    failRateProvider = true;
    const messages = [];
    const notify = async (_to, body) => { messages.push(body); };

    await processMessage(senderUser.phoneNumber, 'Ada', 'send 10 USDC to +2348098765432', { notify, prisma: prismaMock });

    assert.equal(messages.length, 1);
    assert.match(messages[0], /Please confirm this payment:/);
    assert.doesNotMatch(messages[0], /Recipient gets:/);
    assert.doesNotMatch(messages[0], /Rate:/);
    assert.ok(senderUser.pendingSend.quoteId, 'fallback same-asset quote should still be created');
    assert.equal(senderUser.pendingSend.targetAmount, undefined);
    assert.equal(senderUser.pendingSend.rate, undefined);

    await processMessage(senderUser.phoneNumber, 'Ada', '1234', { notify, prisma: prismaMock });
    assert.equal(executedPayments.length, 1);
  });

  test('renders localized French confirmation lines for +233 GHS recipient', async () => {
    senderUser.locale = 'fr';
    ratesByPair.set('USDC:GHS', '15');
    const messages = [];
    const notify = async (_to, body) => { messages.push(body); };

    await processMessage(senderUser.phoneNumber, 'Ada', 'send 10 USDC to +233201234567', { notify, prisma: prismaMock });

    assert.equal(messages.length, 1);
    assert.match(messages[0], /Le destinataire reçoit : environ .*GHS/i);
    assert.match(messages[0], /Taux : 1 USDC = 15 GHS/);
    assert.match(messages[0], /Devis valable pendant : 5 min/);
  });

  test('omits "about" for firm quotes in high-risk confirmation', async () => {
    const now = new Date();
    senderUser.pendingSend = {
      version: 1,
      stateId: 'ps_firm_1',
      step: 'AWAITING_HIGH_RISK_CONFIRMATION',
      amount: '10',
      asset: 'USDC',
      quoteId: 'q_firm_1',
      quoteExpiresAt: new Date(now.getTime() + 60 * 1000).toISOString(),
      targetCurrency: 'NGN',
      targetAmount: '15500.00',
      rate: '1550',
      quoteFirm: true,
      destination: Keypair.random().publicKey(),
      alias: '+2348098765432',
      routeType: 'domestic',
      recipientPhoneNumber: '+2348098765432',
      requestedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
      isHighRisk: true,
      highRiskConfirmed: false,
      fingerprint: 'SDA-FP-12345678',
    };

    const messages = [];
    const notify = async (_to, body) => { messages.push(body); };

    await processMessage(senderUser.phoneNumber, 'Ada', 'YES', { notify, prisma: prismaMock });

    assert.equal(messages.length, 1);
    assert.match(messages[0], /Recipient gets: (?!about ).*15,500\.00/);
    assert.doesNotMatch(messages[0], /about/i);
    assert.match(messages[0], /Rate: 1 USDC = 1550 NGN/);
    assert.match(messages[0], /Quote valid for: 1 min/);
  });
});
