'use strict';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');

const stub = (request, exports) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
const payments = [];
stub('../src/payment/payment.orchestrator', {
  executePayment: async (args) => {
    payments.push(args);
    return {
      transaction: {
        id: args.transactionId, status: 'pending', amount: args.amount, asset: args.asset,
        destination: args.destination, createdAt: new Date(),
      },
      receipt: null,
    };
  },
});
stub('../src/compliance/pin.service', { verifyPin: (pin) => pin === '1234' });

const { t } = require('../src/i18n/messages');
const { processMessage } = require('../src/whatsapp/assistant.service');
const conversationFsm = require('../src/whatsapp/conversationFsm');
const {
  STATES,
  SESSION_TTL_SECONDS,
  DEFAULT_INACTIVITY_TTL_SECONDS,
  ESCAPE_KEYWORDS,
  isEscapeKeyword,
  saveSession,
  getSession,
  transition,
  resumeSession,
  getResumePrompt,
  handleFsmMessage,
  _resetMemoryStores,
} = conversationFsm;

const TEST_PHONE = '+2348011223344';

// A mock Redis client implementing get, set, del
const createMockRedis = () => {
  const store = new Map();
  const ttls = new Map();

  return {
    store,
    ttls,
    get: async (key) => store.get(key) || null,
    set: async (key, value, mode, ttl) => {
      store.set(key, value);
      if (mode === 'EX') ttls.set(key, ttl);
      return 'OK';
    },
    del: async (key) => {
      const existed = store.delete(key);
      ttls.delete(key);
      return existed ? 1 : 0;
    },
  };
};

beforeEach(() => {
  _resetMemoryStores();
  payments.length = 0;
});

test('FSM exports required states and 10-minute TTL', () => {
  assert.deepEqual(STATES, { IDLE: 'IDLE', AWAITING_AMOUNT: 'AWAITING_AMOUNT' });
  assert.equal(SESSION_TTL_SECONDS, 600); // 10 minutes
});

test('persists session in Redis with 10-minute TTL (600s)', async () => {
  const mockRedis = createMockRedis();
  const context = { recipient: 'Ada', asset: 'XLM' };

  await saveSession(TEST_PHONE, {
    state: STATES.AWAITING_AMOUNT,
    context,
  }, { redis: mockRedis });

  const expectedKey = `whatsapp:fsm:session:${TEST_PHONE}`;
  assert.equal(mockRedis.store.has(expectedKey), true);
  assert.equal(mockRedis.ttls.get(expectedKey), 600);

  const raw = JSON.parse(mockRedis.store.get(expectedKey));
  assert.equal(raw.state, STATES.AWAITING_AMOUNT);
  assert.equal(raw.context.recipient, 'Ada');
  assert.equal(raw.context.asset, 'XLM');
  assert.ok(raw.expiresAt);
});

test('user state is preserved across server restarts via Redis', async () => {
  const mockRedis = createMockRedis();

  // Step 1: Server 1 stores session in Redis
  await saveSession(TEST_PHONE, {
    state: STATES.AWAITING_AMOUNT,
    context: { recipient: 'Chisom', asset: 'USDC' },
  }, { redis: mockRedis });

  // SIMULATE SERVER RESTART: In-memory memorySessionStore wiped
  _resetMemoryStores();

  // Server 2 reads from Redis
  const session = await getSession(TEST_PHONE, { redis: mockRedis });
  assert.equal(session.state, STATES.AWAITING_AMOUNT);
  assert.equal(session.context.recipient, 'Chisom');
  assert.equal(session.context.asset, 'USDC');
  assert.equal(session.expired, undefined);
});

test('transition stores the context and IDLE clears it', async () => {
  const redis = createMockRedis();
  const session = await transition(TEST_PHONE, STATES.AWAITING_AMOUNT, { recipient: 'Kofi' }, { redis });
  assert.equal(session.state, STATES.AWAITING_AMOUNT);
  assert.equal(session.context.recipient, 'Kofi');

  assert.equal((await transition(TEST_PHONE, STATES.IDLE, {}, { redis })).state, STATES.IDLE);
  assert.equal(redis.store.size, 0);
});

test('session expires cleanly after inactivity with informative resume prompt', async () => {
  const mockRedis = createMockRedis();
  const past = Date.now() - 15 * 60 * 1000; // 15 minutes ago
  const expiredAt = new Date(past + 10 * 60 * 1000).toISOString(); // Expired 5 mins ago

  // Save an expired session in Redis
  const sessionData = {
    phoneNumber: TEST_PHONE,
    state: 'AWAITING_PIN', // saved by a release before #1274
    context: { recipient: 'Kwame', amount: '75', asset: 'USDC' },
    updatedAt: new Date(past).toISOString(),
    expiresAt: expiredAt,
  };
  await mockRedis.set(
    `whatsapp:fsm:session:${TEST_PHONE}`,
    JSON.stringify(sessionData),
    'EX',
    600
  );

  // Get session: should detect expiration, clear active session, and archive expired context
  const session = await getSession(TEST_PHONE, { redis: mockRedis });
  assert.equal(session.expired, true);
  assert.equal(session.state, STATES.IDLE);
  assert.equal(session.previousSession.context.recipient, 'Kwame');
  assert.equal(session.previousSession.context.amount, '75');

  // Check resume prompt formatting
  const promptEn = getResumePrompt(session.previousSession, 'en');
  assert.ok(promptEn.includes('75 USDC'));
  assert.ok(promptEn.includes('Kwame'));
  assert.ok(promptEn.includes('timed out due to inactivity'));
  assert.ok(promptEn.includes('Reply YES to resume'));

  // Test resume action
  const resumed = await resumeSession(TEST_PHONE, { redis: mockRedis });
  assert.ok(resumed);
  assert.equal(resumed.state, STATES.AWAITING_AMOUNT);
  assert.equal(resumed.context.recipient, 'Kwame');
  assert.equal(resumed.context.amount, '75');
});

// ── handleFsmMessage ──────────────────────────────────────────────────────────

const ONE_MINUTE = 60 * 1000;

// Drives handleFsmMessage alone, with onSend as a fake.
const createFsm = ({ onSend } = {}) => {
  const redis = createMockRedis();
  const replies = [];
  const sends = [];
  return {
    redis,
    replies,
    sends,
    store: (state, context, { expired = false } = {}) => redis.set(
      `whatsapp:fsm:session:${TEST_PHONE}`,
      JSON.stringify({
        phoneNumber: TEST_PHONE,
        state,
        context,
        expiresAt: new Date(Date.now() + (expired ? -ONE_MINUTE : ONE_MINUTE)).toISOString(),
      }),
    ),
    say: (text) => handleFsmMessage(TEST_PHONE, text, {
      redis,
      notify: async (_to, body) => { replies.push(body); },
      onSend: onSend || (async (intent) => { sends.push(intent); }),
    }),
  };
};

test('the amount reply hands the send over and clears the session', async () => {
  for (const [text, context, expected] of [
    ['50', { recipient: 'Ada' }, { amount: '50', asset: 'XLM', recipient: 'Ada' }],
    ['25 usdc', { recipient: 'Ada' }, { amount: '25', asset: 'USDC', recipient: 'Ada' }],
    ['.5', { recipient: 'Ada', asset: 'USDC' }, { amount: '.5', asset: 'USDC', recipient: 'Ada' }],
  ]) {
    const fsm = createFsm();
    await fsm.store(STATES.AWAITING_AMOUNT, context);
    const result = await fsm.say(text);
    assert.equal(result.handled, true);
    assert.equal(result.state, STATES.IDLE);
    assert.deepEqual(fsm.sends, [expected]);
    assert.equal(fsm.redis.store.size, 0);
  }
});

test('an unusable amount asks again and keeps the session', async () => {
  const fsm = createFsm();
  await fsm.store(STATES.AWAITING_AMOUNT, { recipient: 'Ada' });
  for (const text of ['lots', '0', '.', '1.2.3']) {
    await fsm.say(text);
    assert.equal(fsm.replies.at(-1), t('fsm_amount_invalid', {}, 'en'), text);
  }
  assert.deepEqual(fsm.sends, []);
  await fsm.say('50');
  assert.equal(fsm.sends.length, 1);
});

test('cancel ends the flow without a send', async () => {
  const fsm = createFsm();
  await fsm.store(STATES.AWAITING_AMOUNT, { recipient: 'Ada' });
  const result = await fsm.say('cancel');
  assert.equal(result.state, STATES.IDLE);
  assert.deepEqual(fsm.replies, [t('fsm_cancelled', {}, 'en')]);
  assert.deepEqual(fsm.sends, []);
  assert.equal(fsm.redis.store.size, 0);
});

test('a hand-over that throws keeps the session, so the retried job can finish it', async () => {
  let fail = true;
  const sends = [];
  const fsm = createFsm({
    onSend: async (intent) => {
      if (fail) throw new Error('database down');
      sends.push(intent);
    },
  });
  await fsm.store(STATES.AWAITING_AMOUNT, { recipient: 'Ada' });
  await assert.rejects(fsm.say('50'), /database down/);
  fail = false;
  await fsm.say('50');
  assert.equal(sends.length, 1);
});

test('an expired session offers to resume, then asks for the amount again', async () => {
  const fsm = createFsm();
  await fsm.store(STATES.AWAITING_AMOUNT, { recipient: 'Zainab' }, { expired: true });

  assert.equal((await fsm.say('hello')).promptType, 'resume_inquiry');
  assert.match(fsm.replies.at(-1), /Zainab/);

  assert.equal((await fsm.say('YES')).state, STATES.AWAITING_AMOUNT);
  assert.equal(fsm.replies.at(-1), t('fsm_resumed_amount', { recipient: 'Zainab' }, 'en'));

  await fsm.say('50');
  assert.deepEqual(fsm.sends, [{ amount: '50', asset: 'XLM', recipient: 'Zainab' }]);
});

test('an expired session that already has an amount is handed over on resume', async () => {
  const fsm = createFsm();
  await fsm.store('AWAITING_CONFIRMATION', { recipient: 'Zainab', amount: '200', asset: 'USDC' }, { expired: true });
  await fsm.say('hello');
  assert.match(fsm.replies.at(-1), /200 USDC to Zainab/);
  await fsm.say('YES');
  assert.deepEqual(fsm.sends, [{ amount: '200', asset: 'USDC', recipient: 'Zainab' }]);
  assert.equal(fsm.redis.store.size, 0);
});

test('a session that copies a pendingSend is dropped, never resumed or sent', async () => {
  for (const expired of [false, true]) {
    const fsm = createFsm();
    await fsm.store('AWAITING_PIN', { destination: 'G_PAID', amount: '5', asset: 'XLM', alias: 'ada' }, { expired });
    assert.equal((await fsm.say('1234')).handled, false);
    assert.deepEqual([fsm.sends, fsm.replies], [[], []]);
    assert.equal(fsm.redis.store.size, 0);
  }
});

test('no message is ever swallowed: handled means one reply or one send, and nothing reports completed', async () => {
  const states = ['IDLE', 'AWAITING_AMOUNT', 'AWAITING_CONFIRMATION', 'AWAITING_PIN'];
  const contexts = [{ recipient: 'Ada' }, { recipient: 'Ada', amount: '50', asset: 'XLM' }];
  const texts = ['1234', '50', '50 XLM', 'yes', 'no', 'cancel', 'hello', ''];
  for (const state of states) {
    for (const context of contexts) {
      for (const expired of [false, true]) {
        for (const text of texts) {
          const fsm = createFsm();
          await fsm.store(state, context, { expired });
          const result = await fsm.say(text);
          const label = JSON.stringify({ state, context, expired, text });
          assert.equal(fsm.replies.length + fsm.sends.length, result.handled ? 1 : 0, label);
          assert.equal('completed' in result, false, label);
        }
      }
    }
  }
});

// ── End to end through processMessage ─────────────────────────────────────────

const ADDRESS = 'GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z';

const createChat = ({ aliases = [] } = {}) => {
  const user = {
    id: 'u_1274', phoneNumber: TEST_PHONE, whatsappName: 'Charlie', locale: 'en', pinHash: 'hash',
    pendingSend: null, supportUnrecognizedCount: 0,
  };
  const apply = (data) => {
    Object.assign(user, data);
    if (data.pendingSend === Prisma.DbNull) user.pendingSend = null;
  };
  const prisma = {
    user: {
      findUnique: async () => ({ ...user }),
      update: async ({ data }) => { apply(data); return { ...user }; },
      updateMany: async ({ data }) => {
        if (data.pendingSend !== undefined && !user.pendingSend) return { count: 0 };
        apply(data);
        return { count: 1 };
      },
    },
    alias: {
      findUnique: async ({ where }) => aliases.find((a) => a.alias === where.userId_alias.alias) || null,
      findFirst: async ({ where }) => aliases.find((a) => a.target === where.target) || null,
      findMany: async () => aliases,
    },
    transaction: { findFirst: async () => null, findMany: async () => [] },
    quote: { create: async ({ data }) => ({ id: 'q_1274', ...data }) },
  };
  // The security notice sent for every PIN is not a reply under test.
  const replies = [];
  const notify = async (_to, body) => { if (!/PIN entered/.test(body)) replies.push(body); };
  return { user, replies, say: (text) => processMessage(TEST_PHONE, 'Charlie', text, { notify, prisma }) };
};

test('send Ada -> 50 -> PIN pays exactly once and sends the receipt', async () => {
  const chat = createChat({ aliases: [{ alias: 'ada', target: ADDRESS }] });
  await chat.say('send Ada');
  assert.equal(chat.replies.at(-1), t('send_amount_prompt', { recipient: 'Ada' }, 'en'));

  await chat.say('50');
  assert.match(chat.replies.at(-1), /^Please confirm this payment:\nAmount: 50 XLM XLM\nTo: ada\n/);
  assert.equal(chat.user.pendingSend.destination, ADDRESS);
  assert.equal((await getSession(TEST_PHONE)).state, STATES.IDLE);
  assert.equal(payments.length, 0);

  await chat.say('1234');
  assert.equal(payments.length, 1);
  assert.equal(payments[0].destination, ADDRESS);
  assert.equal(payments[0].amount, '50');
  assert.equal(payments[0].asset, 'XLM');
  assert.match(chat.replies.at(-1), /^Payment on its way\. Receipt: /);
  assert.equal(chat.replies.length, 3);

  await chat.say('1234');
  assert.equal(payments.length, 1);
  assert.equal(chat.replies.at(-1), t('already_processed', {}, 'en'));
});

test('expires stale FSM sessions after configurable inactivity TTL (default 15 minutes) and clears draft context', async () => {
  const mockRedis = createMockRedis();
  assert.equal(DEFAULT_INACTIVITY_TTL_SECONDS, 900);

  const savedAt = new Date('2026-11-20T10:00:00Z');
  // Session stored with a long expiresAt, but updatedAt exceeds configurable inactivity TTL
  await mockRedis.set(
    `whatsapp:fsm:session:${TEST_PHONE}`,
    JSON.stringify({
      phoneNumber: TEST_PHONE,
      state: STATES.AWAITING_AMOUNT,
      context: { recipient: 'Emeka', draftNote: 'rent' },
      updatedAt: savedAt.toISOString(),
      expiresAt: new Date(savedAt.getTime() + 60 * 60 * 1000).toISOString(),
    }),
    'EX',
    3600
  );

  // Within 15-minute default inactivity TTL -> still active
  const active = await getSession(TEST_PHONE, {
    redis: mockRedis,
    now: savedAt.getTime() + 10 * 60 * 1000,
  });
  assert.equal(active.state, STATES.AWAITING_AMOUNT);
  assert.equal(active.context.recipient, 'Emeka');

  // After 16 minutes (> default 15 min) -> auto-expires to IDLE with empty draft context
  const stale = await getSession(TEST_PHONE, {
    redis: mockRedis,
    now: savedAt.getTime() + 16 * 60 * 1000,
  });
  assert.equal(stale.state, STATES.IDLE);
  assert.equal(stale.expired, true);
  assert.deepEqual(stale.context, {});

  // Configurable shorter TTL (e.g. 60 seconds)
  await saveSession(TEST_PHONE, {
    state: 'AWAITING_CONFIRMATION',
    context: { recipient: 'Ada', amount: '20', asset: 'USDC' },
  }, { redis: mockRedis });

  const timedOutCustom = await getSession(TEST_PHONE, {
    redis: mockRedis,
    now: Date.now() + 90 * 1000,
    inactivityTtlSeconds: 60,
  });
  assert.equal(timedOutCustom.state, STATES.IDLE);
  assert.equal(timedOutCustom.expired, true);
  assert.deepEqual(timedOutCustom.context, {});
});

test('global escape keywords (cancel, menu, balance, help) clear partial drafts from every state', async () => {
  assert.deepEqual(ESCAPE_KEYWORDS, ['cancel', 'menu', 'balance', 'help']);
  assert.equal(isEscapeKeyword('BALANCE'), true);
  assert.equal(isEscapeKeyword('menu'), true);
  assert.equal(isEscapeKeyword('help'), true);
  assert.equal(isEscapeKeyword('cancel'), true);
  assert.equal(isEscapeKeyword('send 50'), false);

  const mockRedis = createMockRedis();
  const activeStates = [STATES.AWAITING_AMOUNT, 'AWAITING_CONFIRMATION', 'AWAITING_PIN'];

  for (const state of activeStates) {
    for (const keyword of ['menu', 'balance', 'help']) {
      await saveSession(TEST_PHONE, {
        state,
        context: { recipient: 'Emeka', amount: '50', asset: 'USDC' },
      }, { redis: mockRedis });

      let escapedInfo = null;
      const res = await handleFsmMessage(TEST_PHONE, keyword, {
        notify: async () => {},
        redis: mockRedis,
        onEscape: async (info) => { escapedInfo = info; },
      });

      assert.equal(res.handled, false, `${keyword} should pass through to global command handler`);
      assert.equal(res.escaped, true);
      assert.equal(res.escapeKeyword, keyword);
      assert.equal(res.state, STATES.IDLE);
      assert.ok(escapedInfo && escapedInfo.keyword === keyword);

      // Active draft and expired archive are both completely cleared
      const after = await getSession(TEST_PHONE, { redis: mockRedis });
      assert.equal(after.state, STATES.IDLE);
      assert.deepEqual(after.context, {});
      assert.equal(after.expired, false);
    }
  }
});

test('returning 3 hours later and saying "balance" clears abandoned send draft instead of hijacking command', async () => {
  const mockRedis = createMockRedis();
  const threeHoursAgo = Date.now() - 3 * 60 * 60 * 1000;

  await mockRedis.set(
    `whatsapp:fsm:session:${TEST_PHONE}`,
    JSON.stringify({
      phoneNumber: TEST_PHONE,
      state: STATES.AWAITING_AMOUNT,
      context: { recipient: 'Kofi', partialDraft: true },
      updatedAt: new Date(threeHoursAgo).toISOString(),
      expiresAt: new Date(threeHoursAgo + 10 * 60 * 1000).toISOString(),
    }),
    'EX',
    600
  );

  const replies = [];
  const res = await handleFsmMessage(TEST_PHONE, 'balance', {
    notify: async (_to, text) => replies.push(text),
    redis: mockRedis,
  });

  assert.equal(res.handled, false);
  assert.equal(res.escaped, true);
  assert.equal(res.escapeKeyword, 'balance');
  assert.equal(res.state, STATES.IDLE);
  assert.equal(replies.length, 0);

  const after = await getSession(TEST_PHONE, { redis: mockRedis });
  assert.equal(after.state, STATES.IDLE);
  assert.equal(after.expired, false);
  assert.deepEqual(after.context, {});
});


test('send Bob with no matching contact ends with invalid_destination, never a PIN prompt', async () => {
  const chat = createChat();
  await chat.say('send Bob');
  await chat.say('50 XLM');
  assert.deepEqual(chat.replies, [
    t('send_amount_prompt', { recipient: 'Bob' }, 'en'),
    t('invalid_destination', { label: 'Bob' }, 'en'),
  ]);
  assert.equal(chat.user.pendingSend, null);
  assert.equal((await getSession(TEST_PHONE)).state, STATES.IDLE);

  await chat.say('1234');
  assert.equal(payments.length, 0);
});

test('a near match gets the contact picker, then the normal confirmation', async () => {
  const chat = createChat({ aliases: [{ alias: 'amina', target: ADDRESS }] });
  await chat.say('send Aminaa');
  await chat.say('50');
  assert.equal(chat.replies.at(-1), t('contact_confirm_single', { label: 'amina' }, 'en'));
  await chat.say('yes');
  await chat.say('1234');
  assert.equal(payments.length, 1);
  assert.equal(payments[0].destination, ADDRESS);
});

test('a new recipient still goes through the high-risk check', async () => {
  const chat = createChat();
  await chat.say(`send ${ADDRESS}`);
  await chat.say('50');
  assert.match(chat.replies.at(-1), /HIGH-RISK RECIPIENT DETECTED/);
  await chat.say('1234');
  assert.equal(payments.length, 0);
  await chat.say('yes');
  await chat.say('1234');
  assert.equal(payments.length, 1);
});

test('a PIN typed into a session left by an older release gets a confirmation, not silence', async () => {
  const chat = createChat({ aliases: [{ alias: 'ada', target: ADDRESS }] });
  await saveSession(TEST_PHONE, { state: 'AWAITING_PIN', context: { recipient: 'Ada', amount: '50', asset: 'XLM' } });
  await chat.say('1234');
  assert.match(chat.replies.at(-1), /^Please confirm this payment:/);
  assert.equal(payments.length, 0);
  await chat.say('1234');
  assert.equal(payments.length, 1);
});
