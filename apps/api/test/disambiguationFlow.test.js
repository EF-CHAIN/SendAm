const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';

const {
  detectAmbiguousIntent,
  buildDisambiguationOptions,
  formatDisambiguationPrompt,
  maskPhoneNumber,
  resolveContactDisambiguation,
} = require('../src/whatsapp/disambiguation');
const { rankContactCandidates } = require('../src/services/contactMatcher');
const { processMessage } = require('../src/whatsapp/assistant.service');

describe('Conversational Disambiguation Flow (#980)', () => {
  test('detectAmbiguousIntent detects ambiguous inputs without explicit currency', () => {
    // Ambiguous
    const amb1 = detectAmbiguousIntent('Send 50');
    assert.ok(amb1);
    assert.equal(amb1.amount, '50');
    assert.equal(amb1.recipient, null);

    const amb2 = detectAmbiguousIntent('Send 50 to Kofi');
    assert.ok(amb2);
    assert.equal(amb2.amount, '50');
    assert.equal(amb2.recipient, 'Kofi');

    const amb3 = detectAmbiguousIntent('pay 100 to Mama');
    assert.ok(amb3);
    assert.equal(amb3.amount, '100');
    assert.equal(amb3.recipient, 'Mama');

    // Unambiguous (has explicit currency)
    assert.equal(detectAmbiguousIntent('Send 50 USD to Kofi'), null);
    assert.equal(detectAmbiguousIntent('Send 50000 NGN to Kofi'), null);
    assert.equal(detectAmbiguousIntent('Transfer 50 cedis to Kofi'), null);
    assert.equal(detectAmbiguousIntent('Send 100 XLM to Bob'), null);
    assert.equal(detectAmbiguousIntent('pay 25 USDC to Alice'), null);
  });

  test('buildDisambiguationOptions includes USD, NGN, and GHS quick choices', () => {
    const options = buildDisambiguationOptions('50');
    assert.equal(options.length, 3);

    const usdOpt = options.find((o) => o.currency === 'USD');
    const ngnOpt = options.find((o) => o.currency === 'NGN');
    const ghsOpt = options.find((o) => o.currency === 'GHS');

    assert.ok(usdOpt);
    assert.equal(usdOpt.label, '50 USD ($)');
    assert.equal(usdOpt.amount, '50');

    assert.ok(ngnOpt);
    assert.equal(ngnOpt.label, '50,000 NGN (₦)');
    assert.equal(ngnOpt.amount, '50000');

    assert.ok(ghsOpt);
    assert.equal(ghsOpt.label, '50 GHS (₵)');
    assert.equal(ghsOpt.amount, '50');
  });

  test('formatDisambiguationPrompt formats choices properly', () => {
    const options = buildDisambiguationOptions('50');
    const prompt = formatDisambiguationPrompt('50', options);

    assert.ok(prompt.includes('50 USD ($)'));
    assert.ok(prompt.includes('50,000 NGN (₦)'));
    assert.ok(prompt.includes('50 GHS (₵)'));
    assert.ok(prompt.includes('Reply with 1, 2, or 3'));
  });

  test('ambiguous input "Send 50" triggers clarification dialog before creating payment quotes', async () => {
    const phone = '+2348001112233';
    let userState = {
      id: 'u_disambig_1',
      phoneNumber: phone,
      whatsappName: 'Kofi',
      pendingSend: null,
      locale: 'en',
    };

    let quoteCreated = false;

    const fakeDb = {
      user: {
        findUnique: async () => userState,
        create: async ({ data }) => {
          userState = { id: 'u_disambig_1', ...data };
          return userState;
        },
        update: async ({ data }) => {
          Object.assign(userState, data);
          return userState;
        },
      },
      quote: {
        create: async () => {
          quoteCreated = true;
          return { id: 'q_1' };
        },
      },
      transaction: { findFirst: async () => null, findMany: async () => [] },
      alias: { findFirst: async () => null, findUnique: async () => null },
    };

    const replies = [];
    const notify = async (to, text) => replies.push(text);

    // 1. User types "Send 50"
    await processMessage(phone, 'Kofi', 'Send 50', {
      notify,
      prisma: fakeDb,
    });

    // Clarification dialog triggered
    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('Which currency and corridor did you mean for 50?'));
    assert.ok(replies[0].includes('50 USD ($)'));
    assert.ok(replies[0].includes('50,000 NGN (₦)'));
    assert.ok(replies[0].includes('50 GHS (₵)'));

    // Crucial acceptance criterion: No payment quote created yet!
    assert.equal(quoteCreated, false);
    assert.equal(userState.pendingSend.step, 'AWAITING_DISAMBIGUATION');

    // 2. User selects option 2: [50,000 NGN (₦)]
    replies.length = 0;
    await processMessage(phone, 'Kofi', '2', {
      notify,
      prisma: fakeDb,
    });

    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('50,000 NGN (₦)'));
    assert.ok(replies[0].includes('Who would you like to send this to?'));
    assert.equal(userState.pendingSend.step, 'AWAITING_RECIPIENT');
    assert.equal(userState.pendingSend.amount, '50000');
    assert.equal(userState.pendingSend.asset, 'NGN');
  });

  test('disambiguation flow with recipient specified triggers clarification then advances', async () => {
    const phone = '+2348002223344';
    let userState = {
      id: 'u_disambig_2',
      phoneNumber: phone,
      whatsappName: 'Chidi',
      pendingSend: null,
      locale: 'en',
    };

    let quotesCreated = [];

    const fakeDb = {
      user: {
        findUnique: async () => userState,
        create: async ({ data }) => {
          userState = { id: 'u_disambig_2', ...data };
          return userState;
        },
        update: async ({ data }) => {
          Object.assign(userState, data);
          return userState;
        },
      },
      quote: {
        create: async ({ data }) => {
          quotesCreated.push(data);
          return { id: 'q_2', expiresAt: new Date(Date.now() + 60000), fee: '0.1' };
        },
      },
      transaction: { findFirst: async () => null, findMany: async () => [] },
      alias: {
        findUnique: async () => ({ alias: 'chidi', target: 'GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z' }),
        findFirst: async () => null,
      },
    };

    const replies = [];
    const notify = async (to, text) => replies.push(text);

    // 1. User types "Send 50 to Chidi"
    await processMessage(phone, 'Chidi', 'Send 50 to Chidi', {
      notify,
      prisma: fakeDb,
    });

    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('Which currency and corridor did you mean for 50?'));
    assert.equal(quotesCreated.length, 0, 'Quote must NOT be created before disambiguation');

    // 2. User selects option 1: 50 USD ($)
    replies.length = 0;
    await processMessage(phone, 'Chidi', '1', {
      notify,
      prisma: fakeDb,
    });

    // Advanced to confirmation
    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('HIGH-RISK RECIPIENT DETECTED') || replies[0].includes('confirm this payment'));
  });

  test('cancelling disambiguation cancels the payment', async () => {
    const phone = '+2348003334455';
    let userState = {
      id: 'u_disambig_3',
      phoneNumber: phone,
      whatsappName: 'Tunde',
      pendingSend: {
        step: 'AWAITING_DISAMBIGUATION',
        ambiguousAmount: '50',
        recipient: null,
      },
      locale: 'en',
    };

    const fakeDb = {
      user: {
        findUnique: async () => userState,
        update: async ({ data }) => {
          Object.assign(userState, data);
          return userState;
        },
      },
    };

    const replies = [];
    const notify = async (to, text) => replies.push(text);

    await processMessage(phone, 'Tunde', 'no', {
      notify,
      prisma: fakeDb,
    });

    assert.equal(replies.length, 1);
    assert.ok(replies[0].includes('Payment cancelled'));
    assert.ok(!userState.pendingSend || typeof userState.pendingSend === 'symbol' || Object.keys(userState.pendingSend).length === 0);
  });
});

describe('Fuzzy Contact Disambiguation Ranking & Nickname Matching (#1118)', () => {
  test('ranks matching contacts by exact match -> recent transfer frequency -> recency -> alphabetical and masks phones', () => {
    const contacts = [
      {
        label: 'Emeka Zulu',
        phone: '+2348011112222',
        target: '+2348011112222',
        transferCount: 1,
        lastTransferAt: '2026-11-10T10:00:00Z',
      },
      {
        label: 'Emeka Okafor',
        phone: '+2348099998888',
        target: '+2348099998888',
        transferCount: 6,
        lastTransferAt: '2026-11-18T10:00:00Z',
      },
      {
        label: 'Emeka',
        phone: '+2348033334444',
        target: '+2348033334444',
        transferCount: 0,
        lastTransferAt: null,
      },
      {
        label: 'Emeka Adeyemi',
        phone: '+2348055556666',
        target: '+2348055556666',
        transferCount: 1,
        lastTransferAt: '2026-11-10T10:00:00Z',
      },
    ];

    const resolution = resolveContactDisambiguation('Emeka', contacts);

    // Must never auto-select when multiple matching contacts tie closely
    assert.equal(resolution.status, 'ambiguous');
    assert.equal(resolution.selected, null);
    assert.deepEqual(
      resolution.candidates.map((c) => c.label),
      ['Emeka', 'Emeka Okafor', 'Emeka Adeyemi', 'Emeka Zulu']
    );

    // Masked last-4 digits displayed; zero raw phone numbers leaked in prompt
    assert.equal(resolution.options[0].maskedPhone, '***4444');
    assert.equal(resolution.options[1].maskedPhone, '***8888');
    assert.ok(resolution.prompt.includes('1. Emeka (***4444)'));
    assert.ok(resolution.prompt.includes('2. Emeka Okafor (***8888)'));
    assert.ok(!resolution.prompt.includes('234809999'));
    assert.ok(!resolution.prompt.includes('234803333'));
  });

  test('never auto-selects when three Emeka contacts tie closely, even with differing transfer frequencies', () => {
    const contacts = [
      { label: 'Emeka Nwosu', phone: '+2348010001111', target: 't1', transferCount: 12, lastTransferAt: '2026-11-20T00:00:00Z' },
      { label: 'Emeka Eze', phone: '+2348010002222', target: 't2', transferCount: 2, lastTransferAt: '2026-11-15T00:00:00Z' },
      { label: 'Emeka Bello', phone: '+2348010003333', target: 't3', transferCount: 2, lastTransferAt: '2026-11-19T00:00:00Z' },
    ];

    const resolution = resolveContactDisambiguation('Emeka', contacts);
    assert.equal(resolution.status, 'ambiguous');
    assert.equal(resolution.selected, null);
    assert.deepEqual(
      resolution.candidates.map((c) => c.label),
      ['Emeka Nwosu', 'Emeka Bello', 'Emeka Eze']
    );
  });

  test('matches saved nicknames and selects cleanly when only one contact matches', () => {
    const contacts = [
      { label: 'Chukwuemeka Okafor', nicknames: ['Emy', 'Chief'], phone: '+2348077779012', target: '+2348077779012', transferCount: 4 },
      { label: 'Tunde Bakare', nicknames: ['TB'], phone: '+2348066663456', target: '+2348066663456', transferCount: 9 },
    ];

    const byNick = resolveContactDisambiguation('Emy', contacts);
    assert.equal(byNick.status, 'selected');
    assert.equal(byNick.selected.label, 'Chukwuemeka Okafor');
    assert.equal(byNick.options[0].maskedPhone, '***9012');

    // Nickname tie prompts user choice
    const tiedContacts = [
      ...contacts,
      { label: 'Emmanuel Obi', nickname: 'Emy', phone: '+2348088885432', target: '+2348088885432', transferCount: 2 },
    ];
    const tied = resolveContactDisambiguation('Emy', tiedContacts);
    assert.equal(tied.status, 'ambiguous');
    assert.equal(tied.candidates.length, 2);
    assert.equal(tied.candidates[0].label, 'Chukwuemeka Okafor');
    assert.equal(tied.candidates[1].label, 'Emmanuel Obi');
  });

  test('maskPhoneNumber masks phone numbers to last 4 digits and shortens Stellar addresses', () => {
    assert.equal(maskPhoneNumber('+2348012345678'), '***5678');
    assert.equal(maskPhoneNumber('0801-234-9876'), '***9876');
    assert.equal(maskPhoneNumber('GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z'), 'GCFU...5S6Z');
    assert.equal(maskPhoneNumber(''), '***');
    assert.deepEqual(rankContactCandidates('Nobody', []), []);
  });
});
