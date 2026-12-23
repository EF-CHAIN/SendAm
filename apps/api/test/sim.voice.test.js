// #1281: chat-sim voice notes run through the API voice pipeline.
// processVoiceTranscript is the post-transcription half of processVoiceMessage,
// and POST /api/sim/voice feeds a simulator transcript into it.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/db';

const inject = (relative, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relative}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

// In-memory Prisma fake shared by the route tests (the unit tests inject their own).
const db = { users: new Map(), commands: [] };
const fakePrisma = {
  user: {
    findUnique: async ({ where }) => db.users.get(where.phoneNumber) || null,
    create: async ({ data }) => {
      const user = { id: `u_${db.users.size + 1}`, locale: 'en', ...data };
      db.users.set(data.phoneNumber, user);
      return user;
    },
  },
  voiceCommand: {
    create: async ({ data }) => {
      const record = { id: `vc_${db.commands.length + 1}`, ...data };
      db.commands.push(record);
      return record;
    },
    update: async ({ where, data }) => {
      const record = db.commands.find((c) => c.id === where.id);
      Object.assign(record, data);
      return record;
    },
  },
};

const pipelineCalls = [];
inject('common/prisma', fakePrisma);
inject('services/simMessage.service', require('./mocks/simMessageStore')());
inject('services/whatsapp.service', {
  sendTextMessage: async () => { throw new Error('the simulator must not send through WhatsApp'); },
  sendInteractiveMessage: async () => ({ outcome: 'accepted' }),
});
inject('voice/speakerVerification', {
  verifyVoiceCommand: async () => { throw new Error('speaker verification must be skipped'); },
  enrollVoiceProfile: async () => { throw new Error('enrollment must be skipped'); },
});
inject('voice/whisperFallback.service', {
  DEFAULT_MIN_CONFIDENCE: 0.6,
  transcribeVoiceWithFallback: async () => { throw new Error('transcription must be skipped'); },
  transcribeWithWhisper: async () => '',
});
inject('whatsapp/assistant.service', {
  processMessage: async (phoneNumber, name, text, options) => {
    pipelineCalls.push({ phoneNumber, name, text });
    await options.notify(phoneNumber, `echo: ${text}`);
  },
});

const {
  LOW_CONFIDENCE_RETRY_PROMPT,
  processVoiceTranscript,
  processSimVoiceNote,
} = require('../src/voice/voice.service');
const { t } = require('../src/i18n/messages');
const simRoutes = require('../src/routes/sim.routes');
const errorHandler = require('../src/middlewares/errorHandler');

const PHONE = '+2348000000201';

const makeDeps = () => {
  const updates = [];
  const calls = [];
  return {
    updates,
    calls,
    deps: {
      prisma: { voiceCommand: { update: async ({ where, data }) => { updates.push({ id: where.id, ...data }); } } },
      processMessage: async (...args) => { calls.push(args); },
    },
  };
};

beforeEach(() => {
  db.users.clear();
  db.commands.length = 0;
  pipelineCalls.length = 0;
});

test('processVoiceTranscript: a payment intent is read back and handed to the pipeline', async () => {
  const { updates, calls, deps } = makeDeps();
  const sent = [];
  const notify = async (to, text) => { sent.push({ to, text }); };

  const result = await processVoiceTranscript({
    phoneNumber: PHONE,
    whatsappName: 'Ada',
    transcript: '  Send 10 USDC to +2348000000003 ',
    voiceCommandId: 'vc_9',
    notify,
    pipelineOptions: { notify },
    deps,
  });

  assert.deepEqual(result, { status: 'transcribed', transcript: 'Send 10 USDC to +2348000000003', reason: null });
  assert.deepEqual(updates, [{ id: 'vc_9', transcript: 'Send 10 USDC to +2348000000003', status: 'transcribed' }]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /I heard: "Send 10 USDC to \+2348000000003"/);
  assert.match(sent[0].text, /Amount: 10 USDC/);
  assert.match(sent[0].text, /Recipient: \+2348000000003/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), [PHONE, 'Ada', 'Send 10 USDC to +2348000000003']);
  assert.equal(calls[0][3].notify, notify);
});

test('processVoiceTranscript: without pipelineOptions the pipeline is still told the input is voice', async () => {
  const { calls, deps } = makeDeps();
  await processVoiceTranscript({
    phoneNumber: PHONE,
    transcription: { transcript: 'balance', confidence: 0.95 },
    voiceCommandId: 'vc_1',
    notify: async () => {},
    deps,
  });
  assert.deepEqual(calls, [[PHONE, undefined, 'balance', { source: 'voice' }]]);
});

test('processVoiceTranscript: an empty transcript gets the retry prompt and never reaches the pipeline', async () => {
  const { updates, calls, deps } = makeDeps();
  const sent = [];

  const result = await processVoiceTranscript({
    phoneNumber: PHONE,
    transcript: '   ',
    voiceCommandId: 'vc_2',
    notify: async (_to, text) => { sent.push(text); },
    deps,
  });

  assert.equal(result.status, 'low_confidence');
  assert.equal(result.reason, 'empty_transcript');
  assert.deepEqual(sent, [LOW_CONFIDENCE_RETRY_PROMPT]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].status, 'low_confidence');
  assert.match(updates[0].error, /empty_transcript/);
  assert.deepEqual(calls, []);
});

test('processSimVoiceNote: records a sim VoiceCommand and skips download and verification', async () => {
  const sent = [];
  const notify = async (_to, text) => { sent.push(text); };
  const result = await processSimVoiceNote({
    phoneNumber: PHONE,
    whatsappName: 'Ada',
    transcript: 'balance',
    notify,
    pipelineOptions: { notify },
  });

  assert.equal(result.source, 'sim');
  assert.equal(result.status, 'transcribed');
  assert.deepEqual(result.skipped, ['media_download', 'speaker_verification']);
  assert.equal(db.commands.length, 1);
  assert.deepEqual(db.commands[0].metadata, { source: 'sim', skipped: ['media_download', 'speaker_verification'] });
  assert.equal(db.commands[0].status, 'transcribed');
  assert.equal(db.commands[0].transcript, 'balance');
  assert.equal(sent[0], t('voice_received', {}, 'en'));
  assert.deepEqual(pipelineCalls, [{ phoneNumber: PHONE, name: 'Ada', text: 'balance' }]);
});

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

const postVoice = (base, body) => fetch(`${base}/api/sim/voice`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('POST /api/sim/voice returns the voice replies and the VoiceCommand metadata', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'true' }, async (base) => {
    const res = await postVoice(base, { phoneNumber: PHONE, name: 'Ada', transcript: 'balance' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.replies[0], t('voice_received', {}, 'en'));
    assert.match(body.replies[1], /^I heard: "balance"/);
    assert.equal(body.replies[2], 'echo: balance');
    assert.deepEqual(body.voice, {
      voiceCommandId: 'vc_1',
      source: 'sim',
      status: 'transcribed',
      transcript: 'balance',
      skipped: ['media_download', 'speaker_verification'],
    });

    const history = await fetch(`${base}/api/sim/messages/${encodeURIComponent(PHONE)}`);
    const { messages } = await history.json();
    assert.deepEqual(messages[0].direction, 'in');
    assert.equal(messages[0].text, 'balance');
    assert.equal(messages[0].voice, true);
  });
});

test('POST /api/sim/voice with an empty transcript returns the retry prompt', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'true' }, async (base) => {
    const res = await postVoice(base, { phoneNumber: PHONE, transcript: '' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.voice.status, 'low_confidence');
    assert.equal(body.replies.at(-1), LOW_CONFIDENCE_RETRY_PROMPT);
  });
  assert.deepEqual(pipelineCalls, []);
});

test('POST /api/sim/voice rejects bad input and is hidden when the chat sim is disabled', async () => {
  await withServer({ ENABLE_CHAT_SIM: 'true' }, async (base) => {
    for (const body of [
      { phoneNumber: PHONE },
      { phoneNumber: '123', transcript: 'hi' },
      { phoneNumber: PHONE, transcript: 'hi', mediaId: 'abc' },
    ]) {
      const res = await postVoice(base, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });
  await withServer({ ENABLE_CHAT_SIM: 'false' }, async (base) => {
    const res = await postVoice(base, { phoneNumber: PHONE, transcript: 'balance' });
    assert.equal(res.status, 404);
  });
  assert.equal(db.commands.length, 0);
  assert.deepEqual(pipelineCalls, []);
});
