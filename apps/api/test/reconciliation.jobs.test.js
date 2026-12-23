// #1276: the sender hears how a pending payment ended.
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/sendam_test';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');

mock.method(require('../src/common/audit.service'), 'writeAuditLog', async () => {});
mock.method(require('../src/common/event.service'), 'appendEvent', async () => {});

const { reconcileTransactionCheckpoints } = require('../src/jobs/reconciliation.jobs');
const { sendTextMessage } = require('../src/services/whatsapp.service');
const { requiresDurableRecord } = require('../src/services/notificationOutbox.service');
const { t } = require('../src/i18n/messages');

const ID = 'cmpending1276';
const PHONE = '+2348012345678';
const KEY = `whatsapp:transaction:${ID}`;

const setup = ({ tx = {}, user = {} } = {}) => {
  const old = new Date(Date.now() - 30 * 60 * 1000);
  const row = {
    id: ID, userId: 'u1', type: 'send', status: 'pending', amount: '25', asset: 'USDC',
    txHash: 'hash_1', metadata: {}, createdAt: old, updatedAt: old, ...tx,
  };
  const owner = { id: 'u1', phoneNumber: PHONE, locale: 'en', messagingConsent: 'opted_in', anonymizedAt: null, ...user };
  const notifications = [];
  const simMessages = [];
  const prisma = {
    transaction: {
      findMany: async ({ where }) => (where.status.in.includes(row.status) ? [{ ...row, user: { wallets: [] } }] : []),
      findUnique: async () => ({ ...row }),
      updateMany: async ({ where, data }) => {
        if (!where.status.in.includes(row.status)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    user: { findUnique: async ({ where }) => (where.id === owner.id ? owner : null) },
    journalEntry: { findMany: async () => [] },
    notification: {
      create: async ({ data }) => {
        if (notifications.some((n) => n.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error('duplicate'), { code: 'P2002' });
        }
        const created = { id: `n${notifications.length + 1}`, ...data };
        notifications.push(created);
        return created;
      },
      findUnique: async ({ where }) => notifications.find((n) => n.idempotencyKey === where.idempotencyKey) || null,
      updateMany: async ({ where, data }) => {
        const found = notifications.find((n) => n.id === where.id && n.status === where.status);
        if (found) Object.assign(found, { status: data.status });
        return { count: found ? 1 : 0 };
      },
      update: async ({ where, data }) => Object.assign(notifications.find((n) => n.id === where.id), { status: data.status }),
    },
    simMessage: { create: async ({ data }) => { simMessages.push(data); return data; } },
  };
  return { prisma, row, notifications, simMessages };
};

const horizon = (result) => ({
  transactions: () => ({
    transaction: () => ({
      call: async () => {
        if (result === 'missing') throw Object.assign(new Error('not found'), { response: { status: 404 } });
        return { successful: result === 'success' };
      },
    }),
  }),
  ledgers: () => ({ order: () => ({ limit: () => ({ call: async () => ({ records: [{ closed_at: new Date().toISOString() }] }) }) }) }),
});

const run = async (ctx, result, notify) => {
  const sends = [];
  const outcome = await reconcileTransactionCheckpoints({
    prisma: ctx.prisma,
    horizonServer: horizon(result),
    notify: notify || (async (to, body, options) => { sends.push({ to, body, notification: options.notification }); }),
  });
  assert.equal(outcome.success, true, outcome.error);
  return sends;
};

test('a settled transaction sends exactly one message with the expected key', async () => {
  const ctx = setup();
  const sends = await run(ctx, 'success');
  sends.push(...await run(ctx, 'success'));

  assert.equal(ctx.row.status, 'success');
  assert.deepEqual(sends, [{
    to: PHONE,
    body: `Your payment of 25 USDC is confirmed. Receipt: ${ID}`,
    notification: {
      userId: 'u1', type: 'transaction_receipt', referenceType: 'transaction', referenceId: ID, idempotencyKey: `${KEY}:success`,
    },
  }]);
  assert.equal(requiresDurableRecord(sends[0].notification), true);
});

for (const [result, toState] of [['failed', 'failed'], ['missing', 'expired']]) {
  test(`a payment that ends ${toState} tells the sender the money is still in their wallet`, async () => {
    const ctx = setup();
    const [send, ...rest] = await run(ctx, result);

    assert.equal(ctx.row.status, toState);
    assert.equal(rest.length, 0);
    assert.match(send.body, /was not sent and is still in your SendAm wallet/);
    assert.match(send.body, /Reference: CMPENDIN$/);
    assert.equal(send.notification.type, 'payment_failed');
    assert.equal(send.notification.idempotencyKey, `${KEY}:${toState}`);
    assert.equal(requiresDurableRecord(send.notification), true);
  });
}

test('a payment failed without a hash does not claim the money is safe', async () => {
  const ctx = setup({ tx: { txHash: null } });
  const [send] = await run(ctx, 'missing');

  assert.equal(ctx.row.status, 'failed');
  assert.match(send.body, /couldn't confirm/);
  assert.doesNotMatch(send.body, /was not sent/);
});

for (const locale of ['fr', 'es']) {
  test(`the message is written in the sender's locale (${locale})`, async () => {
    const [send] = await run(setup({ user: { locale } }), 'missing');
    assert.equal(send.body, t('pending_payment_expired', { amount: '25 USDC', reference: 'CMPENDIN' }, locale));
    assert.notEqual(send.body, t('pending_payment_expired', { amount: '25 USDC', reference: 'CMPENDIN' }, 'en'));
  });
}

test('a sender who replied STOP still gets this transactional message', async () => {
  assert.equal((await run(setup({ user: { messagingConsent: 'opted_out' } }), 'success')).length, 1);
});

test('an anonymized sender is not messaged', async () => {
  const ctx = setup({ user: { anonymizedAt: new Date() } });
  assert.equal((await run(ctx, 'success')).length, 0);
  assert.equal(ctx.row.status, 'success');
});

for (const type of ['deposit', 'withdraw', 'refund']) {
  test(`a ${type} row is reconciled without a payment message`, async () => {
    const ctx = setup({ tx: { type } });
    assert.equal((await run(ctx, 'failed')).length, 0);
    assert.equal(ctx.row.status, 'failed');
  });
}

test('a failed send does not roll back the transition', async () => {
  const ctx = setup();
  let attempts = 0;
  await run(ctx, 'success', async () => { attempts += 1; throw new Error('Meta is down'); });

  assert.equal(attempts, 1);
  assert.equal(ctx.row.status, 'success');
});

test('through the real outbox: the pending receipt does not suppress the outcome, and the key blocks a repeat', async () => {
  const ctx = setup();
  const notify = (to, body, options) => sendTextMessage(to, body, {
    ...options, messageTransport: 'sim', resolveLastInboundAt: async () => new Date(),
  });
  await notify(PHONE, 'Payment pending.', {
    prisma: ctx.prisma,
    notification: { userId: 'u1', type: 'transaction_receipt', referenceType: 'transaction', referenceId: ID },
  });

  await run(ctx, 'success', notify);
  ctx.row.status = 'pending'; // force the same transition to happen again
  await run(ctx, 'success', notify);

  assert.equal(ctx.simMessages.length, 2);
  assert.match(ctx.simMessages[1].text, /is confirmed/);
  assert.deepEqual(ctx.notifications.map((n) => n.idempotencyKey), [`${KEY}:transaction_receipt`, `${KEY}:success`]);
});
