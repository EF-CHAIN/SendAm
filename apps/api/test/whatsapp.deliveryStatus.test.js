const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Set keys to prevent startup validateEnv issues when config is loaded
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'b'.repeat(64);
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'testpassword123';
process.env.NODE_ENV = process.env.NODE_ENV || 'development';

// ---------------------------------------------------------------------------
// Module stubs, installed before anything under src/ is loaded, so the real
// registered `whatsapp-outbound-retry` processor can be run end-to-end with no
// database, Redis or Meta account (#1261). Tests above the processor section
// pass their own prisma explicitly and never touch these.
// ---------------------------------------------------------------------------
const stubModule = (absPath, exports) => {
  require.cache[absPath] = { id: absPath, filename: absPath, loaded: true, exports };
};
const srcPath = (rel) => path.resolve(__dirname, '../src', `${rel}.js`);

const stubState = {
  prisma: null,
  processors: new Map(),
  enqueued: [],
  axiosCalls: [],
  axiosResponse: () => ({ data: { messages: [{ id: 'wamid.resend.1' }] } }),
  lastInboundAt: new Date(),
};

// Delegates to whichever fake prisma the current test installed.
stubModule(srcPath('common/prisma'), new Proxy({}, {
  get: (_target, prop) => (stubState.prisma ? stubState.prisma[prop] : undefined),
}));
stubModule(srcPath('queues/queue.service'), {
  registerProcessor: (name, processor) => {
    stubState.processors.set(name, processor);
    return { name };
  },
  enqueue: async (queueName, jobName, data, options) => {
    stubState.enqueued.push({ queueName, jobName, data, options });
    return { id: options?.jobId || `job_${stubState.enqueued.length}` };
  },
});
stubModule(srcPath('services/whatsappWindowTracker'), {
  ...require('../src/services/whatsappWindowTracker'),
  CONVERSATION_WINDOW_MS: 24 * 60 * 60 * 1000,
  isWithinConversationWindow: (at) => Boolean(at) && Date.now() - new Date(at).getTime() < 24 * 60 * 60 * 1000,
  resolveLastInboundAt: async () => stubState.lastInboundAt,
  setLastInboundAt: async () => {},
});
// Only Meta's HTTP post is replaced; other modules still get the real axios.
const axios = require(require.resolve('axios', { paths: [path.resolve(__dirname, '../src/services')] }));
axios.post = async (url, payload) => {
  stubState.axiosCalls.push({ url, payload });
  return stubState.axiosResponse(payload);
};

const {
  recordDeliveryStatus,
  classifyWhatsappFailure,
  OUTBOUND_RETRY_REASON,
} = require('../src/services/whatsapp.service');

// ---------------------------------------------------------------------------
// Fake prisma: enough of `whatsappStatusEvent` + `notification` to exercise
// recordDeliveryStatus's idempotency, ordering, and retry-enqueue behaviour
// without a real database.
// ---------------------------------------------------------------------------
const makeFakePrisma = (notifications = []) => {
  const events = new Set();
  const byId = new Map(notifications.map((n) => [n.id, { ...n }]));
  let nextId = 1;

  const matches = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value);

  return {
    _byId: byId,
    _rows: () => [...byId.values()],
    whatsappStatusEvent: {
      create: async ({ data }) => {
        const key = `${data.providerMessageId}|${data.status}|${data.statusTimestamp.toISOString()}`;
        if (events.has(key)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        events.add(key);
        return data;
      },
    },
    notification: {
      findFirst: async ({ where }) => {
        for (const n of byId.values()) {
          if (n.providerMessageId === where.providerMessageId) return { ...n };
        }
        return null;
      },
      findUnique: async ({ where }) => {
        if (where.id) return byId.has(where.id) ? { ...byId.get(where.id) } : null;
        for (const n of byId.values()) {
          if (where.idempotencyKey && n.idempotencyKey === where.idempotencyKey) return { ...n };
        }
        return null;
      },
      create: async ({ data }) => {
        if (data.idempotencyKey) {
          for (const n of byId.values()) {
            if (n.idempotencyKey === data.idempotencyKey) {
              throw Object.assign(new Error('Unique constraint failed on idempotencyKey'), { code: 'P2002' });
            }
          }
        }
        const row = { id: `notif_new_${nextId++}`, retryable: false, retryCount: 0, sendAttempts: 0, ...data };
        byId.set(row.id, row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const n of byId.values()) {
          if (!matches(n, where)) continue;
          for (const [key, value] of Object.entries(data)) {
            n[key] = value && typeof value === 'object' && 'increment' in value
              ? (n[key] || 0) + value.increment
              : value;
          }
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }) => {
        const existing = byId.get(where.id);
        if (!existing) throw new Error(`Notification ${where.id} not found`);
        for (const [key, value] of Object.entries(data)) {
          if (value !== undefined) existing[key] = value;
        }
        return { ...existing };
      },
    },
  };
};

const baseNotification = (overrides = {}) => ({
  id: 'notif_1',
  userId: 'user_1',
  channel: 'whatsapp',
  type: 'transaction_receipt',
  recipient: '+12345',
  body: 'Payment success. Receipt: tx_1',
  status: 'sent',
  providerMessageId: 'wamid.001',
  referenceType: 'transaction',
  referenceId: 'tx_1',
  retryable: false,
  retryCount: 0,
  lastStatusAt: new Date('2026-08-21T10:00:00.000Z'),
  ...overrides,
});

const statusEntry = (overrides = {}) => ({
  id: 'wamid.001',
  status: 'delivered',
  timestamp: String(Math.floor(new Date('2026-08-21T10:01:00.000Z').getTime() / 1000)),
  recipient_id: '+12345',
  ...overrides,
});

test('records a valid status and advances the matching notification', async () => {
  const prisma = makeFakePrisma([baseNotification()]);
  const result = await recordDeliveryStatus(statusEntry(), { prisma });

  assert.equal(result.result, 'recorded');
  assert.equal(prisma._byId.get('notif_1').status, 'delivered');
  assert.ok(prisma._byId.get('notif_1').deliveredAt);
});

test('malformed payloads (missing id/status/timestamp) are ignored, not thrown', async () => {
  const prisma = makeFakePrisma([baseNotification()]);

  const r1 = await recordDeliveryStatus({ status: 'delivered', timestamp: '123' }, { prisma });
  const r2 = await recordDeliveryStatus({ id: 'wamid.001', timestamp: '123' }, { prisma });
  const r3 = await recordDeliveryStatus({ id: 'wamid.001', status: 'bogus', timestamp: '123' }, { prisma });

  assert.equal(r1.result, 'malformed');
  assert.equal(r2.result, 'malformed');
  assert.equal(r3.result, 'malformed');
  assert.equal(prisma._byId.get('notif_1').status, 'sent', 'malformed entries never touch the notification');
});

test('an exact duplicate status callback is a no-op (idempotent)', async () => {
  const prisma = makeFakePrisma([baseNotification()]);
  const entry = statusEntry();

  const first = await recordDeliveryStatus(entry, { prisma });
  assert.equal(first.result, 'recorded');

  const second = await recordDeliveryStatus({ ...entry }, { prisma });
  assert.equal(second.result, 'duplicate');
  // Still just the one advance from the first call.
  assert.equal(prisma._byId.get('notif_1').status, 'delivered');
});

test('a status with no matching notification is recorded as unmatched, not an error', async () => {
  const prisma = makeFakePrisma([]);
  const result = await recordDeliveryStatus(statusEntry({ id: 'wamid.unknown' }), { prisma });
  assert.equal(result.result, 'unmatched');
});

test('an out-of-order callback (older timestamp, lower-rank status) does not regress the notification', async () => {
  const prisma = makeFakePrisma([baseNotification({
    status: 'delivered',
    lastStatusAt: new Date('2026-08-21T10:05:00.000Z'),
  })]);

  // A "sent" event that arrives late, after "delivered" was already recorded.
  const result = await recordDeliveryStatus(statusEntry({
    status: 'sent',
    timestamp: String(Math.floor(new Date('2026-08-21T10:01:00.000Z').getTime() / 1000)),
  }), { prisma });

  assert.equal(result.result, 'out_of_order');
  assert.equal(prisma._byId.get('notif_1').status, 'delivered', 'status is not regressed to sent');
});

test('a notification already terminally failed ignores any later callback', async () => {
  const prisma = makeFakePrisma([baseNotification({ status: 'failed' })]);
  const result = await recordDeliveryStatus(statusEntry({ status: 'read' }), { prisma });

  assert.equal(result.result, 'terminal_ignored');
  assert.equal(prisma._byId.get('notif_1').status, 'failed');
});

test('classifyWhatsappFailure: known transient codes are retryable, known permanent and unknown codes are not', () => {
  assert.equal(classifyWhatsappFailure('131026').retryable, true);
  assert.equal(classifyWhatsappFailure('131047').retryable, false);
  assert.equal(classifyWhatsappFailure('999999').retryable, false);
  assert.equal(classifyWhatsappFailure(undefined).retryable, false);
});

test('a retryable failed callback on a referenced (transaction) notification enqueues a bounded retry', async () => {
  const prisma = makeFakePrisma([baseNotification({ referenceType: 'transaction', retryCount: 0 })]);
  const enqueued = [];
  const enqueueImpl = async (queueName, jobName, data, options) => {
    enqueued.push({ queueName, jobName, data, options });
  };

  const result = await recordDeliveryStatus(statusEntry({
    status: 'failed',
    errors: [{ code: 131026, title: 'Undeliverable', message: 'temporary failure' }],
  }), { prisma, enqueueImpl });

  assert.equal(result.result, 'recorded');
  assert.equal(result.retried, true);
  const notif = prisma._byId.get('notif_1');
  assert.equal(notif.status, 'failed');
  assert.equal(notif.retryable, true);
  assert.equal(notif.retryCount, 1);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].queueName, 'whatsapp-outbound-retry');
  assert.deepEqual(enqueued[0].data, {
    notificationId: 'notif_1',
    to: '+12345',
    body: 'Payment success. Receipt: tx_1',
    attempts: 1,
    reason: OUTBOUND_RETRY_REASON.DELIVERY_STATUS,
  });
  assert.equal(enqueued[0].options.jobId, 'whatsapp-retry-notif_1-1');
});

test('a non-retryable failed callback (permanent error code) does not enqueue a retry', async () => {
  const prisma = makeFakePrisma([baseNotification({ referenceType: 'transaction' })]);
  const enqueued = [];
  const enqueueImpl = async (...args) => enqueued.push(args);

  const result = await recordDeliveryStatus(statusEntry({
    status: 'failed',
    errors: [{ code: 131047, title: 'Re-engagement message', message: 'outside window' }],
  }), { prisma, enqueueImpl });

  assert.equal(result.retried, false);
  assert.equal(enqueued.length, 0);
  assert.equal(prisma._byId.get('notif_1').retryable, false);
});

test('a retryable failure without a domain reference (referenceType null) does not enqueue a retry', async () => {
  const prisma = makeFakePrisma([baseNotification({ referenceType: null, referenceId: null })]);
  const enqueued = [];
  const enqueueImpl = async (...args) => enqueued.push(args);

  const result = await recordDeliveryStatus(statusEntry({
    status: 'failed',
    errors: [{ code: 131026 }],
  }), { prisma, enqueueImpl });

  assert.equal(result.retried, false);
  assert.equal(enqueued.length, 0);
});

test('retries are bounded: a notification already at the retry cap is not retried again', async () => {
  const prisma = makeFakePrisma([baseNotification({ referenceType: 'transaction', retryCount: 2 })]);
  const enqueued = [];
  const enqueueImpl = async (...args) => enqueued.push(args);

  const result = await recordDeliveryStatus(statusEntry({
    status: 'failed',
    errors: [{ code: 131026 }],
  }), { prisma, enqueueImpl });

  assert.equal(result.retried, false);
  assert.equal(enqueued.length, 0);
  assert.equal(prisma._byId.get('notif_1').retryCount, 2, 'retry count is not incremented past the cap');
});

// ---------------------------------------------------------------------------
// The registered `whatsapp-outbound-retry` processor, fed the exact payload
// recordDeliveryStatus enqueues (#1261).
// ---------------------------------------------------------------------------
const { registerWhatsAppJobs } = require('../src/jobs/whatsapp.jobs');

const getRetryProcessor = () => {
  if (!stubState.processors.has('whatsapp-outbound-retry')) registerWhatsAppJobs();
  const processor = stubState.processors.get('whatsapp-outbound-retry');
  assert.equal(typeof processor, 'function', 'whatsapp-outbound-retry processor is registered');
  return processor;
};

const enqueueStatusRetry = async (prisma, notificationOverrides = {}) => {
  stubState.enqueued.length = 0;
  const result = await recordDeliveryStatus(statusEntry({
    status: 'failed',
    errors: [{ code: 131026, title: 'Undeliverable', message: 'temporary failure' }],
  }), { prisma });
  assert.equal(result.retried, true);
  assert.equal(stubState.enqueued.length, 1);
  const [job] = stubState.enqueued;
  return { id: job.options.jobId, name: job.jobName, data: job.data, ...notificationOverrides };
};

const resetProcessorState = (notifications) => {
  const prisma = makeFakePrisma(notifications);
  stubState.prisma = prisma;
  stubState.axiosCalls.length = 0;
  stubState.lastInboundAt = new Date();
  stubState.axiosResponse = () => ({ data: { messages: [{ id: 'wamid.resend.1' }] } });
  return prisma;
};

test('processor: a status-triggered retry sends exactly one fresh copy linked to the original', async () => {
  const prisma = resetProcessorState([baseNotification()]);
  const job = await enqueueStatusRetry(prisma);
  const processor = getRetryProcessor();

  const result = await processor(job);

  assert.equal(stubState.axiosCalls.length, 1, 'exactly one provider call');
  assert.equal(stubState.axiosCalls[0].payload.to, '+12345');
  assert.equal(stubState.axiosCalls[0].payload.text.body, 'Payment success. Receipt: tx_1');
  assert.equal(result.status, 'sent');

  const original = prisma._byId.get('notif_1');
  assert.equal(original.status, 'failed', 'the original row keeps its failed status');

  const copy = prisma._byId.get(result.resendNotificationId);
  assert.ok(copy, 'a new notification row was written');
  assert.notEqual(copy.id, 'notif_1');
  assert.equal(copy.status, 'sent');
  assert.equal(copy.providerMessageId, 'wamid.resend.1');
  assert.equal(copy.referenceType, 'transaction');
  assert.equal(copy.referenceId, 'tx_1');
  assert.equal(copy.type, 'transaction_receipt');
  assert.equal(copy.userId, 'user_1');
  assert.equal(copy.retryCount, 1, 'the copy carries the retry count so MAX_OUTBOUND_RETRIES still bounds it');
  assert.equal(copy.idempotencyKey, 'whatsapp:resend:notif_1:1');
});

test('processor: a second delivery of the same job (same jobId) does not send twice', async () => {
  const prisma = resetProcessorState([baseNotification()]);
  const job = await enqueueStatusRetry(prisma);
  const processor = getRetryProcessor();

  const first = await processor(job);
  const second = await processor({ ...job, data: { ...job.data } });

  assert.equal(first.status, 'sent');
  assert.equal(second.status, 'duplicate');
  assert.equal(stubState.axiosCalls.length, 1, 'still exactly one provider call');
  assert.equal(prisma._rows().length, 2, 'only one copy row exists');
});

test('processor: a redelivery after the first attempt crashed mid-send does not resend', async () => {
  const prisma = resetProcessorState([baseNotification()]);
  const job = await enqueueStatusRetry(prisma);
  const processor = getRetryProcessor();

  stubState.axiosResponse = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  const first = await processor(job);
  assert.equal(first.status, 'unknown');
  const callsAfterFirst = stubState.axiosCalls.length;

  stubState.axiosResponse = () => ({ data: { messages: [{ id: 'wamid.resend.2' }] } });
  const second = await processor(job);

  assert.equal(second.status, 'duplicate', 'an unknown outcome is never blindly resent');
  assert.equal(stubState.axiosCalls.length, callsAfterFirst);
});

test('processor: a closed 24h window with no fallback template refuses the resend instead of sending', async () => {
  const prisma = resetProcessorState([baseNotification()]);
  const job = await enqueueStatusRetry(prisma);
  stubState.lastInboundAt = new Date(Date.now() - 25 * 60 * 60 * 1000);

  const result = await getRetryProcessor()(job);

  assert.equal(result.status, 'failed');
  assert.equal(stubState.axiosCalls.length, 0, 'no provider call outside the window');
  assert.equal(prisma._byId.get(result.resendNotificationId).status, 'failed');
});

test('processor: a closed 24h window uses the configured fallback template', async () => {
  const config = require('../src/config/env');
  const previous = { ...config.whatsapp };
  Object.assign(config.whatsapp, { fallbackTemplateName: 'sendam_update', fallbackTemplateLocales: ['en', 'fr'] });
  try {
    const prisma = resetProcessorState([baseNotification({ userId: 'u_fr' })]);
    prisma.user = { findUnique: async ({ where }) => (where.id === 'u_fr' ? { locale: 'fr' } : null) };
    const job = await enqueueStatusRetry(prisma);
    stubState.lastInboundAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    stubState.axiosResponse = () => ({ data: { messages: [{ id: 'wamid.template.1' }] } });

    const result = await getRetryProcessor()(job);

    assert.equal(result.status, 'sent');
    assert.equal(stubState.axiosCalls.length, 1);
    assert.equal(stubState.axiosCalls[0].payload.type, 'template');
    assert.equal(stubState.axiosCalls[0].payload.template.name, 'sendam_update');
    assert.equal(stubState.axiosCalls[0].payload.template.language.code, 'fr', 'a resend keeps the customer\'s language');
    assert.equal(prisma._byId.get(result.resendNotificationId).providerMessageId, 'wamid.template.1');
    assert.equal(prisma._rows().length, 2, 'the template path does not write an extra row');
  } finally {
    Object.assign(config.whatsapp, { fallbackTemplateLocales: undefined }, previous);
  }
});

test('processor: a resend is skipped when the original is no longer a retryable failure or is past the cap', async () => {
  const processor = getRetryProcessor();
  const payload = (id) => ({
    id: `whatsapp-retry-${id}`,
    data: { notificationId: id, to: '+12345', body: 'x', attempts: 1, reason: OUTBOUND_RETRY_REASON.DELIVERY_STATUS },
  });

  resetProcessorState([
    baseNotification({ id: 'n_not_failed', status: 'delivered', retryable: true, retryCount: 1 }),
    baseNotification({ id: 'n_not_retryable', status: 'failed', retryable: false, retryCount: 1 }),
    baseNotification({ id: 'n_over_cap', status: 'failed', retryable: true, retryCount: 3 }),
  ]);

  assert.equal((await processor(payload('n_not_failed'))).status, 'skipped');
  assert.equal((await processor(payload('n_not_retryable'))).status, 'skipped');
  assert.equal((await processor(payload('n_over_cap'))).status, 'skipped');
  assert.equal((await processor(payload('n_missing'))).status, 'missing');
  assert.equal(stubState.axiosCalls.length, 0);
});

test('processor: a failed status on the resent copy is retried again only up to MAX_OUTBOUND_RETRIES', async () => {
  const prisma = resetProcessorState([baseNotification()]);
  const processor = getRetryProcessor();

  const first = await processor(await enqueueStatusRetry(prisma));
  const copy1 = prisma._byId.get(first.resendNotificationId);
  assert.equal(copy1.retryCount, 1);

  // Meta reports the copy failed transiently too.
  stubState.enqueued.length = 0;
  const r2 = await recordDeliveryStatus(statusEntry({
    id: copy1.providerMessageId,
    status: 'failed',
    timestamp: String(Math.floor(Date.now() / 1000) + 60),
    errors: [{ code: 131026 }],
  }), { prisma });
  assert.equal(r2.retried, true);
  stubState.axiosResponse = () => ({ data: { messages: [{ id: 'wamid.resend.2' }] } });
  const second = await processor({ id: stubState.enqueued[0].options.jobId, data: stubState.enqueued[0].data });
  const copy2 = prisma._byId.get(second.resendNotificationId);
  assert.equal(copy2.retryCount, 2);

  // And the second copy fails: the cap stops the chain.
  stubState.enqueued.length = 0;
  const r3 = await recordDeliveryStatus(statusEntry({
    id: copy2.providerMessageId,
    status: 'failed',
    timestamp: String(Math.floor(Date.now() / 1000) + 120),
    errors: [{ code: 131026 }],
  }), { prisma });
  assert.equal(r3.retried, false);
  assert.equal(stubState.enqueued.length, 0);
  assert.equal(stubState.axiosCalls.length, 2, 'one provider call per allowed retry');
});

test('processor: a send_failure payload still re-delivers the queued row', async () => {
  const prisma = resetProcessorState([{
    id: 'n_queued', status: 'queued', recipient: '+12345', body: 'hello', metadata: {},
  }]);
  stubState.axiosResponse = () => ({ data: { messages: [{ id: 'wamid.retry.1' }] } });

  const result = await getRetryProcessor()({
    id: 'job_send_failure',
    data: { notificationId: 'n_queued', to: '+12345', body: 'hello', attempts: 1, reason: OUTBOUND_RETRY_REASON.SEND_FAILURE },
  });

  assert.equal(result.status, 'sent');
  assert.equal(stubState.axiosCalls.length, 1);
  assert.equal(prisma._byId.get('n_queued').status, 'sent');
});

test('processor: a payload without notificationId is rejected without sending', async () => {
  resetProcessorState([]);
  const result = await getRetryProcessor()({ id: 'job_bad', data: { originalNotificationId: 'notif_1' } });
  assert.equal(result.status, 'invalid');
  assert.equal(stubState.axiosCalls.length, 0);
});
