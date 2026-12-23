const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

// whatsapp.service loads the config, which needs a key
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const createSimController = require('../src/controllers/sim.controller');
const { sendTextMessage } = require('../src/services/whatsapp.service');
const createFakeSimMessageStore = require('./mocks/simMessageStore');

// Fake pipeline standing in for assistant.service's real processMessage —
// keeps this test offline (no Prisma/DATABASE_URL) while still exercising
// the controller's request handling, reply capture, and storage.
const fakePipeline = async (phoneNumber, name, text, { notify }) => {
  const normalized = String(text || '').trim().toLowerCase();
  if (normalized === 'balance') {
    await notify(phoneNumber, 'Your SendAm balances:\nstellar: 10');
    return;
  }
  await notify(phoneNumber, `echo: ${text}`);
};

const buildApp = ({ processMessage = fakePipeline, store = createFakeSimMessageStore() } = {}) => {
  const controller = createSimController({ processMessage, store });
  const app = express();
  app.use(express.json());
  app.post('/api/sim/message', controller.handleMessage);
  app.get('/api/sim/messages/:phone', controller.listMessages);
  app.use((err, req, res, _next) => res.status(500).json({ error: err.message }));
  return app;
};

const withServer = async (app, run) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

test('POST /api/sim/message runs the pipeline, returns replies and writes both directions to the store', async () => {
  const store = createFakeSimMessageStore();
  await withServer(buildApp({ store }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '+2348000000001', text: 'balance' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.replies, ['Your SendAm balances:\nstellar: 10']);
  });
  assert.deepEqual(
    store.rows.map(({ phoneNumber, direction, text }) => ({ phoneNumber, direction, text })),
    [
      { phoneNumber: '+2348000000001', direction: 'in', text: 'balance' },
      { phoneNumber: '+2348000000001', direction: 'out', text: 'Your SendAm balances:\nstellar: 10' },
    ],
  );
});

test('POST /api/sim/message rejects invalid phone numbers and stores nothing', async () => {
  const store = createFakeSimMessageStore();
  await withServer(buildApp({ store }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '123', text: 'hi' }),
    });
    assert.equal(res.status, 400);

    const listRes = await fetch(`${baseUrl}/api/sim/messages/123`);
    const listBody = await listRes.json();
    // The phone itself is invalid, so listing it 400s too — nothing to see.
    assert.equal(listRes.status, 400);
    assert.equal(listBody.messages, undefined);
  });
  assert.deepEqual(store.rows, []);
});

test('POST /api/sim/message rejects missing text', async () => {
  await withServer(buildApp(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '+2348000000001' }),
    });
    assert.equal(res.status, 400);
  });
});

test('GET /api/sim/messages/:phone returns the full ordered conversation with stable ids', async () => {
  const store = createFakeSimMessageStore();
  const app = buildApp({ store });
  await withServer(app, async (baseUrl) => {
    const phoneNumber = '+2348000000002';
    await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber, text: 'hello' }),
    });
    await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber, text: 'balance' }),
    });

    const res = await fetch(`${baseUrl}/api/sim/messages/${encodeURIComponent(phoneNumber)}`);
    assert.equal(res.status, 200);
    const { messages } = await res.json();

    assert.deepEqual(
      messages.map((m) => [m.direction, m.text]),
      [
        ['in', 'hello'],
        ['out', 'echo: hello'],
        ['in', 'balance'],
        ['out', 'Your SendAm balances:\nstellar: 10'],
      ]
    );
    assert.deepEqual(messages.map((m) => m.id), store.rows.map((row) => row.id));
    assert.deepEqual(Object.keys(messages[0]).sort(), ['createdAt', 'direction', 'id', 'text']);
  });
});

test('GET /api/sim/messages/:phone?since= narrows to strictly-newer messages', async () => {
  const store = createFakeSimMessageStore();
  const app = buildApp({ store });
  await withServer(app, async (baseUrl) => {
    const phoneNumber = '+2348000000003';
    await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber, text: 'hello' }),
    });

    // The cursor the simulator sends: createdAt of the newest message it has.
    const midpoint = store.rows.at(-1).createdAt.toISOString();

    await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber, text: 'balance' }),
    });

    const res = await fetch(`${baseUrl}/api/sim/messages/${encodeURIComponent(phoneNumber)}?since=${encodeURIComponent(midpoint)}`);
    const { messages } = await res.json();

    assert.deepEqual(
      messages.map((m) => m.text),
      ['balance', 'Your SendAm balances:\nstellar: 10']
    );
  });
});

test('GET /api/sim/messages/:phone rejects a malformed since value', async () => {
  await withServer(buildApp(), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/sim/messages/+2348000000004?since=not-a-date`);
    assert.equal(res.status, 400);
  });
});

test('POST /api/sim/message returns interactive payloads in messages and stores them', async () => {
  const sampleInteractive = {
    type: 'list',
    body: { text: 'Pick a contact' },
    action: {
      button: 'Choose',
      sections: [{ rows: [{ id: 'contact:abc:1', title: 'Alice', description: '...1234' }] }],
    },
  };
  const interactivePipeline = async (phoneNumber, _name, _text, { notify }) => {
    await notify(phoneNumber, 'Pick a contact:\n1. Alice', { interactive: sampleInteractive });
  };

  await withServer(buildApp({ processMessage: interactivePipeline }), async (baseUrl) => {
    const phoneNumber = '+2348000000005';
    const res = await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber, text: 'send 10 usdc to alice' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.replies, ['Pick a contact:\n1. Alice']);
    assert.deepEqual(body.messages, [
      { text: 'Pick a contact:\n1. Alice', interactive: sampleInteractive },
    ]);

    const listRes = await fetch(`${baseUrl}/api/sim/messages/${encodeURIComponent(phoneNumber)}`);
    const { messages } = await listRes.json();
    assert.deepEqual(messages[1].interactive, sampleInteractive);
  });
});

test('POST /api/sim/message forwards interactiveReplyId to pipeline while storing display text', async () => {
  let receivedText = null;
  const capturePipeline = async (phoneNumber, _name, text, { notify }) => {
    receivedText = text;
    await notify(phoneNumber, `selected: ${text}`);
  };

  await withServer(buildApp({ processMessage: capturePipeline }), async (baseUrl) => {
    const phoneNumber = '+2348000000006';
    const res = await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        phoneNumber,
        text: 'Alice',
        interactiveReplyId: 'contact:abc:1',
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(receivedText, 'contact:abc:1');
    const body = await res.json();
    assert.deepEqual(body.replies, ['selected: contact:abc:1']);

    const listRes = await fetch(`${baseUrl}/api/sim/messages/${encodeURIComponent(phoneNumber)}`);
    const { messages } = await listRes.json();
    assert.equal(messages[0].text, 'Alice');
  });
});

test('a message written by the sim transport outside a request is returned by GET', async () => {
  const store = createFakeSimMessageStore();
  const phoneNumber = '+2348000000005';

  const sent = await sendTextMessage(phoneNumber, 'Deposit received: 5 XLM', {
    messageTransport: 'sim',
    prisma: store.prisma,
    axiosImpl: { post: async () => assert.fail('the sim transport must not call Meta') },
  });
  assert.equal(sent.outcome, 'accepted');

  await withServer(buildApp({ store }), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/sim/messages/${encodeURIComponent(phoneNumber)}`);
    const { messages } = await res.json();
    assert.deepEqual(messages, [{
      id: sent.data.id,
      direction: 'out',
      text: 'Deposit received: 5 XLM',
      createdAt: sent.data.createdAt.toISOString(),
    }]);
  });
});

test('store failures reach the error handler on both endpoints', async () => {
  const fail = async () => { throw new Error('database unavailable'); };
  const store = { appendMessage: fail, listMessages: fail, listMessagesSince: fail };

  await withServer(buildApp({ store }), async (baseUrl) => {
    const post = await fetch(`${baseUrl}/api/sim/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '+2348000000006', text: 'hi' }),
    });
    assert.equal(post.status, 500);

    const list = await fetch(`${baseUrl}/api/sim/messages/+2348000000006`);
    assert.equal(list.status, 500);
  });
});
