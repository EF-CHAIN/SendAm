// #1269: chat replies come from the fr/es catalog instead of English literals.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';

const stub = (request, exports) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

// Voice dependencies are stubbed before voice.service.js loads. The WhatsApp
// flows below inject their own prisma and notify, so they never use these.
const voice = { user: null, profile: null, verification: null, transcribe: null, sent: [], records: [] };
stub('../src/common/prisma', {
  user: { findUnique: async () => voice.user, update: async () => voice.user },
  voiceCommand: {
    create: async () => ({ id: 'vc_1' }),
    update: async ({ data }) => { voice.records.push(data); },
  },
  voiceProfile: { findUnique: async () => voice.profile },
});
stub('../src/services/whatsapp.service', {
  sendTextMessage: async (_to, text) => { voice.sent.push(text); },
  sendInteractiveMessage: async () => ({ outcome: 'accepted' }),
});
const interactive = [];
stub('../src/services/whatsappMedia', {
  sendMetaMessage: async (_to, _type, payload) => { interactive.push(payload); },
});
stub('../src/voice/speakerVerification', {
  verifyVoiceCommand: async () => voice.verification,
  enrollVoiceProfile: async () => {},
});
stub('../src/voice/whisperFallback.service', {
  transcribeVoiceWithFallback: async () => voice.transcribe(),
  transcribeWithWhisper: async () => '',
});
const axios = require('axios');
axios.get = async (url) => ({
  data: url.startsWith('https://media.invalid') ? Buffer.from('audio') : { url: 'https://media.invalid/1' },
});

const config = require('../src/config/env');
config.whatsapp.token = config.whatsapp.token || 'test-token';

const { catalog, SUPPORTED_LOCALES, t } = require('../src/i18n/messages');
const { processMessage } = require('../src/whatsapp/assistant.service');
const fsm = require('../src/whatsapp/conversationFsm');
const { buildPinSecurityGuidance, processPinVerification } = require('../src/whatsapp/pinFlow');
const { processVoiceMessage } = require('../src/voice/voice.service');
const { LIMITS } = require('../src/whatsapp/interactivePayloads');

const PHONE = '+2348012345678';
const CONTACTS = [
  { alias: 'Amina', target: 'GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z' },
];

const createChat = (locale, { aliases = [], openCase = null } = {}) => {
  const replies = [];
  const user = { id: 'u_i18n', phoneNumber: PHONE, whatsappName: 'Ada', locale, pendingSend: null, supportUnrecognizedCount: 0 };
  const prisma = {
    user: {
      findUnique: async () => user,
      update: async ({ data }) => Object.assign(user, data),
    },
    alias: { findUnique: async () => null, findFirst: async () => null, findMany: async () => aliases },
    transaction: { findFirst: async () => null, findMany: async () => [] },
    supportCase: { findFirst: async () => openCase },
  };
  const notify = async (_to, text) => { replies.push(text); };
  return { user, replies, say: (text) => processMessage(PHONE, 'Ada', text, { prisma, notify }) };
};

beforeEach(() => {
  config.messageTransport = 'sim';
  interactive.length = 0;
  fsm._resetMemoryStores();
  Object.assign(voice, {
    user: { id: 'u_voice', phoneNumber: PHONE, locale: 'fr' },
    profile: null,
    verification: null,
    transcribe: async () => { throw new Error('unreadable'); },
    sent: [],
    records: [],
  });
});

test('every en key exists in fr and es with the same placeholders', () => {
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const locale of ['fr', 'es']) {
    for (const [key, en] of Object.entries(catalog.en)) {
      const text = catalog[locale][key];
      assert.ok(typeof text === 'string' && text.trim(), `${locale}.${key} is missing`);
      assert.deepEqual(placeholders(text), placeholders(en), `${locale}.${key} placeholders differ from en`);
    }
  }
});

test('no string literal is sent directly from the translated files', () => {
  const files = [
    'whatsapp/assistant.service.js', 'whatsapp/conversationFsm.js', 'whatsapp/disambiguation.js',
    'whatsapp/pinFlow.js', 'voice/voice.service.js',
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
    assert.doesNotMatch(source, /(?:notify|sendTextMessage)\(\s*\w+,\s*['"`]/, file);
  }
});

test('contact prompts are French, and the reply words they offer work', async () => {
  const chat = createChat('fr', { aliases: CONTACTS });
  await chat.say('send 10 USDC to Aminaa');
  assert.equal(chat.replies.at(-1), 'Vouliez-vous dire Amina ? Répondez "oui" pour choisir ce contact ou "no" pour annuler.');

  await chat.say('peut-être');
  assert.equal(chat.replies.at(-1), t('contact_pick_invalid', {}, 'fr'));

  await chat.say('no');
  assert.equal(chat.replies.at(-1), t('payment_cancelled', {}, 'fr'));
});

test('the numbered contact list is French', async () => {
  const chat = createChat('fr', {
    aliases: [...CONTACTS, { alias: 'Aminu', target: '+2348099998888' }],
  });
  await chat.say('send 10 USDC to Amin');
  const [prompt, ...choices] = chat.replies.at(-1).split('\n');
  assert.equal(prompt, t('contact_pick_prompt', {}, 'fr'));
  assert.equal(choices.length, 2);
  for (const choice of choices) assert.match(choice, /^\d\. Amin[au] \(se termine par .{4}\)$/);
});

test('the multi-step send flow stays in French from amount to cancellation', async () => {
  const replies = [];
  const options = { locale: 'fr', notify: async (_to, text) => { replies.push(text); } };
  const say = (text) => fsm.handleFsmMessage(PHONE, text, options);

  const chat = createChat('fr');
  await chat.say('send Kofi');
  assert.equal(chat.replies.at(-1), 'Combien souhaitez-vous envoyer à Kofi ? (ex. : 50 ou 50 XLM)');

  await say('beaucoup');
  assert.equal(replies.at(-1), 'Veuillez saisir un montant valide (ex. : 50 ou 50 XLM) ou répondre "annuler".');

  await fsm.handleFsmMessage(PHONE, '50', { ...options, onRequestQuote: async () => ({ fee: '0.1' }) });
  assert.equal(
    replies.at(-1),
    'Veuillez confirmer : envoi de 50 XLM à Kofi.\nFrais : 0.1 XLM\nRépondez OUI pour confirmer ou NO pour annuler.',
  );

  await say('hein');
  assert.equal(replies.at(-1), t('fsm_confirm_invalid', {}, 'fr'));
  await say('OUI');
  assert.equal(replies.at(-1), t('fsm_pin_prompt', {}, 'fr'));
  await say('abc');
  assert.equal(replies.at(-1), t('fsm_pin_invalid', {}, 'fr'));
  const result = await say('annuler');
  assert.equal(result.state, fsm.STATES.IDLE);
  assert.equal(replies.at(-1), t('fsm_cancelled', {}, 'fr'));
});

test('resumed sessions are translated, and the Spanish prompt offers an accepted word', async () => {
  const replies = [];
  const expire = (state, context) => fsm.clearSession(PHONE, { archiveExpired: true, expiredSession: { state, context } });
  const say = (text, locale) => fsm.handleFsmMessage(PHONE, text, {
    locale, notify: async (_to, reply) => { replies.push(reply); },
  });

  const context = { amount: '20', asset: 'USDC', recipient: 'Kofi' };
  const cases = [
    [fsm.STATES.AWAITING_AMOUNT, 'fsm_resumed_amount'],
    [fsm.STATES.AWAITING_CONFIRMATION, 'fsm_resumed_confirm'],
    [fsm.STATES.AWAITING_PIN, 'fsm_resumed_pin'],
  ];
  for (const [locale, yes] of [['fr', 'OUI'], ['es', 'SI']]) {
    for (const [state, key] of cases) {
      await fsm.clearSession(PHONE);
      await expire(state, context);
      await say('?', locale);
      assert.match(replies.at(-1), new RegExp(`(Répondez|Responda) ${yes} `));
      const result = await say(yes, locale);
      assert.equal(result.state, state);
      assert.equal(replies.at(-1), t(key, { amount: '20 USDC', recipient: 'Kofi' }, locale));
    }
  }

  await fsm.clearSession(PHONE);
  await expire(fsm.STATES.AWAITING_AMOUNT, {});
  await say('?', 'fr');
  assert.match(replies.at(-1), /envoyer de l'argent à votre destinataire/);
  await say('non', 'fr');
  assert.equal(replies.at(-1), t('fsm_resume_declined', {}, 'fr'));
});

test('the disambiguation dialog is French from prompt to recipient question', async () => {
  const chat = createChat('fr');
  await chat.say('Send 50');
  assert.match(chat.replies.at(-1), /^Dans quelle devise et par quel corridor souhaitez-vous envoyer 50 \?\n\n1\. \[50 USD/);
  assert.match(chat.replies.at(-1), /Répondez 1, 2 ou 3, ou "no" pour annuler\.$/);

  await chat.say('9');
  assert.equal(chat.replies.at(-1), t('disambiguation_invalid', {}, 'fr'));
  await chat.say('1');
  assert.equal(chat.replies.at(-1), t('disambiguation_recipient', { label: '50 USD ($)' }, 'fr'));
});

test('corridor replies are French, and the suggested command still parses', async () => {
  const chat = createChat('fr');
  await chat.say('corridors');
  assert.match(chat.replies.at(-1), /^Corridors disponibles :/);
  await chat.say('corridor:NGN:GHS');
  assert.match(chat.replies.at(-1), /^Corridor choisi : NGN:GHS\./);
  assert.ok(chat.replies.at(-1).includes('"Send 100 NGN to <destinataire>"'));
});

test('interactive Meta menus are French too', async () => {
  config.messageTransport = 'meta';
  const prismaFor = (chat) => ({
    user: { findUnique: async () => chat.user, update: async ({ data }) => Object.assign(chat.user, data) },
    alias: { findUnique: async () => null, findMany: async () => [...CONTACTS, { alias: 'Aminu', target: '+2348099998888' }] },
  });
  // No notify: the menus are only sent with the default WhatsApp sender.
  const say = (text) => processMessage(PHONE, 'Ada', text, { prisma: prismaFor(createChat('fr')) });

  await say('corridors');
  assert.equal(interactive[0].action.button, 'Choisir un corridor');
  assert.deepEqual(
    interactive[0].action.sections[0].rows.map((row) => row.id),
    ['corridor:NGN:GHS', 'corridor:NGN:KES', 'corridor:NGN:USDC', 'corridor:USD:NGN', 'corridor:GHS:NGN'],
  );
  assert.equal(interactive[0].action.sections[0].rows[3].title, 'États-Unis -> Nigeria');

  await say('send 10 USDC to Amin');
  assert.equal(interactive[1].body.text, t('contact_pick_question', {}, 'fr'));
  assert.equal(interactive[1].action.button, 'Choisir un contact');
  assert.match(interactive[1].action.sections[0].rows[0].description, /^Destination se terminant par /);

  await say('Send 50');
  assert.equal(interactive[2].body.text, t('disambiguation_question', { amount: '50' }, 'fr'));
  assert.deepEqual(voice.sent, []);
});

test('interactive corridor copy fits the Meta limits in every locale', () => {
  const limits = [
    [/^corridor_menu_button$|^contact_pick_button$/, LIMITS.LIST_BUTTON_TITLE_MAX_LENGTH],
    [/^corridor_menu_section$/, LIMITS.SECTION_TITLE_MAX_LENGTH],
    [/^corridor_menu_footer$/, LIMITS.FOOTER_TEXT_MAX_LENGTH],
    [/^corridor_\w+_title$/, LIMITS.ROW_TITLE_MAX_LENGTH],
    [/^corridor_\w+_description$/, LIMITS.ROW_DESCRIPTION_MAX_LENGTH],
  ];
  for (const locale of SUPPORTED_LOCALES) {
    for (const [pattern, max] of limits) {
      const keys = Object.keys(catalog[locale]).filter((key) => pattern.test(key));
      assert.ok(keys.length > 0);
      for (const key of keys) assert.ok(catalog[locale][key].length <= max, `${locale}.${key} is over ${max}`);
    }
  }
});

test('an open support case is announced in French', async () => {
  const chat = createChat('fr', { openCase: { caseNumber: 'CASE-7' } });
  await chat.say('bonjour');
  assert.equal(chat.replies.at(-1), t('handoff_active', { caseNumber: 'CASE-7' }, 'fr'));
});

test('the PIN notice follows the user locale and never shows the PIN', async () => {
  assert.match(buildPinSecurityGuidance('4321'), /^🔒 PIN entered: \*{4}\n/);

  const sent = [];
  const user = { id: 'u_pin', locale: 'fr', pinHash: null };
  await processPinVerification({
    prisma: { user: { findUnique: async () => user } },
    user,
    rawPin: '4321',
    notify: async (_to, text) => { sent.push(text); },
    phoneNumber: PHONE,
  });
  assert.equal(sent[0], t('pin_security_notice', { masked: '****' }, 'fr'));
  assert.ok(!sent[0].includes('4321'));
});

test('the PIN lockout message follows the user locale', async () => {
  const user = { id: 'u_lock', locale: 'fr', pinHash: 'x', pinFailedAttempts: 5, pinLockedUntil: new Date(Date.now() + 60000) };
  const result = await processPinVerification({
    prisma: { user: { findUnique: async () => user, update: async () => user, updateMany: async () => ({ count: 0 }) } },
    user,
    rawPin: '4321',
    notify: async () => {},
    phoneNumber: PHONE,
  });
  assert.equal(result.locked, true);
  assert.match(result.message, /^Échec de vérification du code PIN\. .*Réessayez dans \d+ secondes/);
});

test('voice enrolment replies use the saved locale', async () => {
  await processVoiceMessage({ phoneNumber: PHONE, mediaId: 'm1' });
  assert.deepEqual(voice.sent, [t('voice_received', {}, 'fr'), t('voice_enrolled', {}, 'fr')]);
  assert.match(voice.sent[0], /^Message vocal bien reçu/);
});

test('each voice verification failure has its own translated reply', async () => {
  voice.profile = { id: 'vp_1' };
  const keys = {
    anti_spoofing_failed: 'voice_failed_spoofing',
    below_threshold: 'voice_failed_mismatch',
    embedding_mismatch: 'voice_failed_profile',
    something_else: 'voice_failed_other',
  };
  for (const [reason, key] of Object.entries(keys)) {
    voice.verification = { verified: false, reason };
    await processVoiceMessage({ phoneNumber: PHONE, mediaId: 'm1' });
    assert.equal(voice.sent.at(-1), t(key, {}, 'fr'));
    assert.equal(voice.records.at(-1).status, 'verification_failed');
  }
});

test('verified and unreadable voice notes are translated, with English as the default', async () => {
  voice.profile = { id: 'vp_1' };
  voice.verification = { verified: true };
  await processVoiceMessage({ phoneNumber: PHONE, mediaId: 'm1' });
  assert.deepEqual(voice.sent.slice(1), [t('voice_verified', {}, 'fr'), t('voice_unreadable', {}, 'fr')]);

  voice.sent = [];
  voice.user = { ...voice.user, locale: null };
  await processVoiceMessage({ phoneNumber: PHONE, mediaId: 'm1' });
  assert.equal(voice.sent[0], 'Got your voice note. Verifying your voice...');
});
