// #1272: the post-PIN reply and history use plain words, not internal statuses.
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');

const stub = (request, exports) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const CREATED_AT = new Date('2026-08-26T12:00:00.000Z');
const ADDRESS = 'GCFUBXHMSAG6SQ64VDW24EATZ6VSCCDGAN57X2HGBUXLUUPUC4XR5S6Z';
const PHONE = '+2348000001272';

let status;
stub('../src/payment/payment.orchestrator', {
  executePayment: async (args) => ({
    transaction: {
      id: 'cm4x1272', type: 'send', status, amount: args.amount, asset: args.asset,
      destination: args.destination, recipientPhoneNumber: args.recipientPhoneNumber,
      createdAt: CREATED_AT, metadata: { fee: '0.5' },
    },
    // The orchestrator returns the raw id here; it must not reach the customer.
    receipt: { transactionId: 'cm4x1272' },
  }),
});
stub('../src/compliance/pin.service', { verifyPin: (pin) => pin === '1234' });

const { processMessage } = require('../src/whatsapp/assistant.service');
const fsm = require('../src/whatsapp/conversationFsm');

beforeEach(() => fsm._resetMemoryStores());

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const WORDS = {
  processing: ['on its way', 'en cours'],
  pending: ['on its way', 'en cours'],
  success: ['sent', 'envoyé'],
  failed: ['failed, not sent', 'échoué, non envoyé'],
  expired: ['expired, not sent', 'expiré, non envoyé'],
  reversed: ['refunded to your balance', 'remboursé sur votre solde'],
};

const say = async (text, { locale = 'en', pending = null, transactions = [] } = {}) => {
  const now = Date.now();
  const user = {
    id: 'u_1272', phoneNumber: PHONE, locale, pinHash: 'hash', supportUnrecognizedCount: 0,
    pendingSend: pending && {
      step: 'AWAITING_PIN', destination: ADDRESS, amount: '5', asset: 'USDC',
      requestedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString(), ...pending,
    },
  };
  const apply = (data) => {
    Object.assign(user, data);
    if (data.pendingSend === Prisma.DbNull) user.pendingSend = null;
  };
  const prisma = {
    user: {
      findUnique: async () => ({ ...user }),
      update: async ({ data }) => { apply(data); return { ...user }; },
      updateMany: async ({ data }) => { apply(data); return { count: 1 }; },
    },
    transaction: { findMany: async () => transactions },
  };
  const replies = [];
  await processMessage(PHONE, 'Ada', text, { prisma, notify: async (_to, body) => { replies.push(body); } });
  return replies.at(-1);
};

for (const [value, [en, fr]] of Object.entries(WORDS)) {
  for (const [locale, words, first] of [
    ['en', en, `Payment ${en}. Receipt: SDA-cm4x1272`],
    ['fr', fr, `Paiement ${fr}. Reçu : SDA-cm4x1272`],
  ]) {
    test(`post-PIN reply for ${value} in ${locale}`, async () => {
      status = value;
      const reply = await say('1234', { locale, pending: { alias: 'ada' } });
      assert.equal(reply.split('\n')[0], first);
      assert.equal(reply.match(/cm4x1272/g).length, reply.match(/SDA-cm4x1272/g).length, 'only the SDA- id is shown');
      assert.doesNotMatch(reply, ISO_TIMESTAMP);
      if (!words.startsWith(value)) assert.ok(!reply.includes(value));
    });

    test(`history for ${value} in ${locale}`, async () => {
      const reply = await say('history', {
        locale, transactions: [{ type: 'send', status: value, amount: '5', asset: 'USDC', createdAt: CREATED_AT }],
      });
      assert.equal(reply, `${locale === 'en' ? 'Payment' : 'Paiement'}: 5 USDC - ${words}`);
    });
  }
}

test('history names each transaction type', async () => {
  const row = { status: 'success', amount: '5', asset: 'USDC' };
  const reply = await say('history', {
    transactions: ['withdrawal', 'withdraw', 'deposit', 'refund'].map((type) => ({ ...row, type })),
  });
  assert.deepEqual(reply.split('\n'), [
    'Withdrawal: 5 USDC - paid out',
    'Withdrawal: 5 USDC - paid out',
    'Deposit: 5 USDC - received',
    'Refund: 5 USDC - received',
  ]);
});

test('the reply shows a contact by name and masks a typed number or address', async () => {
  status = 'pending';
  const recipient = async (pending) => (await say('1234', { pending })).match(/\*Recipient:\* (.+)/)[1];

  assert.equal(await recipient({ alias: 'ada', recipientPhoneNumber: '+2348012345678' }), 'ada');
  assert.equal(await recipient({ alias: '+2348012345678', recipientPhoneNumber: '+2348012345678' }), '+234******5678');
  assert.match(await recipient({ alias: ADDRESS }), /^GCFU\*+5S6Z$/);
});

test('the reply time is in the sender\'s time zone', async () => {
  status = 'pending';
  assert.match(await say('1234', { pending: { alias: 'ada' } }), /\*Time:\* Aug 26, 2026, 01:00\sPM GMT\+1/);
});
