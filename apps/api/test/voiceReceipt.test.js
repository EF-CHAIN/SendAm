// #1124: opt-in spoken receipts.
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';
process.env.DEEPGRAM_TTS_API_KEY = 'tts-secret-key';

const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const stub = (request, exports) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const logs = [];
const log = (event, fields) => logs.push({ event, fields });
stub('../src/utils/logger', { info: log, debug: log, warn: log, error: log, sanitize: (value) => value });

const texts = [];
stub('../src/services/whatsapp.service', {
  sendTextMessage: async (_to, text) => { texts.push(text); },
  sendInteractiveMessage: async () => ({ outcome: 'accepted' }),
});

let media;
stub('../src/services/whatsappMedia', {
  postMeta: async (...args) => media.upload(...args),
  sendMetaMessage: async (...args) => media.send(...args),
});

const payments = [];
let transaction;
stub('../src/payment/payment.orchestrator', {
  executePayment: async (args) => {
    payments.push(args);
    return { transaction, receipt: null };
  },
});
stub('../src/compliance/pin.service', { verifyPin: (pin) => pin === '1234' });

const config = require('../src/config/env');
const { t } = require('../src/i18n/messages');
const conversationFsm = require('../src/whatsapp/conversationFsm');
const { processMessage } = require('../src/whatsapp/assistant.service');
const { buildVoiceReceiptSummary, parseVoiceReceiptCommand, sendVoiceReceipt } = require('../src/voice/voiceReceipt');

const PHONE = '+2348012345678';
const DESTINATION = 'GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z';
const ISSUER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const TX_HASH = 'ab12'.repeat(16);

const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; });

let requests;
let audio;
let speak;
let user;
let prisma;

beforeEach(() => {
  config.messageTransport = 'meta';
  conversationFsm._resetMemoryStores();
  logs.length = 0;
  texts.length = 0;
  payments.length = 0;
  requests = [];
  audio = [];
  speak = async () => new Response('OggS');
  globalThis.fetch = async (url, init) => {
    requests.push({ url, text: JSON.parse(init.body).text });
    return speak();
  };
  media = {
    upload: async () => ({ id: 'media-id' }),
    send: async (to, type, content) => { audio.push({ to, type, content }); },
  };
  transaction = {
    id: 'tx-1124',
    status: 'success',
    type: 'send',
    amount: '1250.5',
    asset: 'USDC',
    destination: DESTINATION,
    txHash: TX_HASH,
    memo: 'rent for Musa',
    metadata: {},
    createdAt: new Date(),
  };
  user = {
    id: 'user-1124',
    phoneNumber: PHONE,
    whatsappName: 'Ada',
    locale: 'en',
    pinHash: 'hash',
    messagingConsent: 'opted_in',
    supportUnrecognizedCount: 0,
    voiceReceiptsEnabled: false,
    pendingSend: null,
  };
  const apply = (data) => {
    const changes = { ...data };
    if ('pendingSend' in changes && !changes.pendingSend?.step) changes.pendingSend = null;
    Object.assign(user, changes);
    return { ...user };
  };
  prisma = {
    user: {
      findUnique: async () => ({ ...user }),
      update: async ({ data }) => apply(data),
      updateMany: async ({ data }) => {
        if (!user.pendingSend) return { count: 0 };
        apply(data);
        return { count: 1 };
      },
    },
    supportCase: { findFirst: async () => null },
  };
});

const say = (text) => processMessage(PHONE, 'Ada', text, { prisma });
const pay = async () => {
  user.pendingSend = {
    step: 'AWAITING_PIN',
    destination: DESTINATION,
    alias: 'Musa',
    amount: '1250.5',
    asset: 'USDC',
    routeType: 'domestic',
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await say('1234');
};
const sentTextReceipt = () => texts.some((text) => text.startsWith('Payment success. Receipt:'));

describe('spoken summary', () => {
  test('is short and phrased in the customer\'s language', () => {
    assert.equal(
      buildVoiceReceiptSummary(transaction, 'en'),
      'Your SendAm payment of 1,250.5 USDC was successful. Your written receipt is in this chat.'
    );
    assert.equal(
      buildVoiceReceiptSummary(transaction, 'fr'),
      'Votre paiement SendAm de 1 250,5 USDC a réussi. Votre reçu écrit se trouve dans cette discussion.'
    );
    assert.equal(
      buildVoiceReceiptSummary({ ...transaction, amount: '10' }, 'es'),
      'Su pago de SendAm de 10 USDC se ha realizado correctamente. Su recibo escrito está en este chat.'
    );
    assert.equal(buildVoiceReceiptSummary(transaction, 'xx'), buildVoiceReceiptSummary(transaction, 'en'));
  });

  test('contains no personal data, keys, or transaction identifiers', () => {
    const sensitive = {
      ...transaction,
      asset: `USDC:${ISSUER}`,
      recipientPhoneNumber: PHONE,
      label: 'Musa',
      senderPublicKey: ISSUER,
      secret: `S${ISSUER.slice(1)}`,
    };
    for (const locale of ['en', 'fr', 'es']) {
      const summary = buildVoiceReceiptSummary(sensitive, locale);
      assert.equal(summary, buildVoiceReceiptSummary(transaction, locale));
      assert.doesNotMatch(summary, /[GSM][A-Z2-7]{55}|[0-9a-f]{64}|\+?\d{7,}|Musa|rent|tx-1124/);
    }
  });

  test('refuses an amount or asset it cannot say safely', () => {
    for (const bad of [{ asset: ISSUER }, { asset: '' }, { asset: PHONE }, { amount: 'abc' }, { amount: null }, { amount: '0' }]) {
      assert.throws(() => buildVoiceReceiptSummary({ ...transaction, ...bad }), /cannot be summarized/);
    }
  });
});

describe('voiceReceiptsEnabled preference', () => {
  test('typed and spoken commands are recognized', () => {
    for (const text of ['voice receipts on', 'Voice receipt ON', 'Turn on voice receipts.', 'switch on voice receipts']) {
      assert.equal(parseVoiceReceiptCommand(text), true, text);
    }
    for (const text of ['voice receipts off', 'Turn off voice receipts.']) {
      assert.equal(parseVoiceReceiptCommand(text), false, text);
    }
    for (const text of ['voice receipts', 'receipts on', 'send 5 xlm to voice receipts on', '', null]) {
      assert.equal(parseVoiceReceiptCommand(text), null, String(text));
    }
  });

  test('a chat message turns it on and off, answered in the customer\'s language', async () => {
    user.locale = 'fr';
    await say('voice receipts on');
    assert.equal(user.voiceReceiptsEnabled, true);
    assert.equal(texts.at(-1), t('voice_receipts_on', {}, 'fr'));
    await say('voice receipts off');
    assert.equal(user.voiceReceiptsEnabled, false);
    assert.equal(texts.at(-1), t('voice_receipts_off', {}, 'fr'));
  });

  test('without opting in, a payment gets the text receipt only', async () => {
    await pay();
    assert.equal(payments.length, 1);
    assert.ok(sentTextReceipt());
    assert.deepEqual(requests, []);
    assert.deepEqual(audio, []);
  });

  test('a missing preference counts as off', async () => {
    assert.equal(await sendVoiceReceipt({ phoneNumber: PHONE, transaction }), false);
    assert.deepEqual(requests, []);
  });

  test('after opting in, a payment gets text and a voice note in the chosen language', async () => {
    user.voiceReceiptsEnabled = true;
    await pay();
    assert.ok(sentTextReceipt());
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /model=aura-2-thalia-en&/);
    assert.equal(requests[0].text, buildVoiceReceiptSummary(transaction, 'en'));
    assert.deepEqual(audio, [{ to: PHONE, type: 'audio', content: { id: 'media-id', voice: true } }]);

    user.locale = 'fr';
    await pay();
    assert.match(requests[1].url, /model=aura-2-agathe-fr&/);
    assert.equal(requests[1].text, buildVoiceReceiptSummary(transaction, 'fr'));
  });
});

describe('fallback to text only', () => {
  const failures = {
    'speech provider is unreachable': () => { speak = async () => { throw new TypeError('fetch failed: tts-secret-key'); }; },
    'speech provider returns an error': () => { speak = async () => new Response('no', { status: 503 }); },
    'speech provider times out': () => { speak = async () => { throw new DOMException('timed out', 'TimeoutError'); }; },
    'media upload fails': () => { media.upload = async () => { throw new Error('WhatsApp media returned 500'); }; },
    'media upload returns no id': () => { media.upload = async () => ({}); },
    'voice note cannot be sent': () => { media.send = async () => { throw new Error('WhatsApp messages returned 400'); }; },
    'amount cannot be summarized': () => { transaction.asset = PHONE; },
  };

  for (const [name, arrange] of Object.entries(failures)) {
    test(`the payment and text receipt survive when the ${name}`, async () => {
      user.voiceReceiptsEnabled = true;
      arrange();
      await pay();
      assert.equal(payments.length, 1);
      assert.ok(sentTextReceipt());
      assert.deepEqual(audio, []);
      const failed = logs.filter(({ event }) => event === 'whatsapp_voice_receipt_failed');
      assert.equal(failed.length, 1);
      assert.equal(failed[0].fields.transactionId, 'tx-1124');
      const logged = JSON.stringify(failed);
      for (const secret of ['tts-secret-key', PHONE, DESTINATION, 'Musa']) assert.ok(!logged.includes(secret), secret);
    });
  }
});
