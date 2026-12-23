// #1268: localized cancel/confirm words in the payment steps, non-PIN replies at
// the PIN step, and voice notes that sound like a PIN.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';

const stub = (request, exports) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

// Count PIN attempts: pinFlow destructures verifyPinAttempt when it loads, so the
// spy goes in before anything requires it.
const pinCalls = [];
const realPinService = require('../src/compliance/pin.service');
stub('../src/compliance/pin.service', {
  ...realPinService,
  verifyPinAttempt: async (args) => {
    pinCalls.push(args.pin);
    return { ok: false, locked: false, attempts: pinCalls.length };
  },
});

// Voice dependencies, as in i18n.chatReplies.test.js.
const voice = { user: null, transcript: '', sent: [], records: [], processed: [] };
stub('../src/common/prisma', {
  user: { findUnique: async () => voice.user, update: async () => voice.user },
  voiceCommand: {
    create: async () => ({ id: 'vc_1' }),
    update: async ({ data }) => { voice.records.push(data); },
  },
  voiceProfile: { findUnique: async () => ({ id: 'vp_1' }) },
});
stub('../src/services/whatsapp.service', {
  sendTextMessage: async (_to, text) => { voice.sent.push(text); },
  sendInteractiveMessage: async () => ({ outcome: 'accepted' }),
});
stub('../src/services/whatsappMedia', { sendMetaMessage: async () => {} });
stub('../src/voice/speakerVerification', {
  verifyVoiceCommand: async () => ({ verified: true }),
  enrollVoiceProfile: async () => {},
});
stub('../src/voice/whisperFallback.service', {
  transcribeVoiceWithFallback: async () => ({ transcript: voice.transcript, confidence: 0.99 }),
  transcribeWithWhisper: async () => '',
});
const axios = require('axios');
axios.get = async (url) => ({
  data: url.startsWith('https://media.invalid') ? Buffer.from('audio') : { url: 'https://media.invalid/1' },
});

const config = require('../src/config/env');
config.whatsapp.token = config.whatsapp.token || 'test-token';

const { t } = require('../src/i18n/messages');
const replyWords = require('../src/whatsapp/replyWords');
const assistant = require('../src/whatsapp/assistant.service');
const fsm = require('../src/whatsapp/conversationFsm');

const PHONE = '+2348012345678';
const DEST = 'GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z';

const pendingSend = (step, extra = {}) => {
  const now = Date.now();
  return {
    version: 1,
    stateId: 'ps_test',
    step,
    amount: '10',
    asset: 'USDC',
    destination: DEST,
    alias: 'Amina',
    requestedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 5 * 60_000).toISOString(),
    isHighRisk: step === 'AWAITING_HIGH_RISK_CONFIRMATION',
    highRiskConfirmed: false,
    fingerprint: 'SDA-FP-TEST',
    ...extra,
  };
};

const createChat = (locale, step) => {
  const replies = [];
  const user = {
    id: 'u_pin_words', phoneNumber: PHONE, whatsappName: 'Ada', locale,
    pendingSend: pendingSend(step), supportUnrecognizedCount: 0, pinFailedAttempts: 0,
  };
  const prisma = {
    user: {
      findUnique: async () => user,
      update: async ({ data }) => {
        // Prisma.DbNull clears the pending send.
        if ('pendingSend' in data && (data.pendingSend === null || typeof data.pendingSend !== 'object' || !data.pendingSend.step)) {
          return Object.assign(user, { ...data, pendingSend: null });
        }
        return Object.assign(user, data);
      },
    },
    alias: { findUnique: async () => null, findFirst: async () => null, findMany: async () => [] },
    transaction: { findFirst: async () => null, findMany: async () => [] },
    supportCase: { findFirst: async () => null },
  };
  const notify = async (_to, text) => { replies.push(text); };
  return {
    user,
    replies,
    say: (text, options = {}) => assistant.processMessage(PHONE, 'Ada', text, { prisma, notify, ...options }),
  };
};

beforeEach(() => {
  pinCalls.length = 0;
  fsm._resetMemoryStores();
  config.messageTransport = 'sim';
});

test('the helper accepts localized cancel and confirm words, ignoring case, spaces and accents', () => {
  for (const word of ['no', 'non', 'annuler', 'cancelar', 'cancel', 'cancel_payment', ' NON ', 'Annuler']) {
    assert.equal(replyWords.isCancelReply(word), true, word);
  }
  for (const word of ['yes', 'oui', 'si', 'sí', 'SÍ', 'Sí', 'confirm_payment']) {
    assert.equal(replyWords.isConfirmReply(word), true, word);
  }
  assert.equal(replyWords.isConfirmReply('confirm'), false);
  assert.equal(replyWords.isConfirmReply('confirm', ['confirm']), true);
  assert.equal(replyWords.isCancelReply('stop', ['stop']), true);
  assert.equal(replyWords.isCancelReply('nonsense'), false);
  assert.equal(replyWords.isConfirmReply('yesterday'), false);
});

test('looksLikePin accepts only 4-6 digits after trimming', () => {
  for (const pin of ['1234', '123456', ' 4321 ']) assert.equal(replyWords.looksLikePin(pin), true, pin);
  for (const reply of ['123', '1234567', '12a4', 'balance', '', '12 34', 'confirm_payment']) {
    assert.equal(replyWords.looksLikePin(reply), false, reply);
  }
});

for (const [locale, word] of [['fr', 'non'], ['fr', 'annuler'], ['es', 'cancelar'], ['fr', 'NON']]) {
  test(`"${word}" cancels at the PIN step without a PIN attempt (${locale})`, async () => {
    const chat = createChat(locale, 'AWAITING_PIN');
    await chat.say(word);
    assert.equal(chat.replies.at(-1), t('payment_cancelled', {}, locale));
    assert.equal(chat.user.pendingSend, null);
    assert.deepEqual(pinCalls, []);
  });
}

for (const reply of ['balance', 'what is my fee?', 'confirm_payment', '12ab']) {
  test(`"${reply}" at the PIN step gets a hint and records no attempt`, async () => {
    const chat = createChat('en', 'AWAITING_PIN');
    await chat.say(reply);
    // A second tap on the Confirm button has its own, more specific hint (#1260).
    const hint = reply === 'confirm_payment' ? 'payment_pin_needed' : 'pin_reply_hint';
    assert.equal(chat.replies.at(-1), t(hint, {}, 'en'));
    assert.deepEqual(pinCalls, []);
    assert.equal(chat.user.pendingSend.step, 'AWAITING_PIN');
  });
}

test('a 4-6 digit reply is still checked as a PIN', async () => {
  const chat = createChat('en', 'AWAITING_PIN');
  await chat.say(' 1234 ');
  assert.deepEqual(pinCalls, ['1234']);
  assert.equal(chat.replies.at(-1), t('pin_failed', {}, 'en'));
});

for (const [locale, word] of [['es', 'sí'], ['es', 'Sí'], ['es', 'si'], ['fr', 'oui']]) {
  test(`"${word}" confirms the high-risk step (${locale})`, async () => {
    const chat = createChat(locale, 'AWAITING_HIGH_RISK_CONFIRMATION');
    await chat.say(word);
    assert.equal(chat.user.pendingSend.step, 'AWAITING_PIN');
    assert.equal(chat.user.pendingSend.highRiskConfirmed, true);
    assert.notEqual(chat.replies.at(-1), t('invalid_high_risk_reply', {}, locale));
  });
}

test('"non" cancels the high-risk step', async () => {
  const chat = createChat('fr', 'AWAITING_HIGH_RISK_CONFIRMATION');
  await chat.say('non');
  assert.equal(chat.replies.at(-1), t('payment_cancelled', {}, 'fr'));
  assert.equal(chat.user.pendingSend, null);
});

test('a voice transcript "1234" at the PIN step never reaches verifyPinAttempt', async () => {
  const chat = createChat('en', 'AWAITING_PIN');
  await chat.say('1234', { source: 'voice' });
  assert.deepEqual(pinCalls, []);
  assert.equal(chat.replies.at(-1), t('pin_voice_not_accepted', {}, 'en'));
  assert.equal(chat.user.pendingSend.step, 'AWAITING_PIN');
});

test('the voice pipeline redacts a PIN-like transcript, skips the readback and tags the message as voice', async () => {
  // voice.service is loaded here, with processMessage swapped for a recorder,
  // so this checks exactly what it stores, sends and forwards.
  const assistantId = require.resolve('../src/whatsapp/assistant.service');
  const voiceId = require.resolve('../src/voice/voice.service');
  const realAssistant = require.cache[assistantId];
  require.cache[assistantId] = {
    id: assistantId, filename: assistantId, loaded: true,
    exports: { ...assistant, processMessage: async (...args) => { voice.processed.push(args); } },
  };
  delete require.cache[voiceId];
  try {
    const { processVoiceMessage, REDACTED_PIN_TRANSCRIPT } = require('../src/voice/voice.service');
    Object.assign(voice, { user: { id: 'u_voice', phoneNumber: PHONE, locale: 'en' }, transcript: '1234', sent: [], records: [], processed: [] });
    await processVoiceMessage({ phoneNumber: PHONE, mediaId: 'm1' });

    const stored = voice.records.find((r) => r.status === 'transcribed');
    assert.equal(stored.transcript, REDACTED_PIN_TRANSCRIPT);
    assert.ok(voice.records.every((r) => !String(r.transcript ?? '').includes('1234')));
    assert.ok(voice.sent.every((text) => !text.includes('1234')), 'the PIN is not echoed back');
    assert.equal(voice.processed.length, 1);
    assert.equal(voice.processed[0][3].source, 'voice');

    // An ordinary command is stored and read back as before.
    Object.assign(voice, { transcript: 'send 10 USDC to Amina', sent: [], records: [], processed: [] });
    await processVoiceMessage({ phoneNumber: PHONE, mediaId: 'm2' });
    assert.equal(voice.records.find((r) => r.status === 'transcribed').transcript, 'send 10 USDC to Amina');
    assert.ok(voice.sent.some((text) => text.includes('send 10 USDC to Amina')));
  } finally {
    require.cache[assistantId] = realAssistant;
    delete require.cache[voiceId];
  }
});
