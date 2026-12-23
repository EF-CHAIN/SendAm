const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const {
  sendTextMessage,
} = require('../src/services/whatsapp.service');
const { isWithinConversationWindow } = require('../src/services/whatsappWindowTracker');

test('isWithinConversationWindow correctly identifies timestamps within 24h', () => {
  const now = Date.now();
  assert.equal(isWithinConversationWindow(new Date(now - 1000)), true);
  assert.equal(isWithinConversationWindow(new Date(now - 12 * 60 * 60 * 1000)), true);
  assert.equal(isWithinConversationWindow(new Date(now - 25 * 60 * 60 * 1000)), false);
  assert.equal(isWithinConversationWindow(null), false);
  assert.equal(isWithinConversationWindow(undefined), false);
});

test('sendTextMessage permits free-form message inside 24h window', async () => {
  const dbCalls = [];
  const fakePrisma = {
    simMessage: {
      create: async (args) => {
        dbCalls.push(args);
        return { id: 'sim_1', ...args.data };
      },
    },
  };

  const result = await sendTextMessage('+1234567890', 'Hello inside window', {
    messageTransport: 'sim',
    prisma: fakePrisma,
    enforceWindow: true,
    lastCustomerInteractionAt: new Date(),
  });

  assert.equal(result.outcome, 'accepted');
  assert.equal(result.data.id, 'sim_1');
  assert.equal(result.data.text, 'Hello inside window');
});

test('sendTextMessage rejects free-form message outside 24h window when no template is supplied', async () => {
  const notificationsCreated = [];
  const fakePrisma = {
    notification: {
      create: async (args) => {
        notificationsCreated.push(args);
        return { id: 'notif_1', ...args.data };
      },
    },
  };

  const result = await sendTextMessage('+1234567890', 'Hello outside window', {
    messageTransport: 'sim',
    prisma: fakePrisma,
    notification: { userId: 'u1', type: 'marketing' },
    enforceWindow: true,
    lastCustomerInteractionAt: new Date(Date.now() - 30 * 60 * 60 * 1000), // 30h ago
  });

  assert.equal(result.outcome, 'permanent_failure');
  assert.equal(result.error.kind, 'conversation_window');
  assert.equal(notificationsCreated.length, 1);
  assert.equal(notificationsCreated[0].data.status, 'failed');
  assert.equal(notificationsCreated[0].data.error.includes('Meta customer service window expired'), true);
});

test('sendTextMessage falls back to approved template message when outside 24h window', async () => {
  const simCalls = [];
  const fakePrisma = {
    simMessage: {
      create: async (args) => {
        simCalls.push(args);
        return { id: 'sim_template_1', ...args.data };
      },
    },
  };

  const result = await sendTextMessage('+1234567890', 'Fallback message', {
    messageTransport: 'sim',
    prisma: fakePrisma,
    enforceWindow: true,
    lastCustomerInteractionAt: new Date(Date.now() - 30 * 60 * 60 * 1000),
    templateName: 'sendam_transaction_notice',
    templateLanguage: 'en',
    templateComponents: [{ type: 'body', parameters: [{ type: 'text', text: '10 USDC' }] }],
  });

  assert.equal(result.outcome, 'accepted');
  assert.equal(result.data.id, 'sim_template_1');
  assert.equal(result.data.text.includes('[Template: sendam_transaction_notice (en)]'), true);
});

// ---- #969: Redis-backed last-inbound tracking -------------------------------

const tracker = require('../src/services/whatsappWindowTracker');

const fakeRedis = () => {
  const store = new Map();
  const calls = [];
  return {
    store,
    calls,
    status: 'ready',
    set: async (key, value, ...args) => { calls.push({ op: 'set', key, value, args }); store.set(key, value); return 'OK'; },
    get: async (key) => { calls.push({ op: 'get', key }); return store.get(key) ?? null; },
  };
};

const simPrisma = (sink) => ({
  simMessage: { create: async (args) => { sink.push(args.data); return { id: `sim_${sink.length}`, ...args.data }; } },
  notification: { create: async (args) => ({ id: 'notif_1', ...args.data }) },
});

test('isWithinConversationWindow accepts ISO strings and epoch ms (JSON-serialized job data)', () => {
  const recent = new Date(Date.now() - 60 * 1000);
  assert.equal(isWithinConversationWindow(recent.toISOString()), true);
  assert.equal(isWithinConversationWindow(recent.getTime()), true);
  assert.equal(isWithinConversationWindow(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()), false);
  assert.equal(isWithinConversationWindow('not a date'), false);
});

test('tracker keys inbound wa_id and outbound E.164 numbers to the same entry, with a TTL', async () => {
  const redis = fakeRedis();
  const now = Date.now();
  assert.equal(await tracker.setLastInboundAt('2348012345678', { redis, now }), true);
  assert.deepEqual(redis.calls[0].args, ['EX', tracker.KEY_TTL_SECONDS]);

  const fromOutbound = await tracker.getLastInboundAt('+234 801 234 5678', { redis });
  assert.equal(fromOutbound.getTime(), now);
});

test('tracker degrades to unknown when Redis is unavailable or failing', async () => {
  assert.equal(await tracker.setLastInboundAt('+2348012345678', { redis: null }), false);
  assert.equal(await tracker.getLastInboundAt('+2348012345678', { redis: null }), null);
  const broken = { status: 'ready', get: async () => { throw new Error('ECONNRESET'); }, set: async () => { throw new Error('ECONNRESET'); } };
  assert.equal(await tracker.setLastInboundAt('+2348012345678', { redis: broken }), false);
  assert.equal(await tracker.getLastInboundAt('+2348012345678', { redis: broken }), null);
});

test('resolveLastInboundAt prefers the most recent of Redis and the caller fallback', async () => {
  const redis = fakeRedis();
  const recent = Date.now() - 60 * 1000;
  await tracker.setLastInboundAt('+2348012345678', { redis, now: recent });
  const stale = new Date(Date.now() - 30 * 60 * 60 * 1000);
  assert.equal((await tracker.resolveLastInboundAt('+2348012345678', stale, { redis })).getTime(), recent);
  assert.equal((await tracker.resolveLastInboundAt('+2348099999999', stale, { redis })).getTime(), stale.getTime());
  assert.equal(await tracker.resolveLastInboundAt('+2348099999999', null, { redis }), null);
});

test('outbound notification outside the window (per Redis) is sent as the fallback template', async () => {
  const sent = [];
  const result = await sendTextMessage('+2348012345678', 'You received 10 USDC.\nRef: abc', {
    messageTransport: 'sim',
    prisma: simPrisma(sent),
    notification: { userId: 'u1', type: 'deposit_received' },
    fallbackTemplateName: 'sendam_notification',
    resolveLastInboundAt: async () => new Date(Date.now() - 30 * 60 * 60 * 1000),
  });

  assert.equal(result.outcome, 'accepted');
  assert.equal(result.template, 'sendam_notification');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '[Template: sendam_notification (en)]');
});

test('outbound notification inside the window (per Redis) is sent free-form even if the caller value is stale', async () => {
  const sent = [];
  const result = await sendTextMessage('+2348012345678', 'You received 10 USDC.', {
    messageTransport: 'sim',
    prisma: simPrisma(sent),
    notification: { userId: 'u1', type: 'deposit_received' },
    fallbackTemplateName: 'sendam_notification',
    lastCustomerInteractionAt: new Date(Date.now() - 30 * 60 * 60 * 1000),
    resolveLastInboundAt: (to, fallback) => tracker.resolveLastInboundAt(to, fallback, {
      redis: { status: 'ready', get: async () => String(Date.now() - 60 * 1000) },
    }),
  });

  assert.equal(result.outcome, 'accepted');
  assert.equal(result.template, undefined);
  assert.equal(sent[0].text, 'You received 10 USDC.');
});

test('without a configured fallback template, notifications keep the previous free-form behaviour', async () => {
  const sent = [];
  let resolverCalled = false;
  const result = await sendTextMessage('+2348012345678', 'Hello', {
    messageTransport: 'sim',
    prisma: simPrisma(sent),
    notification: { userId: 'u1', type: 'deposit_received' },
    fallbackTemplateName: null,
    resolveLastInboundAt: async () => { resolverCalled = true; return null; },
  });

  assert.equal(result.outcome, 'accepted');
  assert.equal(resolverCalled, false, 'no window lookup when there is nothing to fall back to');
  assert.equal(sent[0].text, 'Hello');
});

// ---- #1115: selectDeliveryMode ----------------------------------------------

const PHONE = '+2348012345678';
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;
const noRedis = (phoneNumber, fallback) => tracker.resolveLastInboundAt(phoneNumber, fallback, { redis: null });
const userPrisma = (user) => ({ user: { findUnique: async ({ where }) => (where.id === user?.id ? user : null) } });
const modeFor = (elapsedMs, now = NOW) => tracker.selectDeliveryMode('u1', now, {
  prisma: userPrisma({ id: 'u1', phoneNumber: PHONE, lastCustomerInteractionAt: new Date(NOW - elapsedMs) }),
  resolveLastInboundAt: noRedis,
});

test('selectDeliveryMode switches to a template at exactly 24h00m00s', async () => {
  const cases = [
    ['just now', 0, 'freeform', 86400],
    ['23h59m59s', DAY - SECOND, 'freeform', 1],
    ['23h59m59.999s', DAY - 1, 'freeform', 1],
    ['24h00m00s', DAY, 'template_required', 0],
    ['24h00m01s', DAY + SECOND, 'template_required', 0],
    ['5s in the future (clock skew)', -5 * SECOND, 'freeform', 86400],
  ];
  for (const [name, elapsedMs, mode, remainingSeconds] of cases) {
    const result = await modeFor(elapsedMs);
    assert.deepEqual(
      { mode: result.mode, remainingSeconds: result.remainingSeconds },
      { mode, remainingSeconds },
      name
    );
    assert.equal(isWithinConversationWindow(NOW - elapsedMs, NOW), mode === 'freeform', name);
  }
  assert.equal((await modeFor(DAY - SECOND, new Date(NOW))).mode, 'freeform', 'now may be a Date');
});

test('selectDeliveryMode uses the most recent of Redis and the user row', async () => {
  const redis = fakeRedis();
  const resolveLastInboundAt = (phoneNumber, fallback) => tracker.resolveLastInboundAt(phoneNumber, fallback, { redis });
  const select = (storedElapsed) => tracker.selectDeliveryMode('u1', NOW, {
    prisma: userPrisma({ id: 'u1', phoneNumber: PHONE, lastCustomerInteractionAt: new Date(NOW - storedElapsed) }),
    resolveLastInboundAt,
  });

  await tracker.setLastInboundAt(PHONE, { redis, now: NOW - 60 * SECOND });
  assert.equal((await select(2 * DAY)).remainingSeconds, 86340);
  await tracker.setLastInboundAt(PHONE, { redis, now: NOW - 2 * DAY });
  assert.equal((await select(30 * SECOND)).remainingSeconds, 86370);
});

test('selectDeliveryMode requires a template when the last inbound is unknown', async () => {
  const unknown = { mode: 'template_required', remainingSeconds: 0, lastInboundAt: null };
  const failing = { user: { findUnique: async () => { throw new Error('database offline'); } } };
  for (const [userId, prisma] of [
    ['missing', userPrisma(null)],
    ['u1', userPrisma({ id: 'u1', phoneNumber: PHONE, lastCustomerInteractionAt: null })],
    ['u1', failing],
    [null, failing],
  ]) {
    assert.deepEqual(await tracker.selectDeliveryMode(userId, NOW, { prisma, resolveLastInboundAt: noRedis }), unknown);
  }
});

test('selectDeliveryMode ignores a user row that belongs to a different number', async () => {
  const result = await tracker.selectDeliveryMode('u1', NOW, {
    phoneNumber: '+254700000000',
    prisma: userPrisma({ id: 'u1', phoneNumber: PHONE, lastCustomerInteractionAt: new Date(NOW) }),
    resolveLastInboundAt: noRedis,
  });
  assert.equal(result.mode, 'template_required');
});

// Durable notification types go through the outbox when sent free-form.
const dispatch = async (t, elapsedMs) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const posts = [];
  const rows = [];
  const result = await sendTextMessage(PHONE, 'You received 10 USDC.\nRef: abc', {
    messageTransport: 'meta',
    prisma: {
      ...userPrisma({ id: 'u1', phoneNumber: PHONE, lastCustomerInteractionAt: new Date(NOW - elapsedMs) }),
      notification: {
        create: async ({ data }) => { rows.push({ id: 'n1', ...data }); return rows.at(-1); },
        update: async ({ data }) => Object.assign(rows[0], data),
        updateMany: async ({ data }) => { rows[0].status = data.status; return { count: 1 }; },
      },
    },
    axiosImpl: {
      post: async (_url, payload) => { posts.push(payload); return { status: 200, data: { messages: [{ id: 'wamid.1' }] } }; },
    },
    notification: { userId: 'u1', type: 'deposit_received', referenceType: 'transaction', referenceId: 'tx1' },
    fallbackTemplateName: 'sendam_notification',
    fallbackTemplateLanguage: 'en',
    resolveLastInboundAt: noRedis,
  });
  return { posts, rows, result };
};

test('outbox dispatch at 23h59m59s is free-form, even with Redis down', async (t) => {
  const { posts, rows, result } = await dispatch(t, DAY - SECOND);
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.template, undefined);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].type, 'text');
  assert.equal(posts[0].text.body, 'You received 10 USDC.\nRef: abc');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'sent');
});

test('outbox dispatch at 24h00m00s sends only the approved template', async (t) => {
  const { posts, rows, result } = await dispatch(t, DAY);
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.template, 'sendam_notification');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].type, 'template');
  assert.equal(posts[0].text, undefined);
  assert.deepEqual(posts[0].template, {
    name: 'sendam_notification',
    language: { code: 'en' },
    components: [{ type: 'body', parameters: [{ type: 'text', text: 'You received 10 USDC. Ref: abc' }] }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'sent');
  assert.equal(rows[0].providerMessageId, 'wamid.1');
});

test('fallback template parameter has no newlines or tabs and is length-capped', () => {
  const { buildFallbackTemplateComponents } = require('../src/services/whatsapp.service');
  const [component] = buildFallbackTemplateComponents(`line one\n\tline     two ${'x'.repeat(2000)}`);
  const { text } = component.parameters[0];
  assert.equal(/[\n\t]| {5,}/.test(text), false);
  assert.ok(text.startsWith('line one line two'));
  assert.equal(text.length, 1000);
});

// ---- #1273: fallback template language --------------------------------------

// Sends outside the window through a fake Meta and returns what it was asked for.
const sendOutsideWindow = async ({ locale = 'fr', findUnique, ...options } = {}) => {
  const payloads = [];
  const reads = [];
  await sendTextMessage('+2348012345678', 'You received 10 USDC.', {
    messageTransport: 'meta',
    prisma: {
      ...simPrisma([]),
      user: {
        findUnique: findUnique || (async (args) => { reads.push(args); return { locale }; }),
      },
    },
    axiosImpl: {
      post: async (_url, payload) => { payloads.push(payload); return { data: { messages: [{ id: 'wamid.1' }] } }; },
    },
    notification: { userId: 'u1', type: 'deposit_received' },
    fallbackTemplateName: 'sendam_notification',
    fallbackTemplateLanguage: 'en',
    fallbackTemplateLocales: ['en', 'fr'],
    resolveLastInboundAt: async () => null,
    ...options,
  });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].type, 'template');
  return { code: payloads[0].template.language.code, reads };
};

test('a fr user gets the fr template when it is approved in fr, after one read', async () => {
  const { code, reads } = await sendOutsideWindow();
  assert.equal(code, 'fr');
  // The delivery-mode check reads the user too; only the language reads count.
  assert.deepEqual(reads.filter((read) => read.select.locale), [{ where: { id: 'u1' }, select: { locale: true } }]);
});

test('a user whose language is not approved, unknown or unset gets the default', async () => {
  assert.equal((await sendOutsideWindow({ fallbackTemplateLocales: ['en'] })).code, 'en');
  assert.equal((await sendOutsideWindow({ locale: 'es', fallbackTemplateLanguage: 'en_US' })).code, 'en_US');
  assert.equal((await sendOutsideWindow({ locale: 'xx', fallbackTemplateLocales: ['xx'] })).code, 'en');
  assert.equal((await sendOutsideWindow({ findUnique: async () => null })).code, 'en');
});

test('a send without a userId uses the default and reads nothing', async () => {
  const { code, reads } = await sendOutsideWindow({ notification: { type: 'deposit_received' } });
  assert.equal(code, 'en');
  assert.equal(reads.length, 0);
});

test('a locale passed by the caller skips the read', async () => {
  const payloads = [];
  const result = await sendTextMessage('+2348012345678', 'Hola', {
    messageTransport: 'meta',
    prisma: { ...simPrisma([]), user: { findUnique: async () => assert.fail('must not read the user') } },
    axiosImpl: { post: async (_url, payload) => { payloads.push(payload); return { data: {} }; } },
    notification: { userId: 'u1', type: 'deposit_received' },
    fallbackTemplateName: 'sendam_notification',
    fallbackTemplateLocales: ['es'],
    locale: 'es',
    resolveLastInboundAt: async () => null,
  });
  assert.equal(result.outcome, 'accepted');
  assert.equal(payloads[0].template.language.code, 'es');
});

test('a failed locale read still sends, in the default language', async () => {
  const { code } = await sendOutsideWindow({ findUnique: async () => { throw new Error('database down'); } });
  assert.equal(code, 'en');
});

test('an explicit template keeps the language its caller chose', async () => {
  const { code, reads } = await sendOutsideWindow({ templateName: 'other', templateLanguage: 'es' });
  assert.equal(code, 'es');
  assert.equal(reads.filter((read) => read.select.locale).length, 0);
});

test('sim mode stores the template language', async () => {
  const sent = [];
  await sendTextMessage('+2348012345678', 'Bonjour', {
    messageTransport: 'sim',
    prisma: { ...simPrisma(sent), user: { findUnique: async () => ({ locale: 'fr' }) } },
    notification: { userId: 'u1', type: 'deposit_received' },
    fallbackTemplateName: 'sendam_notification',
    fallbackTemplateLocales: ['en', 'fr'],
    resolveLastInboundAt: async () => null,
  });
  assert.equal(sent[0].text, '[Template: sendam_notification (fr)]');
});

test('WHATSAPP_FALLBACK_TEMPLATE_LOCALES is parsed, and defaults to the default language', () => {
  const file = require.resolve('../src/config/env');
  const cached = require.cache[file];
  const names = ['WHATSAPP_FALLBACK_TEMPLATE_LOCALES', 'WHATSAPP_FALLBACK_TEMPLATE_LANGUAGE'];
  const saved = names.map((name) => process.env[name]);
  const parse = (locales, language) => {
    // Set to empty rather than deleted, so a local .env cannot fill them in.
    process.env.WHATSAPP_FALLBACK_TEMPLATE_LOCALES = locales;
    process.env.WHATSAPP_FALLBACK_TEMPLATE_LANGUAGE = language;
    delete require.cache[file];
    return require(file).whatsapp.fallbackTemplateLocales;
  };
  try {
    assert.deepEqual(parse('', ''), ['en']);
    assert.deepEqual(parse(' en, FR ,,es', 'en'), ['en', 'fr', 'es']);
    assert.deepEqual(parse('', 'en_US'), ['en_us']);
  } finally {
    require.cache[file] = cached;
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
  }
});
