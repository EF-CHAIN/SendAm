process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { sendTextMessage } = require('../src/services/whatsapp.service');
const { pollWallet, processDepositOutbox } = require('../src/jobs/deposits.jobs');
const { processReceiptJob } = require('../src/jobs/generateReceipt.job');

const makeOutboxPrisma = () => {
  const notifications = new Map();
  let seq = 0;

  return {
    notifications,
    notification: {
      async create({ data }) {
        if (data.idempotencyKey) {
          for (const row of notifications.values()) {
            if (row.idempotencyKey === data.idempotencyKey) {
              const conflict = new Error('Unique constraint failed');
              conflict.code = 'P2002';
              throw conflict;
            }
          }
        }
        seq += 1;
        const row = { id: `n_${seq}`, sendAttempts: 0, claimedAt: null, ...data };
        notifications.set(row.id, row);
        return row;
      },
      async findUnique({ where }) {
        for (const row of notifications.values()) {
          if (where.idempotencyKey && row.idempotencyKey === where.idempotencyKey) return row;
          if (where.id && row.id === where.id) return row;
        }
        return null;
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const row of notifications.values()) {
          if (where.id && row.id !== where.id) continue;
          if (where.status && typeof where.status === 'string' && row.status !== where.status) continue;
          for (const [key, value] of Object.entries(data)) {
            row[key] = value && value.increment ? (row[key] || 0) + value.increment : value;
          }
          count += 1;
        }
        return { count };
      },
      async update({ where, data }) {
        const row = notifications.get(where.id);
        if (!row) throw new Error('not found');
        for (const [key, value] of Object.entries(data)) {
          if (value === undefined) continue;
          row[key] = value;
        }
        return row;
      },
    },
  };
};

const makeTrackedNotify = (db) => {
  const sentBodies = [];
  let msgSeq = 0;
  const axiosImpl = {
    async post(_url, payload) {
      msgSeq += 1;
      sentBodies.push({ to: payload.to, body: payload.text.body });
      return { status: 200, data: { messages: [{ id: `wamid.test.${msgSeq}` }] } };
    },
  };

  const notify = (to, body, opts = {}) =>
    sendTextMessage(to, body, {
      ...opts,
      prisma: db,
      axiosImpl,
      messageTransport: 'meta',
      fallbackTemplateName: null,
    });

  return { notify, sentBodies };
};

describe('Notification outbox idempotency (#1271)', () => {
  test('two deposits to the same wallet both send, while retrying the same deposit does not duplicate', async () => {
    const db = makeOutboxPrisma();
    const { notify, sentBodies } = makeTrackedNotify(db);

    const wallet = {
      id: 'w1',
      userId: 'u1',
      publicKey: 'GPUBLICKEY123',
      phoneNumber: '+2348000000001',
      paymentCursor: '100',
    };

    const outboxStore = new Map();
    let updatedCursor = '100';

    const fakeHorizon = {
      payments: () => ({
        forAccount: () => ({
          order: () => ({
            limit: () => ({
              cursor: () => ({
                call: async () => ({
                  records: [
                    {
                      id: 'op_1',
                      paging_token: '101',
                      type: 'payment',
                      to: 'GPUBLICKEY123',
                      amount: '25.0000000',
                      asset_type: 'native',
                    },
                    {
                      id: 'op_2',
                      paging_token: '102',
                      type: 'payment',
                      to: 'GPUBLICKEY123',
                      amount: '40.0000000',
                      asset_type: 'native',
                    },
                  ],
                }),
              }),
            }),
          }),
        }),
      }),
    };

    const fakePrisma = {
      wallet: {
        update: async (args) => {
          updatedCursor = args.data.paymentCursor;
        },
        findUnique: async () => ({ paymentCursor: updatedCursor }),
      },
      depositOutboxRecord: {
        upsert: async (args) => {
          if (!outboxStore.has(args.where.stellarPaymentId)) {
            outboxStore.set(args.where.stellarPaymentId, {
              id: `ob_${args.where.stellarPaymentId}`,
              attempts: 0,
              ...args.create,
            });
          }
        },
        findUnique: async (args) => outboxStore.get(args.where.stellarPaymentId) || null,
        updateMany: async (args) => {
          const item = outboxStore.get(args.where.stellarPaymentId);
          if (item) Object.assign(item, args.data);
          return { count: item ? 1 : 0 };
        },
        findMany: async () => [outboxStore.get('101')],
        update: async (args) => {
          for (const item of outboxStore.values()) {
            if (item.id === args.where.id) {
              Object.assign(item, args.data);
              return item;
            }
          }
          return null;
        },
      },
      $transaction: async (fn) => fn(fakePrisma),
    };

    await pollWallet(wallet, {
      horizon: fakeHorizon,
      prismaClient: fakePrisma,
      notify,
      fetchRate: async () => 1500,
    });

    assert.equal(sentBodies.length, 2, 'both deposits to the same wallet must be delivered');
    assert.equal(db.notifications.size, 2);

    const keys = Array.from(db.notifications.values()).map((row) => row.idempotencyKey);
    assert.deepEqual(keys, [
      'whatsapp:deposit:101:deposit_received',
      'whatsapp:deposit:102:deposit_received',
    ]);

    // Retrying the first deposit via processDepositOutbox reuses its key and does not send again.
    outboxStore.get('101').status = 'pending';
    await processDepositOutbox({ prismaClient: fakePrisma, notify, maxAttempts: 5 });
    assert.equal(sentBodies.length, 2, 'retrying an already-sent deposit must not send a duplicate');
  });

  test('processDepositOutbox uses unverified_asset_received key when record.trusted is false', async () => {
    const db = makeOutboxPrisma();
    const { notify, sentBodies } = makeTrackedNotify(db);

    const fakePrisma = {
      depositOutboxRecord: {
        findMany: async () => [
          {
            id: 'ob_unverified',
            stellarPaymentId: '205',
            walletId: 'w1',
            userId: 'u1',
            phoneNumber: '+2348000000001',
            trusted: false,
            message: 'Unverified asset deposit notice',
            status: 'pending',
            attempts: 0,
          },
        ],
        update: async () => ({}),
      },
    };

    await processDepositOutbox({ prismaClient: fakePrisma, notify, maxAttempts: 5 });

    assert.equal(sentBodies.length, 1);
    const [row] = Array.from(db.notifications.values());
    assert.equal(row.type, 'unverified_asset_received');
    assert.equal(row.idempotencyKey, 'whatsapp:deposit:205:unverified_asset_received');
  });

  test('text and PDF receipts for one transaction both send, and a retried text receipt does not send twice', async () => {
    const db = makeOutboxPrisma();
    const { notify, sentBodies } = makeTrackedNotify(db);

    const tx = {
      id: 'tx_42',
      userId: 'u1',
      amount: '15',
      asset: 'USDC',
      status: 'success',
      txHash: 'abcdef1234567890',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      destination: 'GDEST1234567890ABCDEFGH',
      user: { phoneNumber: '+2348012345678' },
    };

    const textNotification = {
      userId: tx.userId,
      type: 'transaction_receipt',
      referenceType: 'transaction',
      referenceId: tx.id,
    };

    const firstText = await notify(tx.user.phoneNumber, 'Sent 15 USDC', {
      notification: textNotification,
    });
    assert.equal(firstText?.outcome, 'accepted');

    await processReceiptJob(
      { data: { transactionId: tx.id } },
      {
        db: { transaction: { findUnique: async () => tx } },
        bucket: 'receipts-test',
        upload: async () => {},
        presign: async () => 'https://s3.example/tx_42.pdf',
        sendMessage: notify,
      },
    );

    const retriedText = await notify(tx.user.phoneNumber, 'Sent 15 USDC', {
      notification: textNotification,
    });

    assert.equal(retriedText, null, 'retried text receipt must be suppressed by the durable outbox');
    assert.equal(sentBodies.length, 2, 'text receipt and PDF receipt must both send');
    assert.equal(db.notifications.size, 2);

    const types = Array.from(db.notifications.values()).map((row) => row.type);
    assert.deepEqual(types, ['transaction_receipt', 'transaction_receipt_pdf']);
  });
});
