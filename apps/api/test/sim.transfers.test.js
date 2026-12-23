const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

// GET /api/sim/transfers/:phone (#1278): the latest real transfers for a phone,
// so chat-sim can show a transfer's status instead of simulated timers. The
// router runs behind the real chat-sim gate; Prisma and the assistant pipeline
// are stubbed.
const inject = (relative, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relative}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const USER = { id: 'u_sim', phoneNumber: '+2348000000201' };
const queries = [];
let transactions = [];
inject('common/prisma', {
  user: {
    findUnique: async (args) => {
      queries.push(['user', args]);
      return args.where.phoneNumber === USER.phoneNumber ? { id: USER.id } : null;
    },
  },
  transaction: {
    findMany: async (args) => {
      queries.push(['transaction', args]);
      return transactions.filter((tx) => tx.userId === args.where.userId).slice(0, args.take);
    },
  },
});
inject('whatsapp/assistant.service', { processMessage: async () => {} });

const simRoutes = require('../src/routes/sim.routes');
const errorHandler = require('../src/middlewares/errorHandler');

const loadChatSimGate = (env) => {
  const saved = { ENABLE_CHAT_SIM: process.env.ENABLE_CHAT_SIM, NODE_ENV: process.env.NODE_ENV };
  delete require.cache[require.resolve('../src/middlewares/requireChatSimEnabled')];
  delete require.cache[require.resolve('../src/config/env')];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return require('../src/middlewares/requireChatSimEnabled');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const withServer = async (env, run) => {
  const app = express();
  app.use(express.json());
  app.use('/api/sim', loadChatSimGate(env), simRoutes);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

const getTransfers = (base, phone) => fetch(`${base}/api/sim/transfers/${encodeURIComponent(phone)}`);

beforeEach(() => {
  queries.length = 0;
  transactions = [
    {
      id: 'tx_2', userId: USER.id, amount: '10', asset: 'USDC', status: 'success',
      txHash: 'a'.repeat(64), explorerUrl: `https://stellar.expert/explorer/testnet/tx/${'a'.repeat(64)}`,
      createdAt: new Date('2026-12-22T10:05:00Z'), updatedAt: new Date('2026-12-22T10:05:30Z'),
    },
    {
      id: 'tx_1', userId: USER.id, amount: '5', asset: 'XLM', status: 'pending',
      txHash: null, explorerUrl: null,
      createdAt: new Date('2026-12-22T10:00:00Z'), updatedAt: new Date('2026-12-22T10:00:00Z'),
    },
  ];
});

test('flag enabled: a known phone gets its latest transfers with receipt id, status and explorer link', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'true' }, async (base) => {
    const res = await getTransfers(base, USER.phoneNumber);
    assert.equal(res.status, 200);
    const { transfers } = await res.json();
    assert.deepEqual(transfers, [
      {
        id: 'tx_2', receiptId: 'SDA-tx_2', amount: '10', asset: 'USDC', status: 'success',
        txHash: 'a'.repeat(64), explorerUrl: `https://stellar.expert/explorer/testnet/tx/${'a'.repeat(64)}`,
        createdAt: '2026-12-22T10:05:00.000Z', updatedAt: '2026-12-22T10:05:30.000Z',
      },
      {
        id: 'tx_1', receiptId: 'SDA-tx_1', amount: '5', asset: 'XLM', status: 'pending',
        txHash: null, explorerUrl: null,
        createdAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z',
      },
    ]);
  });
  const [, txQuery] = queries.find(([model]) => model === 'transaction');
  assert.deepEqual(txQuery.where, { userId: USER.id });
  assert.deepEqual(txQuery.orderBy, { createdAt: 'desc' });
  assert.equal(txQuery.take, 10);
  // Only the fields the simulator shows are read: no metadata, destination or user data.
  assert.deepEqual(Object.keys(txQuery.select).sort(),
    ['amount', 'asset', 'createdAt', 'explorerUrl', 'id', 'status', 'txHash', 'updatedAt']);
});

test('flag enabled: the phone is canonicalized before the lookup', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'true' }, async (base) => {
    const res = await getTransfers(base, '2348000000201');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).transfers.length, 2);
  });
});

test('flag enabled: an unknown phone gets an empty list, not an error', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'true' }, async (base) => {
    const res = await getTransfers(base, '+2348000000999');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { transfers: [] });
  });
  assert.equal(queries.filter(([model]) => model === 'transaction').length, 0);
});

test('flag enabled: an invalid phone is rejected', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'true' }, async (base) => {
    const res = await getTransfers(base, '123');
    assert.equal(res.status, 400);
  });
  assert.equal(queries.length, 0);
});

test('flag disabled: the transfers route returns 404 and reads nothing', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'false' }, async (base) => {
    const res = await getTransfers(base, USER.phoneNumber);
    assert.equal(res.status, 404);
  });
  assert.equal(queries.length, 0);
});
