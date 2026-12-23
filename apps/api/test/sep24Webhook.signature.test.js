'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createSep24WebhookHandler } = require('../src/jobs/sep24Poll.job');

const createRes = () => {
  const res = {
    statusCode: null,
    body: null,
    status(code) { res.statusCode = code; return res; },
    json(data) { res.body = data; return res; },
  };
  return res;
};

const makeReq = (payload, signature) => {
  const rawBody = JSON.stringify(payload);
  const headers = signature ? { 'x-sep24-signature': signature } : {};
  return { body: payload, rawBody, headers, get: (name) => headers[name.toLowerCase()] };
};

const payload = { transaction: { id: 'anchor-tx-1', status: 'completed' } };

test('SEP-24 webhook refuses every callback when no secret is configured', async () => {
  const handler = createSep24WebhookHandler({ webhookSecret: null });
  const res = createRes();
  let nextCalled = false;
  await handler(makeReq(payload, 'deadbeef'), res, () => { nextCalled = true; });
  assert.equal(res.statusCode, 503);
  assert.equal(nextCalled, false);
});

test('SEP-24 webhook rejects a missing or wrong signature', async () => {
  const handler = createSep24WebhookHandler({ webhookSecret: 'shared-secret' });

  const unsigned = createRes();
  await handler(makeReq(payload), unsigned, () => {});
  assert.equal(unsigned.statusCode, 401);

  const wrong = createRes();
  const badSig = crypto.createHmac('sha256', 'other-secret').update(JSON.stringify(payload)).digest('hex');
  await handler(makeReq(payload, badSig), wrong, () => {});
  assert.equal(wrong.statusCode, 401);
});

test('SEP-24 webhook rejects a request with no captured raw body', async () => {
  const handler = createSep24WebhookHandler({ webhookSecret: 'shared-secret' });
  const sig = crypto.createHmac('sha256', 'shared-secret').update(JSON.stringify(payload)).digest('hex');
  const req = makeReq(payload, sig);
  delete req.rawBody;
  const res = createRes();
  await handler(req, res, () => {});
  assert.equal(res.statusCode, 401);
});
