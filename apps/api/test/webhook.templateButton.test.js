const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// #1259: a tap on a template quick-reply button arrives as
// { type: 'button', button: { payload, text } } and must reach the assistant
// like any other button reply, as its payload text.

const injectMock = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const enqueued = [];
const processed = new Map();

injectMock('services/whatsapp.service', { sendTextMessage: async () => {}, recordDeliveryStatus: async () => {} });
injectMock('services/agent/replies', { replies: { rateLimited: () => 'slow down' } });
injectMock('services/rateLimit.service', { consume: async () => ({ totalHits: 1 }) });
injectMock('config/env', { rateLimit: { botMax: 20, botWindowMs: 60000 } });
injectMock('utils/logger', { info: () => {}, warn: () => {}, error: () => {} });
injectMock('queues/queue.service', {
  enqueue: async (queueName, jobName, data, options) => {
    enqueued.push({ queueName, jobName, data, options });
    return { id: options?.jobId };
  },
});
injectMock('common/prisma', {
  processedMessage: {
    create: async ({ data }) => {
      if (processed.has(data.messageId)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      }
      processed.set(data.messageId, { ...data });
      return data;
    },
    findUnique: async ({ where }) => processed.get(where.messageId) || null,
    updateMany: async ({ where, data }) => {
      const row = processed.get(where.messageId);
      if (!row || (where.status && row.status !== where.status)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  },
});

const { handleIncomingMessage } = require('../src/controllers/webhook.controller');

const makeRes = () => ({
  statusCode: null,
  body: null,
  headersSent: false,
  status(code) { this.statusCode = code; return this; },
  send(body) { this.body = body; this.headersSent = true; return this; },
});

const templateButtonBatch = (button, id = 'wamid.template.button.1') => ({
  object: 'whatsapp_business_account',
  entry: [{
    id: 'WABA_ID',
    changes: [{
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        contacts: [{ profile: { name: 'Ada' }, wa_id: '2348000000000' }],
        messages: [{
          id,
          from: '2348000000000',
          timestamp: '1700000000',
          context: { from: '15550000000', id: 'wamid.outbound.template' },
          type: 'button',
          button,
        }],
      },
    }],
  }],
});

test('a template quick-reply button is enqueued once with its payload as text and the batch returns 200', async () => {
  enqueued.length = 0;
  const body = templateButtonBatch({ payload: 'CHECK_BALANCE', text: 'Check balance' });

  const res = makeRes();
  await handleIncomingMessage({ body }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body, 'EVENT_RECEIVED');
  assert.equal(enqueued.length, 1);
  const [job] = enqueued;
  assert.equal(job.queueName, 'whatsapp-inbound');
  assert.equal(job.data.text, 'CHECK_BALANCE');
  assert.equal(job.data.messageType, 'button');
  assert.equal(job.data.whatsappMessageId, 'wamid.template.button.1');
  assert.equal(job.data.whatsappName, 'Ada');
  assert.deepEqual(job.data.interactive, {
    type: 'template_button',
    id: 'CHECK_BALANCE',
    title: 'Check balance',
    payload: 'CHECK_BALANCE',
  });
  assert.equal(job.options.jobId, 'wamid.template.button.1');
  assert.equal(processed.get('wamid.template.button.1').status, 'queued');

  // Meta redelivers the same event: it is acknowledged, not queued again.
  const retryRes = makeRes();
  await handleIncomingMessage({ body: templateButtonBatch({ payload: 'CHECK_BALANCE', text: 'Check balance' }) }, retryRes);
  assert.equal(retryRes.statusCode, 200);
  assert.equal(enqueued.length, 1, 'still enqueued exactly once');
});

test('a template button without a payload is forwarded as its text', async () => {
  enqueued.length = 0;
  const res = makeRes();
  await handleIncomingMessage({ body: templateButtonBatch({ text: 'Stop' }, 'wamid.template.button.2') }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].data.text, 'Stop');
});

test('a malformed template button is dropped as invalid without failing the batch', async () => {
  enqueued.length = 0;
  const res = makeRes();
  await handleIncomingMessage({ body: templateButtonBatch({ payload: 42 }, 'wamid.template.button.3') }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(enqueued.length, 0);
  assert.equal(processed.has('wamid.template.button.3'), false);
});
