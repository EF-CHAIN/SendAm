const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Writable } = require('node:stream');
const { test } = require('node:test');
const { matchContacts } = require('../src/services/contactMatcher');
const { createMessageDedup } = require('../src/middlewares/dedupMessages');
const { sendVoiceReceipt } = require('../src/voice/voiceReceipt');
const {
  createComplianceExport,
  csvReport,
  csvField,
  jsonlReport,
  reportFilters,
  sha256Manifest,
  transactionRows,
} = require('../src/admin/controllers/complianceExport.controller');
const config = require('../src/config/env');

test('misspellings only surface close saved contacts, with duplicate destinations removed', () => {
  const contacts = [
    { label: 'Chizom', target: 'first' },
    { label: 'Chizóm', target: 'first' },
    { label: 'Chison', target: 'second' },
    { label: 'Musa', target: 'third' },
  ];
  assert.deepEqual(new Set(matchContacts('Chisom', contacts).map(({ target }) => target)), new Set(['first', 'second']));
  assert.deepEqual(matchContacts('Chisom', contacts.slice(0, 1)), contacts.slice(0, 1));
  assert.deepEqual(matchContacts('Unknown', contacts), []);
});

test('Redis only caches accepted keys and misses safely when unavailable', async () => {
  const cached = new Map();
  const connection = {
    get: async (key) => cached.get(key),
    set: async (key, value, nx, ex, seconds) => {
      assert.deepEqual([nx, ex, seconds], ['NX', 'EX', 300]);
      if (!cached.has(key)) cached.set(key, value);
    },
  };
  const cache = createMessageDedup(() => connection);
  assert.equal(await cache.has('retry'), false);
  await cache.remember('accepted');
  assert.equal(await cache.has('accepted'), true);
  assert.equal(await cache.has('retry'), false);
  const unavailable = createMessageDedup(() => { throw new Error('Redis offline'); });
  assert.equal(await unavailable.has('accepted'), false);
  await unavailable.remember('retry');
});

test('confirmed Stellar payments synthesize Opus and dispatch a WhatsApp voice note', async (t) => {
  const oldKey = process.env.DEEPGRAM_TTS_API_KEY;
  const oldTransport = config.messageTransport;
  process.env.DEEPGRAM_TTS_API_KEY = 'test';
  config.messageTransport = 'meta';
  t.after(() => {
    if (oldKey === undefined) delete process.env.DEEPGRAM_TTS_API_KEY;
    else process.env.DEEPGRAM_TTS_API_KEY = oldKey;
    config.messageTransport = oldTransport;
  });
  const steps = [];
  const deps = {
    phoneNumber: '+2348000000001',
    transaction: { status: 'success', amount: '10', asset: 'XLM', fiatAmount: '5000', fiatCurrency: 'NGN' },
    voiceReceiptsEnabled: true,
    fetchImpl: async (url, { body, signal }) => {
      assert.match(url, /encoding=opus&container=ogg/);
      assert.match(JSON.parse(body).text, /payment of 10 XLM was successful/);
      assert.equal(signal.aborted, false);
      steps.push('synthesize');
      return new Response('OggS');
    },
    upload: async (endpoint, form) => {
      assert.equal(endpoint, 'media');
      assert.equal(form.get('file').type, 'audio/ogg; codecs=opus');
      assert.equal(await form.get('file').text(), 'OggS');
      steps.push('upload');
      return { id: 'media-id' };
    },
    send: async (to, type, audio) => {
      assert.equal(to, deps.phoneNumber);
      assert.equal(type, 'audio');
      assert.deepEqual(audio, { id: 'media-id', voice: true });
      steps.push('send');
    },
  };
  await sendVoiceReceipt({ ...deps, transaction: { status: 'pending' } });
  assert.deepEqual(steps, []);
  await sendVoiceReceipt({ ...deps, transaction: { ...deps.transaction, status: 'pending' }, ledgerConfirmed: true });
  assert.deepEqual(steps, ['synthesize', 'upload', 'send']);
});

test('regulatory filters preserve decimal precision and use the recorded risk score and corridor', () => {
  assert.deepEqual(reportFilters({ corridor: 'ng-gh', minAmount: '123456789.0000001', riskTier: 'high' }), {
    AND: [
      { metadata: { path: ['corridor'], equals: 'NG-GH' } },
      { regulatoryAmount: { gte: '123456789.0000001' } },
      { metadata: { path: ['riskScore'], gt: 59 } },
      { metadata: { path: ['riskScore'], lte: 79 } },
    ],
  });
  assert.throws(() => reportFilters({ maxAmount: '1e6' }), /decimal/);
});

test('CSV streams 50,000 rows in stable bounded pages and neutralizes spreadsheet formulas', async () => {
  let remaining = 50000;
  let lastId;
  const time = new Date('2026-11-20T00:00:00Z');
  const delegate = {
    async findMany({ take, where, orderBy }) {
      assert.ok(take <= 500);
      assert.deepEqual(orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
      if (lastId) assert.deepEqual(where.AND[1].OR[1], { createdAt: time, id: { lt: lastId } });
      return Array.from({ length: Math.min(take, remaining) }, () => ({
        id: (lastId = String(remaining--).padStart(5, '0')),
        amount: '5.0000001', asset: 'XLM', destination: '=1+1',
        createdAt: time, updatedAt: time,
      }));
    },
  };
  let count = 0;
  for await (const line of csvReport(transactionRows(delegate, {}))) {
    if (count === 0) assert.match(line, /riskScore,riskTier/);
    else assert.match(line, /^\d+,.*,5\.0000001,XLM,.*,'=1\+1,/);
    count++;
  }
  assert.equal(count, 50001);
});

const reportRowsFixture = () => {
  const time = new Date('2026-11-20T00:00:00Z');
  return [
    {
      id: 'tx_1',
      type: 'send',
      amount: '5.0000001',
      asset: 'XLM',
      status: 'success',
      destination: '=1+1',
      recipientPhoneNumber: '+2348000000001',
      user: { phoneNumber: '+2349000000001' },
      metadata: { corridor: 'NG-GH', riskScore: 72 },
      createdAt: time,
      updatedAt: time,
    },
    {
      id: 'tx_2',
      type: 'send',
      amount: '2',
      asset: 'USDC',
      status: 'success',
      destination: '  @SUM(A1:A2)',
      user: { phoneNumber: '+2349000000002' },
      metadata: { corridor: 'NG-KE', riskScore: 20 },
      createdAt: time,
      updatedAt: time,
    },
  ];
};

const makeResponse = () => {
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  res.headers = {};
  res.trailers = {};
  res.statusCode = 200;
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.type = (value) => { res.headers['Content-Type'] = value; return res; };
  res.status = (value) => { res.statusCode = value; return res; };
  res.addTrailers = (value) => { Object.assign(res.trailers, value); };
  res.send = (value) => { chunks.push(Buffer.from(value)); res.end(); return res; };
  res.body = () => Buffer.concat(chunks);
  return res;
};

const makeExportDeps = (rows = reportRowsFixture()) => {
  const audits = [];
  const delegate = {
    async findMany() {
      return rows;
    },
  };
  const handler = createComplianceExport({
    prisma: { transaction: delegate },
    writeAuditLog: async (entry) => {
      audits.push(entry);
      return { id: `audit_${audits.length}` };
    },
    transactionWhere: () => ({}),
  });
  return { handler, audits };
};

test('JSONL streams one JSON object per line with the recorded risk tier and corridor', async () => {
  const lines = [];
  for await (const line of jsonlReport(transactionRows({ findMany: async () => reportRowsFixture() }, {}))) {
    assert.ok(line.endsWith('\n'));
    lines.push(JSON.parse(line));
  }
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 'tx_1');
  assert.equal(lines[0].corridor, 'NG-GH');
  assert.equal(lines[0].riskTier, 'high');
  assert.equal(lines[0].phoneNumber, '+2349000000001');
  assert.equal(lines[1].destination, '  @SUM(A1:A2)');
});

test('CSV escaping neutralizes formula prefixes and preserves quotes, commas, and newlines', () => {
  assert.equal(csvField('=1+1'), "'=1+1");
  assert.equal(csvField('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(csvField('-2+3'), "'-2+3");
  assert.equal(csvField('@cmd'), "'@cmd");
  assert.equal(csvField('  =1+1'), "'  =1+1");
  assert.equal(csvField('\t=1+1'), "'\t=1+1");
  assert.equal(csvField('line\r\nbreak'), '"line\r\nbreak"');
  assert.equal(csvField('a,b"c'), '"a,b""c"');
  assert.equal(csvField(0), '0');
  assert.equal(csvField(null), '');

  const row = {
    id: 'tx_csv',
    type: 'send',
    amount: '1',
    asset: 'XLM',
    status: 'success',
    destination: '=HYPERLINK("http://evil.test","click")',
    recipientPhoneNumber: '+2348000000003',
    phoneNumber: '+2349000000003',
    createdAt: new Date('2026-11-20T00:00:00Z'),
    updatedAt: new Date('2026-11-20T00:00:00Z'),
  };
  return (async () => {
    const lines = [];
    for await (const line of csvReport([row])) lines.push(line);
    assert.equal(lines.length, 2);
    assert.match(lines[1], /"'=HYPERLINK\(""http:\/\/evil\.test"",""click""\)"/);
  })();
});

test('SHA-256 manifest matches streamed CSV and JSONL bytes', async () => {
  const csv = [];
  for await (const chunk of csvReport(reportRowsFixture())) csv.push(chunk);
  const csvDigest = crypto.createHash('sha256').update(csv.join('')).digest('hex');
  const csvManifest = await sha256Manifest(reportRowsFixture(), { format: 'csv' });
  assert.equal(csvManifest.algorithm, 'SHA-256');
  assert.equal(csvManifest.sha256, csvDigest);
  assert.equal(csvManifest.checksum, csvDigest);
  assert.equal(csvManifest.bytes, Buffer.byteLength(csv.join('')));
  assert.equal(csvManifest.rows, 2);

  const jsonl = [];
  for await (const chunk of jsonlReport(reportRowsFixture())) jsonl.push(chunk);
  const jsonlDigest = crypto.createHash('sha256').update(jsonl.join('')).digest('hex');
  const jsonlManifest = await sha256Manifest(reportRowsFixture(), { format: 'jsonl' });
  assert.equal(jsonlManifest.sha256, jsonlDigest);
  assert.equal(jsonlManifest.bytes, Buffer.byteLength(jsonl.join('')));
});

test('compliance export requires admin authentication', async () => {
  const { handler, audits } = makeExportDeps();
  let captured;
  await handler({ query: {}, headers: {}, get: () => null }, makeResponse(), (error) => { captured = error; });
  assert.ok(captured);
  assert.equal(captured.statusCode, 401);
  assert.equal(audits.length, 0);
});

test('streaming CSV export sets checksum headers, trailers, and step-up audit entry', async () => {
  const { handler, audits } = makeExportDeps();
  const res = makeResponse();
  await handler({
    query: { format: 'csv', corridor: 'ng-gh' },
    headers: {},
    admin: { id: 'admin-1', email: 'compliance@example.test' },
    get: () => null,
  }, res, () => {});

  const body = res.body();
  const expected = crypto.createHash('sha256').update(body).digest('hex');
  assert.equal(res.headers['X-Checksum-SHA256'], expected);
  assert.equal(res.headers['x-checksum-sha256'], expected);
  assert.equal(res.trailers['X-Checksum-SHA256'], expected);
  assert.match(res.headers['Content-Type'], /^text\/csv/);
  assert.match(res.headers['Content-Disposition'], /transactions-export\.csv/);
  assert.match(body.toString('utf8'), /^id,type,amount,asset/);
  assert.match(body.toString('utf8'), /'=1\+1/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'admin.transactions.export');
  assert.equal(audits[0].actorType, 'administrator');
  assert.equal(audits[0].actorId, 'admin-1');
  assert.equal(audits[0].metadata.stepUp, true);
  assert.equal(audits[0].metadata.stepUpRequired, true);
  assert.equal(audits[0].metadata.format, 'csv');
  assert.equal(audits[0].metadata.sha256, expected);
  assert.equal(audits[0].metadata.rowCount, 2);
  assert.equal(JSON.parse(res.headers['X-Export-Manifest']).sha256, expected);
});

test('streaming JSONL export returns NDJSON and its checksum manifest', async () => {
  const { handler, audits } = makeExportDeps();
  const res = makeResponse();
  await handler({
    query: { format: 'jsonl' },
    headers: {},
    admin: { id: 'admin-2', email: 'ops@example.test' },
    get: () => null,
  }, res, () => {});

  const body = res.body();
  const expected = crypto.createHash('sha256').update(body).digest('hex');
  const lines = body.toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 'tx_1');
  assert.equal(res.headers['X-Checksum-SHA256'], expected);
  assert.match(res.headers['Content-Type'], /^application\/x-ndjson/);
  assert.match(res.headers['Content-Disposition'], /transactions-export\.jsonl/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].metadata.format, 'jsonl');
  assert.equal(audits[0].metadata.sha256, expected);
});

test('manifest export streams a SHA-256 manifest for the requested format', async () => {
  const { handler, audits } = makeExportDeps();
  const res = makeResponse();
  await handler({
    query: { format: 'manifest', targetFormat: 'jsonl' },
    headers: {},
    admin: { id: 'admin-3', email: 'audit@example.test' },
    get: () => null,
  }, res, () => {});

  const raw = res.body().toString('utf8');
  const manifest = JSON.parse(raw);
  const jsonl = [];
  for await (const chunk of jsonlReport(transactionRows({ findMany: async () => reportRowsFixture() }, {}))) jsonl.push(chunk);
  const expected = crypto.createHash('sha256').update(jsonl.join('')).digest('hex');
  assert.equal(manifest.algorithm, 'SHA-256');
  assert.equal(manifest.format, 'jsonl');
  assert.equal(manifest.sha256, expected);
  assert.equal(manifest.rows, 2);
  assert.equal(manifest.bytes, Buffer.byteLength(jsonl.join('')));
  assert.match(res.headers['Content-Type'], /^application\/json/);
  assert.match(res.headers['Content-Disposition'], /transactions-export\.manifest\.json/);
  assert.equal(res.headers['X-Checksum-SHA256'], expected);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].metadata.format, 'manifest');
});

test('invalid export formats are rejected before streaming or auditing', async () => {
  const { handler, audits } = makeExportDeps();
  let captured;
  await handler({
    query: { format: 'xml' },
    headers: {},
    admin: { id: 'admin-4' },
    get: () => null,
  }, makeResponse(), (error) => { captured = error; });
  assert.ok(captured);
  assert.equal(captured.statusCode, 400);
  assert.equal(audits.length, 0);
});
