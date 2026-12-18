const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';
process.env.SUPPORTED_FIAT_CURRENCIES = 'NGN,GHS,KES,USD,EUR,GBP';

const injectMock = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const rateState = {
  mode: 'ok',
  rates: {
    'USDC:NGN': '1550',
    'USDC:KES': '129',
    'XLM:NGN': '2400',
    'XLM:KES': '200',
  },
};

injectMock('pricing/fxAggregator', {
  FxAggregatorError: class FxAggregatorError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  },
  FX_ERROR_CODES: {
    ALL_PROVIDERS_FAILED: 'FX_ALL_PROVIDERS_FAILED',
    OPEN_CIRCUIT: 'FX_OPEN_CIRCUIT',
    NO_FRESH_RATE: 'FX_NO_FRESH_RATE',
    UNSUPPORTED_PAIR: 'FX_UNSUPPORTED_PAIR',
  },
  resetFxAggregatorState: () => {},
  fetchAggregatedRate: async ({ sourceCurrency, targetCurrency }) => {
    if (rateState.mode === 'fail') {
      throw new Error('rate provider unavailable');
    }
    const rate = rateState.rates[`${sourceCurrency}:${targetCurrency}`] || '1';
    const now = new Date();
    return {
      provider: 'stub',
      sourceCurrency,
      targetCurrency,
      sourceTimestamp: now,
      rate,
      spread: '0',
      effectiveRate: rate,
      providers: [],
      raw: { conversion_rate: rate },
    };
  },
});

const config = require('../src/config/env');
Object.assign(config.pricing, {
  exchangeRateApiKey: 'stub-key',
  fxAggregatorEnabled: true,
  maxRetries: 0,
  supportedFiatCurrencies: ['NGN', 'GHS', 'KES', 'USD', 'EUR', 'GBP'],
});

let user;
let quotes;
let executeCalls;

const prismaMock = {
  user: {
    findUnique: async () => user,
    create: async ({ data }) => {
      user = { id: 'u_local_1', locale: 'en', ...data };
      return user;
    },
    update: async ({ data }) => {
      Object.assign(user, data);
      return user;
    },
    updateMany: async ({ data }) => {
      if (!user.pendingSend) return { count: 0 };
      user.pendingSend = data.pendingSend;
      return { count: 1 };
    },
  },
  transaction: {
    findFirst: async () => ({ id: 'tx_previous', status: 'success' }),
  },
  alias: {
    findUnique: async () => null,
    findFirst: async () => null,
  },
  quote: {
    create: async ({ data }) => {
      const quote = { id: `quote_${quotes.length + 1}`, ...data };
      quotes.push(quote);
      return quote;
    },
  },
};

injectMock('common/prisma', prismaMock);
injectMock('wallet/wallet.service', {
  createOrGetWallet: async () => ({ publicKey: 'GRECIPIENTWALLETADDRESS' }),
});
injectMock('wallet/stellar.adapter', {
  validateAddress: () => true,
});
injectMock('payment/payment.orchestrator', {
  executePayment: async (args) => {
    executeCalls.push(args);
    return {
      transaction: { id: 'tx_exec_1', status: 'success', asset: args.asset, amount: args.amount },
      receipt: { transactionId: 'tx_exec_1' },
    };
  },
});
injectMock('compliance/pin.service', {
  verifyPin: (text, hash) => text === '1234' && hash === 'hashed:1234',
});

const pricingService = require('../src/pricing/pricing.service');
const conversationFsm = require('../src/whatsapp/conversationFsm');
const { processMessage } = require('../src/whatsapp/assistant.service');

const senderPhone = '+2348000000001';

const resetState = () => {
  user = {
    id: 'u_local_1',
    phoneNumber: senderPhone,
    whatsappName: 'Ada',
    locale: 'en',
    pinHash: 'hashed:1234',
    pendingSend: null,
  };
  quotes = [];
  executeCalls = [];
  rateState.mode = 'ok';
  conversationFsm._resetMemoryStores();
};

beforeEach(resetState);

const runSend = async (text) => {
  const replies = [];
  const notify = async (_phone, message) => replies.push(message);
  await processMessage(senderPhone, 'Ada', text, { notify, prisma: prismaMock });
  return replies;
};

test('Nigerian recipient displays the local NGN amount, rate and quote validity', async () => {
  const replies = await runSend('send 10 USDC to +2348031234567');
  assert.equal(replies.length, 1);
  const confirmation = replies[0];
  assert.match(confirmation, /Recipient gets about/);
  assert.match(confirmation, /NGN/);
  assert.match(confirmation, /Rate: 1 USDC = 1550 NGN/);
  assert.match(confirmation, /Quote valid for 5 minutes/);
  assert.equal(user.pendingSend.targetCurrency, 'NGN');
  assert.equal(user.pendingSend.targetAmount, '15345.00');
  assert.equal(user.pendingSend.rate, '1550');
  assert.ok(user.pendingSend.quoteExpiresAt);
});

test('Kenyan recipient displays the local KES amount and rate', async () => {
  const replies = await runSend('send 10 USDC to +254712345678');
  assert.equal(replies.length, 1);
  const confirmation = replies[0];
  assert.match(confirmation, /Recipient gets about/);
  assert.match(confirmation, /KES/);
  assert.match(confirmation, /Rate: 1 USDC = 129 KES/);
  assert.equal(user.pendingSend.targetCurrency, 'KES');
  assert.equal(user.pendingSend.targetAmount, '1277.10');
  assert.equal(user.pendingSend.rate, '129');
});

test('raw Stellar recipient shows no local-currency line and executes with the stored quote id', async () => {
  const address = 'GD3VNEWRECIPIENTWALLETADDRESS';
  const replies = await runSend(`send 10 USDC to ${address}`);
  assert.equal(replies.length, 1);
  const confirmation = replies[0];
  assert.equal(confirmation.includes('Recipient gets'), false);
  assert.equal(confirmation.includes('Rate:'), false);
  assert.equal(confirmation.includes('NGN'), false);
  assert.equal(confirmation.includes('KES'), false);
  assert.ok(user.pendingSend.quoteId);
  const storedQuoteId = user.pendingSend.quoteId;

  const pinReplies = await runSend('1234');
  assert.equal(pinReplies.at(-1).includes('Payment success'), true);
  assert.equal(executeCalls.length, 1);
  assert.equal(executeCalls[0].quoteId, storedQuoteId);
});

test('rate provider failure omits the local-currency line without blocking the payment', async () => {
  rateState.mode = 'fail';
  const replies = await runSend('send 10 USDC to +254712345678');
  assert.equal(replies.length, 1);
  const confirmation = replies[0];
  assert.equal(confirmation.includes('Recipient gets'), false);
  assert.equal(confirmation.includes('Rate:'), false);
  assert.equal(confirmation.includes('KES'), false);

  const pinReplies = await runSend('1234');
  assert.equal(pinReplies.at(-1).includes('Payment success'), true);
  assert.equal(executeCalls.length, 1);
  assert.equal(executeCalls[0].asset, 'USDC');
});

test('validateQuoteForExecution accepts a quote whose target is the recipient local currency', async () => {
  const tx = {
    quote: {
      create: async ({ data }) => ({ id: 'quote_local', ...data }),
    },
  };
  const quote = await pricingService.createQuote({
    userId: user.id,
    sourceCurrency: 'USDC',
    targetCurrency: 'NGN',
    sourceAmount: '10',
    route: 'stellar',
    provider: 'stellar',
    tx,
  });
  const validated = await pricingService.validateQuoteForExecution({
    quote,
    userId: user.id,
    asset: 'USDC',
    amount: '10.0000000',
  });
  assert.equal(validated.targetCurrency, 'NGN');
  assert.equal(validated.rate, '1550');
});
