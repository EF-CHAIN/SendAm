const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/db';
// No Redis: the feed uses its in-process emitter, as in local dev.
delete process.env.REDIS_URL;
delete process.env.UPSTASH_REDIS_URL;

const WebSocket = require('ws');
const { attachAdminFeed, CLOSE } = require('../src/realtime/adminFeedServer');
const feed = require('../src/realtime/transactionFeed');
const { transitionPaymentState } = require('../src/payment/payment.transitions');

const TOKENS = {
  'good-token': { id: 'adm_1', permissions: ['admin.read'] },
  'no-read-token': { id: 'adm_2', permissions: ['kyc.review'] },
  'rotate-token': { id: 'adm_3', permissions: ['*'], mustChangePassword: true },
};
const verifyToken = async (token) => TOKENS[token] || null;

const FULL_PHONE = '+2348012345678';
const TRANSACTION = {
  id: 'tx_feed_1',
  userId: 'user_secret_id',
  status: 'processing',
  type: 'send',
  asset: 'USDC',
  amount: '25.50',
  createdAt: new Date('2026-12-20T10:00:00Z'),
  recipientPhoneNumber: FULL_PHONE,
  destination: 'GDESTINATIONSECRETADDRESS',
  txHash: 'deadbeef',
  metadata: { pin: '1234', riskScore: 12 },
};

let server;
let adminFeed;
let url;
const sockets = [];

before(async () => {
  server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  adminFeed = attachAdminFeed(server, { verifyToken, authTimeoutMs: 300 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${server.address().port}/ws`;
});

afterEach(() => {
  while (sockets.length) sockets.pop().terminate();
});

after(async () => {
  await adminFeed.close();
  await new Promise((resolve) => server.close(resolve));
});

/** Open a client and collect what it receives. */
const connect = () => new Promise((resolve, reject) => {
  const ws = new WebSocket(url);
  sockets.push(ws);
  const messages = [];
  const closed = new Promise((done) => ws.on('close', (code, reason) => done({ code, reason: reason.toString() })));
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  ws.on('open', () => resolve({ ws, messages, closed }));
  ws.on('error', reject);
});

const waitFor = async (predicate, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out waiting');
};

const authenticate = async (token = 'good-token') => {
  const client = await connect();
  client.ws.send(JSON.stringify({ type: 'auth', token }));
  await waitFor(() => client.messages.find((m) => m.type === 'auth_ok'));
  return client;
};

test('a bad token is closed as unauthorized and receives no events', async () => {
  const client = await connect();
  client.ws.send(JSON.stringify({ type: 'auth', token: 'forged' }));
  const { code } = await client.closed;
  assert.equal(code, CLOSE.UNAUTHORIZED);
  assert.deepEqual(client.messages, []);
});

test('a socket that never authenticates is closed after the auth timeout', async () => {
  const client = await connect();
  const started = Date.now();
  const { code } = await client.closed;
  assert.equal(code, CLOSE.AUTH_TIMEOUT);
  assert.ok(Date.now() - started >= 250);
});

test('the first message must be auth; anything else closes the socket', async () => {
  const client = await connect();
  client.ws.send(JSON.stringify({ type: 'subscribe' }));
  assert.equal((await client.closed).code, CLOSE.UNAUTHORIZED);
});

test('a token in the URL is ignored', async () => {
  const ws = new WebSocket(`${url}?token=good-token`);
  sockets.push(ws);
  const { code } = await new Promise((resolve) => ws.on('close', (c) => resolve({ code: c })));
  assert.equal(code, CLOSE.AUTH_TIMEOUT);
});

test('admins without admin.read, or with a pending password change, are refused', async () => {
  for (const token of ['no-read-token', 'rotate-token']) {
    const client = await connect();
    client.ws.send(JSON.stringify({ type: 'auth', token }));
    assert.equal((await client.closed).code, CLOSE.FORBIDDEN, token);
  }
});

test('a valid token receives published events with a masked phone and no secrets', async () => {
  const client = await authenticate();
  const outsider = await connect(); // connected but not authenticated

  await feed.publishTransactionEvent(feed.EVENT_TYPES.CREATED, TRANSACTION);

  const event = await waitFor(() => client.messages.find((m) => m.type === 'transaction_created'));
  assert.deepEqual(event.payload, {
    id: 'tx_feed_1',
    status: 'processing',
    type: 'send',
    asset: 'USDC',
    amount: '25.50',
    createdAt: '2026-12-20T10:00:00.000Z',
    recipientPhoneNumber: '+234****5678',
  });
  const raw = JSON.stringify(event);
  for (const secret of [FULL_PHONE, '8012345678', 'user_secret_id', 'GDESTINATION', 'deadbeef', '1234', 'riskScore']) {
    assert.ok(!raw.includes(secret), `payload leaks ${secret}`);
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(outsider.messages, [], 'unauthenticated sockets get nothing');
});

test('the heartbeat is answered so the client does not reconnect', async () => {
  const client = await authenticate();
  client.ws.send(JSON.stringify({ type: 'ping' }));
  await waitFor(() => client.messages.find((m) => m.type === 'pong'));
});

test('a committed status change is published: success as transaction_settled', async () => {
  const client = await authenticate();
  let row = { ...TRANSACTION };
  const db = {
    transaction: {
      findUnique: async () => ({ ...row }),
      updateMany: async ({ data }) => { row = { ...row, ...data }; return { count: 1 }; },
    },
  };

  await transitionPaymentState({ db, transactionId: row.id, fromState: 'processing', toState: 'pending' });
  await transitionPaymentState({ db, transactionId: row.id, fromState: 'pending', toState: 'success' });

  const updated = await waitFor(() => client.messages.find((m) => m.type === 'transaction'));
  assert.equal(updated.payload.status, 'pending');
  const settled = await waitFor(() => client.messages.find((m) => m.type === 'transaction_settled'));
  assert.equal(settled.payload.status, 'success');
  assert.equal(settled.payload.recipientPhoneNumber, '+234****5678');
});

test('a failed transition publishes nothing', async () => {
  const client = await authenticate();
  const db = {
    transaction: {
      findUnique: async () => ({ ...TRANSACTION }),
      updateMany: async () => ({ count: 0 }),
    },
  };
  await assert.rejects(
    transitionPaymentState({ db, transactionId: TRANSACTION.id, fromState: 'processing', toState: 'pending' }),
    /Compare-and-set failed/,
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(client.messages.filter((m) => m.type !== 'auth_ok'), []);
});

test('with Redis, events cross processes over pub/sub', async () => {
  // A minimal in-memory Redis: publish on one client reaches subscribers made
  // with duplicate(), the way the API and the worker share a Redis server.
  const broker = new EventEmitter();
  const makeClient = () => {
    const client = new EventEmitter();
    client.publish = async (channel, message) => { broker.emit('publish', channel, message); return 1; };
    client.duplicate = () => {
      const sub = new EventEmitter();
      const relay = (channel, message) => sub.emit('message', channel, message);
      sub.subscribe = async (channel) => { sub.channel = channel; broker.on('publish', relay); };
      sub.unsubscribe = async () => { broker.off('publish', relay); };
      sub.disconnect = () => {};
      return sub;
    };
    return client;
  };
  const apiRedis = makeClient();
  const workerRedis = makeClient();

  const redisServer = http.createServer();
  const redisFeed = attachAdminFeed(redisServer, {
    verifyToken,
    subscribe: (listener) => feed.subscribeToTransactionEvents(listener, { redis: apiRedis }),
  });
  await new Promise((resolve) => redisServer.listen(0, '127.0.0.1', resolve));
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${redisServer.address().port}/ws`);
    sockets.push(ws);
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'auth', token: 'good-token' }));
    await waitFor(() => messages.find((m) => m.type === 'auth_ok'));

    // Published by "the worker", received by the API's socket.
    await feed.publishTransactionEvent(
      feed.EVENT_TYPES.SETTLED,
      { ...TRANSACTION, status: 'success' },
      { redis: workerRedis },
    );
    const event = await waitFor(() => messages.find((m) => m.type === 'transaction_settled'));
    assert.equal(event.payload.id, 'tx_feed_1');
  } finally {
    await redisFeed.close();
    await new Promise((resolve) => redisServer.close(resolve));
  }
});

test('publishing never throws, even when Redis rejects', async () => {
  const brokenRedis = { publish: async () => { throw new Error('READONLY'); } };
  await feed.publishTransactionEvent(feed.EVENT_TYPES.CREATED, TRANSACTION, { redis: brokenRedis });
  await feed.publishTransactionEvent(feed.EVENT_TYPES.CREATED, null);
});
