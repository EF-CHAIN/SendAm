process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ADDRESS = 'GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z';
const PHONE = '+2348000000001';

const inject = (relative, overrides) => {
  const filename = path.resolve(__dirname, '../src', `${relative}.js`);
  const exports = { ...require(filename), ...overrides };
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const config = require('../src/config/env');
const { sendInteractiveMessage: realSendInteractive } = require('../src/services/whatsapp.service');

let interactive;
let texts;
let pinAttempts;
let interactiveResult;
inject('services/whatsapp.service', {
  sendTextMessage: async (to, body) => { texts.push(body); return { outcome: 'accepted' }; },
  sendInteractiveMessage: async (to, payload, options) => {
    interactive.push({ to, payload, options });
    return interactiveResult();
  },
});
inject('compliance/pin.service', {
  verifyPinAttempt: async ({ pin }) => {
    pinAttempts.push(pin);
    return { ok: false, locked: false, attempts: pinAttempts.length, retryAfterMs: 0 };
  },
});

const { processMessage } = require('../src/whatsapp/assistant.service');
const { LIMITS } = require('../src/whatsapp/interactivePayloads');
const { t, SUPPORTED_LOCALES } = require('../src/i18n/messages');
const conversationFsm = require('../src/whatsapp/conversationFsm');

const originalTransport = config.messageTransport;
let user;
let knownRecipient;
const db = {
  user: {
    findUnique: async () => user,
    update: async ({ data }) => {
      Object.assign(user, data);
      if (data.pendingSend && !data.pendingSend.step) user.pendingSend = null; // Prisma.DbNull
      return user;
    },
  },
  transaction: {
    findFirst: async () => (knownRecipient ? { id: 'tx_1' } : null),
    findMany: async () => [],
  },
  alias: { findFirst: async () => null, findUnique: async () => null },
};

const say = (text, options = {}) => processMessage(PHONE, 'Ada', text, { prisma: db, ...options });
const buttons = ({ payload }) => payload.action.buttons.map(({ reply }) => [reply.id, reply.title]);

beforeEach(async () => {
  interactive = [];
  texts = [];
  pinAttempts = [];
  interactiveResult = () => ({ outcome: 'accepted', providerMessageId: 'wamid.1' });
  knownRecipient = false;
  config.messageTransport = 'meta';
  user = { id: 'u1', phoneNumber: PHONE, whatsappName: 'Ada', locale: 'en', pendingSend: null, pinFailedAttempts: 0 };
  await conversationFsm.clearSession(PHONE).catch(() => null);
});
afterEach(() => { config.messageTransport = originalTransport; });

test('high-risk step sends the warning with confirm and cancel buttons, recorded as a notification', async () => {
  await say(`send 25 USDC to ${ADDRESS}`);

  assert.equal(user.pendingSend.step, 'AWAITING_HIGH_RISK_CONFIRMATION');
  assert.equal(interactive.length, 1);
  const [sent] = interactive;
  assert.equal(sent.to, PHONE);
  assert.equal(sent.payload.type, 'button');
  assert.equal(
    sent.payload.body.text,
    t('high_risk_warning', { fingerprint: user.pendingSend.fingerprint }, 'en'),
  );
  assert.deepEqual(buttons(sent), [['confirm_payment', 'Confirm'], ['cancel_payment', 'Cancel']]);
  assert.equal(sent.payload.footer, undefined);
  assert.equal(sent.options.prisma, db);
  assert.deepEqual(sent.options.notification, { userId: 'u1', type: 'payment_confirmation' });
  assert.deepEqual(texts, []);
});

test('PIN step sends the payment details with only a cancel button', async () => {
  knownRecipient = true;
  await say(`send 25 USDC to ${ADDRESS}`);

  assert.equal(user.pendingSend.step, 'AWAITING_PIN');
  assert.equal(interactive.length, 1);
  assert.match(interactive[0].payload.body.text, /^Please confirm this payment:[\s\S]*Reply with your PIN/);
  assert.deepEqual(buttons(interactive[0]), [['cancel_payment', 'Cancel']]);
  assert.deepEqual(texts, []);
});

test('tapping Confirm moves to the PIN step, which also has only a cancel button', async () => {
  await say(`send 25 USDC to ${ADDRESS}`);
  await say('confirm_payment');

  assert.equal(user.pendingSend.step, 'AWAITING_PIN');
  assert.equal(interactive.length, 2);
  assert.match(interactive[1].payload.body.text, /^Recipient confirmed\./);
  assert.deepEqual(buttons(interactive[1]), [['cancel_payment', 'Cancel']]);
});

for (const [name, result] of [
  ['reports a failure', () => ({ outcome: 'permanent_failure', error: new Error('rejected') })],
  ['throws', () => { throw new Error('boom'); }],
]) {
  test(`both steps fall back to the plain text when the interactive send ${name}`, async () => {
    interactiveResult = result;
    await say(`send 25 USDC to ${ADDRESS}`);
    await say('YES');

    assert.equal(interactive.length, 2);
    assert.deepEqual(texts, interactive.map(({ payload }) => payload.body.text));
    assert.equal(user.pendingSend.step, 'AWAITING_PIN');
  });
}

test('sim mode and custom notify channels get plain text only', async () => {
  config.messageTransport = 'sim';
  await say(`send 25 USDC to ${ADDRESS}`);
  assert.equal(texts.length, 1);

  config.messageTransport = 'meta';
  const replies = [];
  await say('YES', { notify: async (_to, body) => { replies.push(body); } });
  assert.equal(replies.length, 1);
  assert.equal(interactive.length, 0);
});

test('a prompt too long for an interactive body is sent whole as text', async () => {
  knownRecipient = true;
  const memo = 'm'.repeat(LIMITS.BODY_TEXT_MAX_LENGTH);
  await say(`send 25 USDC to ${ADDRESS} memo ${memo}`);
  assert.equal(interactive.length, 0);
  assert.equal(texts.length, 1);
  assert.ok(texts[0].includes(memo));
  assert.match(texts[0], /Reply with your PIN/);
});

test('cancel_payment in the PIN step cancels without a PIN attempt', async () => {
  knownRecipient = true;
  await say(`send 25 USDC to ${ADDRESS}`);
  await say('cancel_payment');

  assert.equal(user.pendingSend, null);
  assert.deepEqual(pinAttempts, []);
  assert.deepEqual(texts, ['Payment cancelled.']);
});

test('a repeated Confirm tap in the PIN step asks for the PIN without counting an attempt', async () => {
  await say(`send 25 USDC to ${ADDRESS}`);
  await say('confirm_payment');
  await say('confirm_payment');

  assert.equal(user.pendingSend.step, 'AWAITING_PIN');
  assert.deepEqual(pinAttempts, []);
  assert.deepEqual(texts, [t('payment_pin_needed', {}, 'en')]);

  // A wrong PIN is still counted.
  await say('0000');
  assert.deepEqual(pinAttempts, ['0000']);
});

test('button titles are localized and fit the WhatsApp limit', async () => {
  for (const locale of SUPPORTED_LOCALES) {
    for (const key of ['button_confirm', 'button_cancel']) {
      assert.ok(t(key, {}, locale).length <= LIMITS.BUTTON_TITLE_MAX_LENGTH, `${locale}.${key}`);
    }
  }
  user.locale = 'fr';
  await say(`send 25 USDC to ${ADDRESS}`);
  assert.deepEqual(buttons(interactive[0]), [['confirm_payment', 'Confirmer'], ['cancel_payment', 'Annuler']]);
});

test('sendInteractiveMessage times out instead of holding up the text fallback', async () => {
  let request;
  await realSendInteractive(PHONE, { type: 'button' }, {
    messageTransport: 'meta',
    axiosImpl: { post: async (_url, _body, options) => { request = options; return { data: {} }; } },
  });
  assert.equal(request.timeout, config.whatsapp.responseTimeoutMs);
});
