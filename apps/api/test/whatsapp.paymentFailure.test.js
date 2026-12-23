'use strict';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Prisma } = require('@prisma/client');

const injectMock = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const logs = [];
const record = (level) => (event, fields) => logs.push({ level, event, fields });
injectMock('utils/logger', {
  info: () => {}, debug: () => {}, warn: record('warn'), error: record('error'), sanitize: (value) => value,
});

const captured = [];
injectMock('observability/errors', {
  captureException: async (error, extra) => { captured.push({ error, extra }); },
});

const payments = [];
let executePayment;
injectMock('payment/payment.orchestrator', {
  executePayment: async (args) => {
    payments.push(args);
    return executePayment(args);
  },
});
injectMock('compliance/pin.service', { verifyPin: (pin) => pin === '1234' });

const { QuoteError } = require('../src/pricing/pricing.service');
const { catalog, t } = require('../src/i18n/messages');
const conversationFsm = require('../src/whatsapp/conversationFsm');
const { FAILURE_KEYS, paymentFailureKey } = require('../src/whatsapp/paymentFailure');
const { processMessage } = require('../src/whatsapp/assistant.service');

const PHONE = '+2348000001267';
const DESTINATION = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

const PIN_NOTICE = /PIN entered|Code PIN saisi/;
const PIN_NOTICE_PREFIXES = ['en', 'fr', 'es'].map(
  (locale) => catalog[locale].pin_security_notice.split('{masked}')[0],
);
const isPinNotice = (body) => PIN_NOTICE_PREFIXES.some((prefix) => body.startsWith(prefix));

const coded = (code, message = code) => Object.assign(new Error(message), { code });
const horizon = (transaction, operations) => Object.assign(new Error('Request failed with status code 400'), {
  response: { status: 400, data: { extras: { result_codes: { transaction, operations } } } },
});

const EXPECTED_FAILURES = [
  ['expired quote', new QuoteError('QUOTE_EXPIRED', 'Quote has expired.'), FAILURE_KEYS.QUOTE],
  ['mismatched quote', new QuoteError('QUOTE_AMOUNT', 'Quote amount does not match.'), FAILURE_KEYS.QUOTE],
  ['velocity limit', coded('VELOCITY_LIMIT_EXCEEDED'), FAILURE_KEYS.LIMIT],
  ['single limit', new Error('This payment exceeds your tier 1 single transaction limit.'), FAILURE_KEYS.LIMIT],
  ['daily limit', new Error('This payment exceeds your tier 1 daily limit.'), FAILURE_KEYS.LIMIT],
  ['KYC missing', new Error('KYC approval is required before sending money.'), FAILURE_KEYS.KYC],
  ['screening review', coded('SANCTIONS_REVIEW'), FAILURE_KEYS.BLOCKED],
  ['risk block', coded('CRITICAL_RISK_BLOCK'), FAILURE_KEYS.BLOCKED],
  ['manual review', new Error('This payment requires manual compliance review.'), FAILURE_KEYS.BLOCKED],
  ['blocked country', new Error('Country XX is on the static blocked list.'), FAILURE_KEYS.BLOCKED],
  ['screening outage', coded('SANCTIONS_UNAVAILABLE'), FAILURE_KEYS.UNAVAILABLE],
  ['invalid destination', new Error('Destination must be a valid Stellar address.'), FAILURE_KEYS.RECIPIENT],
  ['unfunded destination', new Error('Destination account does not exist or is not funded.'), FAILURE_KEYS.RECIPIENT],
  ['recipient has no trustline', horizon('tx_failed', ['op_no_trust']), FAILURE_KEYS.RECIPIENT],
  ['recipient reserve too low for a trustline', coded('insufficient_reserve', 'Insufficient XLM reserve for a USDC trustline. Keep at least 2 XLM.'), FAILURE_KEYS.RECIPIENT],
  ['insufficient balance', new Error('Insufficient spendable balance. You can send up to 1 XLM.'), FAILURE_KEYS.FUNDS],
  ['insufficient reserve', coded('insufficient_reserve', 'Insufficient XLM reserve. Keep at least 1 XLM.'), FAILURE_KEYS.FUNDS],
  ['underfunded on Horizon', horizon('tx_failed', ['op_underfunded']), FAILURE_KEYS.FUNDS],
  ['sender does not hold the asset', horizon('tx_failed', ['op_src_no_trust']), FAILURE_KEYS.FUNDS],
  ['Stellar rejection', horizon('tx_failed', ['op_malformed']), FAILURE_KEYS.REJECTED],
];

// None of these prove that no money moved.
const UNEXPECTED_FAILURES = [
  ['unknown submission status', new Error('Transaction submission status unknown after timeout; not resubmitting to avoid a duplicate.')],
  ['bad sequence', horizon('tx_bad_seq')],
  ['database error', coded('P1001', "Can't reach database server")],
  ['thrown undefined', undefined],
];

let user;
let replies;
let options;

beforeEach(async () => {
  logs.length = 0;
  captured.length = 0;
  payments.length = 0;
  replies = [];
  const now = Date.now();
  user = {
    id: 'user-1267',
    phoneNumber: PHONE,
    locale: 'en',
    pinHash: 'hash',
    messagingConsent: 'opted_in',
    supportUnrecognizedCount: 0,
    pendingSend: {
      step: 'AWAITING_PIN',
      destination: DESTINATION,
      amount: '5',
      asset: 'XLM',
      routeType: 'domestic',
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    },
  };
  const apply = (data) => {
    Object.assign(user, data);
    if (data.pendingSend === Prisma.DbNull) user.pendingSend = null;
  };
  options = {
    // The security notice sent for every PIN is not the reply under test.
    notify: async (_to, body) => { if (!isPinNotice(body)) replies.push(body); },
    prisma: {
      user: {
        findUnique: async () => ({ ...user }),
        update: async ({ data }) => { apply(data); return { ...user }; },
        updateMany: async ({ data }) => {
          if (!user.pendingSend) return { count: 0 };
          apply(data);
          return { count: 1 };
        },
      },
    },
  };
  // As requestConfirmation leaves it.
  await conversationFsm.saveSession(PHONE, {
    state: conversationFsm.STATES.AWAITING_PIN,
    context: user.pendingSend,
  });
});

const send = (text) => processMessage(PHONE, 'Ada', text, options);

describe('payment failure after the PIN (#1267)', () => {
  for (const [name, error, key] of EXPECTED_FAILURES) {
    test(`${name} replies once with ${key}`, async () => {
      executePayment = async () => { throw error; };
      await send('1234');

      assert.deepEqual(replies, [t(key, {}, 'en')]);
      assert.equal(payments.length, 1);
      const entry = logs.find((log) => log.event === 'whatsapp_payment_failed');
      assert.equal(entry.level, 'warn');
      assert.equal(entry.fields.transactionId, payments[0].transactionId);
      assert.equal(captured.length, 0);
    });
  }

  for (const [name, error] of UNEXPECTED_FAILURES) {
    test(`${name} replies once with a reference that is in the logs`, async () => {
      executePayment = async () => { throw error; };
      await send('1234');

      const entry = logs.find((log) => log.event === 'whatsapp_payment_failed_unexpected');
      assert.equal(entry.level, 'error');
      assert.equal(entry.fields.transactionId, payments[0].transactionId);
      assert.match(entry.fields.reference, /^[0-9A-F]{8}$/);
      assert.deepEqual(replies, [t(FAILURE_KEYS.GENERIC, { reference: entry.fields.reference }, 'en')]);
      assert.ok(replies[0].includes(entry.fields.reference));
      assert.equal(captured.length, 1);
    });
  }

  test('a retried job neither pays again nor replies with the generic menu', async () => {
    executePayment = async () => { throw EXPECTED_FAILURES[0][1]; };
    await send('1234');
    await send('1234');

    assert.equal(payments.length, 1);
    assert.equal(replies.length, 2);
    assert.equal(replies[1], t('already_processed', {}, 'en'));
    assert.equal(user.supportUnrecognizedCount, 0);
  });

  test('a job retried because the failure reply could not be sent does not pay again', async () => {
    executePayment = async () => { throw EXPECTED_FAILURES[0][1]; };
    const { notify } = options;
    options.notify = async (_to, body) => {
      if (!isPinNotice(body)) throw new Error('Meta is down');
    };
    await assert.rejects(send('1234'), /Meta is down/);
    options.notify = notify;
    await send('1234');

    assert.equal(payments.length, 1);
    assert.deepEqual(replies, [t('already_processed', {}, 'en')]);
  });

  test('the next message after a failure is not treated as a PIN', async () => {
    executePayment = async () => { throw EXPECTED_FAILURES[0][1]; };
    await send('1234');
    await send('hi');
    assert.equal(replies[1], t('welcome_help', {}, 'en'));
  });

  test('replies in the customer\'s language', async () => {
    executePayment = async () => { throw EXPECTED_FAILURES[0][1]; };
    user.locale = 'fr';
    await send('1234');
    assert.deepEqual(replies, [catalog.fr.payment_failed_quote]);
  });

  test('a successful payment still replies with the receipt', async () => {
    executePayment = async ({ transactionId }) => ({
      transaction: { id: transactionId, status: 'pending', amount: '5', asset: 'XLM', createdAt: new Date() },
      receipt: null,
    });
    await send('1234');
    assert.equal(replies.length, 1);
    assert.match(replies[0], /^Payment on its way\. Receipt: SDA-/);
  });
});

test('every failure key is translated, and only the generic one carries a reference', () => {
  for (const key of Object.values(FAILURE_KEYS)) {
    for (const locale of ['en', 'fr', 'es']) {
      assert.ok(catalog[locale][key], `${locale}.${key}`);
      assert.equal(catalog[locale][key].includes('{reference}'), key === FAILURE_KEYS.GENERIC);
    }
    assert.notEqual(catalog.fr[key], catalog.en[key]);
    assert.notEqual(catalog.es[key], catalog.en[key]);
  }
});

test('a message or code that only looks like a known one stays generic', () => {
  assert.equal(paymentFailureKey(coded('toString')), FAILURE_KEYS.GENERIC);
  assert.equal(paymentFailureKey(null), FAILURE_KEYS.GENERIC);
});
