const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const {
  CLAIM_EXPIRED_REASON,
  buildClaimRefundNotice,
  buildClaimReminder,
  claimPendingSend,
  sendClaimRefundNotices,
  sendClaimReminders,
  startClaimNotificationScheduler,
} = require('../src/whatsapp/pendingClaim');

// Stand-ins for @prisma/client's Json-null sentinels — the claim logic only
// threads them through, so symbols are enough to assert placement.
const Prisma = { DbNull: Symbol('DbNull'), AnyNull: Symbol('AnyNull') };

const stubPrisma = (counts) => {
  const calls = [];
  return {
    calls,
    user: {
      updateMany: async (args) => {
        calls.push(args);
        return { count: counts.shift() ?? 0 };
      },
    },
  };
};

test('claims with an atomic compare-and-clear: AnyNull filter, DbNull write', async () => {
  const prisma = stubPrisma([1]);
  const won = await claimPendingSend({ prisma, Prisma, userId: 'u_1' });

  assert.equal(won, true);
  assert.equal(prisma.calls.length, 1);
  assert.deepEqual(prisma.calls[0], {
    where: { id: 'u_1', NOT: { pendingSend: { equals: Prisma.AnyNull } } },
    data: { pendingSend: Prisma.DbNull },
  });
});

test('returns false when no pending send existed to claim', async () => {
  const prisma = stubPrisma([0]);
  assert.equal(await claimPendingSend({ prisma, Prisma, userId: 'u_1' }), false);
});

test('double-confirm race: two concurrent claimers, exactly one winner', async () => {
  // The database grants the row to exactly one UPDATE; the stub models that
  // by returning count 1 to the first caller and 0 to the second.
  const prisma = stubPrisma([1, 0]);

  const [first, second] = await Promise.all([
    claimPendingSend({ prisma, Prisma, userId: 'u_1' }),
    claimPendingSend({ prisma, Prisma, userId: 'u_1' }),
  ]);

  assert.deepEqual([first, second].sort(), [false, true]);
  assert.equal(prisma.calls.length, 2);
});

// ---- #1120: unclaimed transfer reminders and refund notices ------------------

const NOW = new Date('2026-12-21T10:00:00Z');
const HOUR = 60 * 60 * 1000;
const inHours = (hours) => new Date(NOW.getTime() + hours * HOUR);
const SENDER = '+254700000001';
const RECIPIENT = '+2348012345678';

const matches = (row, where) => Object.entries(where).every(([field, condition]) => {
  const value = row[field];
  if (condition === null || typeof condition !== 'object') return (value ?? null) === condition;
  return Object.entries(condition).every(([op, operand]) => {
    if (op === 'path') return true;
    if (op === 'equals') return condition.path.reduce((node, key) => node?.[key], value) === operand;
    if (op === 'not') return (value ?? null) !== operand;
    if (op === 'in') return operand.includes(value);
    if (value == null) return false;
    if (op === 'gt') return value > operand;
    if (op === 'lte') return value <= operand;
    throw new Error(`Unsupported filter: ${op}`);
  });
});

const claimDb = (rows, users = []) => ({
  rows,
  transaction: {
    findMany: async ({ where, take }) => rows.filter((row) => matches(row, where)).slice(0, take).map((row) => ({ ...row })),
    updateMany: async ({ where, data }) => {
      const found = rows.filter((row) => matches(row, where));
      found.forEach((row) => Object.assign(row, data));
      return { count: found.length };
    },
  },
  user: { findUnique: async ({ where }) => users.find((user) => user.phoneNumber === where.phoneNumber) || null },
});

const transfer = (overrides = {}) => ({
  id: 'tx_1',
  userId: 'sender',
  user: { phoneNumber: SENDER, locale: 'en' },
  recipientPhoneNumber: RECIPIENT,
  amount: '10',
  asset: 'USDC',
  status: 'success',
  metadata: {},
  claimExpiresAt: inHours(24),
  claimedAt: null,
  claimReminderSentAt: null,
  claimRefundNoticeSentAt: null,
  ...overrides,
});
const refunded = (overrides = {}) => transfer({
  status: 'reversed',
  metadata: { reversalReason: CLAIM_EXPIRED_REASON },
  claimExpiresAt: inHours(-1),
  ...overrides,
});

const outboxOf = () => {
  const sent = [];
  return { sent, notify: async (to, text, options) => { sent.push({ to, text, ...options.notification }); } };
};

test('a reminder is due from exactly 24h before expiry until expiry', async () => {
  for (const [name, expiresAt, due] of [
    ['1s too early', new Date(inHours(24).getTime() + 1000), 0],
    ['exactly 24h left', inHours(24), 1],
    ['1h left', inHours(1), 1],
    ['expiring now', NOW, 0],
    ['already expired', inHours(-1), 0],
  ]) {
    const { sent, notify } = outboxOf();
    await sendClaimReminders({ prisma: claimDb([transfer({ claimExpiresAt: expiresAt })]), notify, now: NOW });
    assert.equal(sent.length, due, name);
  }
});

test('only funds still waiting for a recipient get a reminder', async () => {
  const { sent, notify } = outboxOf();
  const rows = [
    transfer({ id: 'direct', claimExpiresAt: null }),
    transfer({ id: 'claimed', claimedAt: inHours(-2) }),
    transfer({ id: 'no-phone', recipientPhoneNumber: null }),
    ...['failed', 'cancelled', 'reversed', 'processing'].map((status) => transfer({ id: status, status })),
  ];
  assert.equal(await sendClaimReminders({ prisma: claimDb(rows), notify, now: NOW }), 0);
  assert.deepEqual(sent, []);
});

test('the reminder goes to the recipient once, across sweeps and concurrent workers', async () => {
  const { sent, notify } = outboxOf();
  const db = claimDb([transfer()]);
  await Promise.all([
    sendClaimReminders({ prisma: db, notify, now: NOW }),
    sendClaimReminders({ prisma: db, notify, now: NOW }),
  ]);
  await sendClaimReminders({ prisma: db, notify, now: inHours(1) });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, RECIPIENT);
  assert.equal(sent[0].type, 'claim_reminder');
  assert.equal(sent[0].referenceId, 'tx_1');
  assert.equal(sent[0].userId, null, 'the recipient may have no account');
  assert.equal(db.rows[0].claimReminderSentAt, NOW);
});

test('a claim that lands after the sweep read the row stops the reminder', async () => {
  const { sent, notify } = outboxOf();
  const db = claimDb([transfer()]);
  const { findMany } = db.transaction;
  db.transaction.findMany = async (args) => {
    const found = await findMany(args);
    db.rows[0].claimedAt = NOW;
    return found;
  };
  await sendClaimReminders({ prisma: db, notify, now: NOW });
  assert.deepEqual(sent, []);
  assert.equal(db.rows[0].claimReminderSentAt, null);
});

test('a failed send is not repeated and does not stop other reminders', async () => {
  const sent = [];
  const db = claimDb([transfer({ id: 'bad' }), transfer({ id: 'good' })]);
  const notify = async (_to, _text, { notification }) => {
    sent.push(notification.referenceId);
    if (notification.referenceId === 'bad') throw new Error('lost response');
  };
  assert.equal(await sendClaimReminders({ prisma: db, notify, now: NOW }), 1);
  await sendClaimReminders({ prisma: db, notify, now: NOW });
  assert.deepEqual(sent, ['bad', 'good']);
});

test('a failed recipient lookup leaves the reminder for the next sweep', async () => {
  const { sent, notify } = outboxOf();
  const db = claimDb([transfer()], [{ id: 'r1', phoneNumber: RECIPIENT, locale: 'fr' }]);
  const { findUnique } = db.user;
  db.user.findUnique = async () => { throw new Error('database offline'); };
  await sendClaimReminders({ prisma: db, notify, now: NOW });
  assert.deepEqual(sent, []);

  db.user.findUnique = findUnique;
  await sendClaimReminders({ prisma: db, notify, now: NOW });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].userId, 'r1');
  assert.equal(sent[0].text, buildClaimReminder(db.rows[0], 'fr'));
});

test('the sender gets one refund notice, only after an expired claim was refunded', async () => {
  const { sent, notify } = outboxOf();
  const db = claimDb([
    refunded(),
    transfer({ id: 'expired-not-refunded', claimExpiresAt: inHours(-1) }),
    refunded({ id: 'other-reversal', metadata: { reversalReason: 'op_no_destination' } }),
    refunded({ id: 'claimed', claimedAt: inHours(-2) }),
    refunded({ id: 'direct', claimExpiresAt: null }),
  ]);
  await Promise.all([
    sendClaimRefundNotices({ prisma: db, notify, now: NOW }),
    sendClaimRefundNotices({ prisma: db, notify, now: NOW }),
  ]);
  await sendClaimRefundNotices({ prisma: db, notify, now: inHours(1) });

  assert.deepEqual(sent, [{
    to: SENDER,
    text: buildClaimRefundNotice(db.rows[0], SENDER, 'en'),
    userId: 'sender',
    type: 'claim_refunded',
    referenceType: 'transaction',
    referenceId: 'tx_1',
  }]);
  assert.equal(db.rows[0].claimRefundNoticeSentAt, NOW);
});

test('messages show the amount and a local deadline, without full phone numbers', () => {
  const row = transfer({ claimExpiresAt: new Date('2026-12-22T10:00:00Z') });
  const spaces = (text) => text.replace(/\s/g, ' ');

  assert.equal(
    spaces(buildClaimReminder(row, 'en')),
    '10 USDC sent to you on SendAm is waiting to be claimed. Claim it by Dec 22, 2026, 11:00 AM GMT+1, or it will be returned to the sender. Reply "help" if you need help.'
  );
  assert.equal(
    spaces(buildClaimRefundNotice(row, SENDER, 'en')),
    'Your payment of 10 USDC to the number ending in 5678 was not claimed by Dec 22, 2026, 01:00 PM GMT+3. The money has been returned to your SendAm balance.'
  );
  for (const locale of ['en', 'fr', 'es']) {
    for (const text of [buildClaimReminder(row, locale), buildClaimRefundNotice(row, SENDER, locale)]) {
      assert.match(text, /10.USDC/);
      assert.doesNotMatch(text, /\{\w+\}|\d{7,}/);
    }
  }
});

test('the scheduler runs both sweeps, survives a failing one, and does not overlap', async () => {
  const { sent, notify } = outboxOf();
  const db = claimDb([refunded({ claimExpiresAt: new Date(Date.now() - HOUR) })]);
  const { findMany } = db.transaction;
  let queries = 0;
  db.transaction.findMany = async (args) => {
    queries += 1;
    if ('claimReminderSentAt' in args.where) throw new Error('database offline');
    return findMany(args);
  };
  const scheduler = startClaimNotificationScheduler({ prisma: db, notify, intervalMs: HOUR });
  try {
    await Promise.all([scheduler.tick(), scheduler.tick()]);
  } finally {
    scheduler.stop();
  }
  assert.equal(queries, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'claim_refunded');
});
