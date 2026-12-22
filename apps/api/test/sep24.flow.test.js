'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const StellarSdk = require('@stellar/stellar-sdk');

const userAccount = StellarSdk.Keypair.random().publicKey();
const transactionsDb = new Map();
const whatsappSentMessages = [];
const anchorTxStore = new Map();

const mockPrisma = {
  transaction: {
    create: async ({ data }) => {
      const id = `tx-local-${transactionsDb.size + 1}`;
      const record = {
        id,
        ...data,
        user: { id: data.userId, phoneNumber: data.recipientPhoneNumber || '+2348055556666' },
      };
      transactionsDb.set(id, record);
      return record;
    },
    findFirst: async ({ where }) => {
      for (const tx of transactionsDb.values()) {
        if (where.providerTransactionId && tx.providerTransactionId === where.providerTransactionId) {
          return tx;
        }
      }
      return null;
    },
    update: async ({ where, data }) => {
      const existing = transactionsDb.get(where.id);
      if (!existing) throw new Error('Transaction not found');
      Object.assign(existing, data);
      return existing;
    },
  },
};

const inject = (relative, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relative}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

inject('common/prisma', mockPrisma);
inject('common/audit.service', { writeAuditLog: async () => null });
inject('services/whatsapp.service', {
  sendTextMessage: async (to, body) => {
    const entry = { to, body, outcome: 'accepted', providerMessageId: `wamid-${whatsappSentMessages.length + 1}` };
    whatsappSentMessages.push(entry);
    return entry;
  },
});

// Opaque bearer values for the mocked REST session lookup (findSession only
// accepts strings of 32+ characters). Built at runtime; they are not secrets.
const bearerFor = (label) => `test-bearer-${label}-`.padEnd(48, '0');
const CUSTOMER_A = bearerFor('a');
const CUSTOMER_B = bearerFor('b');
const sessionUsers = new Map([
  [CUSTOMER_A, { id: 'user-sep24-1', phoneNumber: '+2348055556666' }],
  [CUSTOMER_B, { id: 'user-sep24-2', phoneNumber: '+2348077778888' }],
]);
inject('services/restAuth.service', {
  findSession: async (token) => (sessionUsers.has(token) ? { id: `s-${token.length}`, user: sessionUsers.get(token) } : null),
});

const crypto = require('node:crypto');
const config = require('../src/config/env');
const ANCHOR_SECRET = ['anchor', 'webhook', 'test'].join('-');
config.features.walletRestApi = true;
config.stellar.anchorWebhookSecret = ANCHOR_SECRET;

const sign = (body, secret = ANCHOR_SECRET) => crypto.createHmac('sha256', secret).update(body).digest('hex');

const sep24Client = require('../src/services/sep24.client');
const sep24Routes = require('../src/routes/sep24.routes');

const createMockSep24AnchorApp = () => {
  const app = express();
  app.use(express.json());

  app.get('/info', (_req, res) => {
    res.status(200).json({
      deposit: {
        USDC: { enabled: true, min_amount: 1, max_amount: 10000 },
        NGNT: { enabled: true, min_amount: 500, max_amount: 5000000 },
      },
      withdraw: {
        USDC: { enabled: true, min_amount: 1, max_amount: 10000 },
      },
      fee: { enabled: false },
    });
  });

  const requireBearer = (req, res, next) => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) {
      return res.status(403).json({ type: 'authentication_required' });
    }
    return next();
  };

  app.post('/transactions/deposit/interactive', requireBearer, (req, res) => {
    const { asset_code: assetCode, amount, account } = req.body || {};
    if (!assetCode) {
      return res.status(400).json({ error: 'asset_code is required' });
    }
    const id = `anchor-dep-${anchorTxStore.size + 1}`;
    const url = `https://anchor.test/sep24/interactive?operation=deposit&asset_code=${assetCode}&tx=${id}`;
    const tx = {
      id,
      kind: 'deposit',
      status: 'incomplete',
      asset_code: assetCode,
      amount_in: amount || null,
      to: account || null,
      more_info_url: url,
    };
    anchorTxStore.set(id, tx);
    return res.status(200).json({
      type: 'interactive_customer_info_needed',
      url,
      id,
    });
  });

  app.post('/transactions/withdraw/interactive', requireBearer, (req, res) => {
    const { asset_code: assetCode, amount, account } = req.body || {};
    if (!assetCode) {
      return res.status(400).json({ error: 'asset_code is required' });
    }
    const id = `anchor-wd-${anchorTxStore.size + 1}`;
    const url = `https://anchor.test/sep24/interactive?operation=withdraw&asset_code=${assetCode}&tx=${id}`;
    const tx = {
      id,
      kind: 'withdrawal',
      status: 'incomplete',
      asset_code: assetCode,
      amount_in: amount || null,
      from: account || null,
      more_info_url: url,
    };
    anchorTxStore.set(id, tx);
    return res.status(200).json({
      type: 'interactive_customer_info_needed',
      url,
      id,
    });
  });

  app.get('/transaction', requireBearer, (req, res) => {
    const tx = anchorTxStore.get(req.query.id);
    if (!tx) {
      return res.status(404).json({ error: 'transaction not found' });
    }
    return res.status(200).json({ transaction: tx });
  });

  return app;
};

const withTestServers = async (run) => {
  const anchorServer = http.createServer(createMockSep24AnchorApp());
  await new Promise((resolve) => anchorServer.listen(0, resolve));
  const anchorUrl = `http://127.0.0.1:${anchorServer.address().port}`;

  const apiApp = express();
  apiApp.use('/api/sep24', sep24Routes);
  const apiServer = http.createServer(apiApp);
  await new Promise((resolve) => apiServer.listen(0, resolve));
  const apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const previousSep24Url = config.stellar.sep24Url;
  const previousBase = process.env.PUBLIC_BASE_URL;
  config.stellar.sep24Url = anchorUrl;
  process.env.PUBLIC_BASE_URL = apiBaseUrl;
  try {
    await run({ anchorUrl, apiBaseUrl });
  } finally {
    config.stellar.sep24Url = previousSep24Url;
    if (previousBase === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousBase;
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => anchorServer.close(resolve));
  }
};

beforeEach(() => {
  transactionsDb.clear();
  whatsappSentMessages.length = 0;
  anchorTxStore.clear();
  sep24Client.clearMemoryStores();
});

const customerHeaders = (token = CUSTOMER_A) => ({
  authorization: `Bearer ${token}`,
  'x-anchor-authorization': 'Bearer sep10-valid-jwt',
  'content-type': 'application/json',
});

const postCallback = (apiBaseUrl, payload, { signature, headers = {} } = {}) => {
  const body = JSON.stringify(payload);
  return fetch(`${apiBaseUrl}/api/sep24/callback`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signature === null ? {} : { 'x-sep24-signature': signature || sign(body) }),
      ...headers,
    },
    body,
  });
};

describe('SEP-24 Interactive Deposit and Withdrawal Flow (#945)', () => {
  test('end-to-end interactive deposit: initiates session, sends short URL via WhatsApp, redirects user to anchor webview, and processes a signed anchor callback', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const initRes = await fetch(`${apiBaseUrl}/api/sep24/deposit/interactive`, {
        method: 'POST',
        headers: customerHeaders(),
        body: JSON.stringify({ assetCode: 'USDC', amount: '150.00', account: userAccount }),
      });

      assert.equal(initRes.status, 200);
      const initBody = await initRes.json();
      assert.equal(initBody.success, true);
      assert.equal(initBody.type, 'interactive_customer_info_needed');
      assert.equal(initBody.id, 'anchor-dep-1');
      assert.ok(initBody.shortUrl.startsWith(`${apiBaseUrl}/api/sep24/r/`));
      assert.ok(initBody.shortCode);

      assert.equal(whatsappSentMessages.length, 1);
      assert.equal(whatsappSentMessages[0].to, '+2348055556666');
      assert.ok(whatsappSentMessages[0].body.includes(initBody.shortUrl));
      assert.ok(whatsappSentMessages[0].body.includes('150.00 USDC deposit'));

      const localTx = transactionsDb.get(initBody.data.transactionId);
      assert.ok(localTx);
      assert.equal(localTx.userId, 'user-sep24-1');
      assert.equal(localTx.providerTransactionId, 'anchor-dep-1');
      assert.equal(localTx.status, 'pending');
      assert.equal(localTx.rail, 'sep24');

      const redirectRes = await fetch(initBody.shortUrl, { redirect: 'manual' });
      assert.equal(redirectRes.status, 302);
      assert.equal(redirectRes.headers.get('location'), initBody.url);

      const callbackRes = await postCallback(apiBaseUrl, {
        transaction: {
          id: 'anchor-dep-1',
          kind: 'deposit',
          status: 'completed',
          amount_in: '150.00',
          amount_out: '149.25',
          amount_fee: '0.75',
          asset_code: 'USDC',
          stellar_transaction_id: 'stellar-tx-hash-999',
          external_transaction_id: 'paystack-ref-100',
        },
      });

      assert.equal(callbackRes.status, 200);
      const callbackBody = await callbackRes.json();
      assert.equal(callbackBody.success, true);
      assert.equal(callbackBody.data.internalStatus, 'completed');
      assert.equal(callbackBody.data.stellarTransactionId, 'stellar-tx-hash-999');
      assert.equal(callbackBody.data.notified, true);

      const updatedTx = transactionsDb.get(localTx.id);
      assert.equal(updatedTx.status, 'completed');
      assert.equal(updatedTx.txHash, 'stellar-tx-hash-999');
      assert.equal(updatedTx.metadata.sep24.anchorStatus, 'completed');
      assert.equal(updatedTx.metadata.sep24.amountOut, '149.25');

      assert.equal(whatsappSentMessages.length, 2);
      assert.ok(whatsappSentMessages[1].body.includes('completed'));
      assert.ok(whatsappSentMessages[1].body.includes('anchor-dep-1'));
    });
  });

  test('end-to-end interactive withdrawal: initiates session, sends short link, and queries anchor info and transaction status', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const infoRes = await fetch(`${apiBaseUrl}/api/sep24/info`);
      assert.equal(infoRes.status, 200);
      const infoBody = await infoRes.json();
      assert.equal(infoBody.data.withdraw.USDC.enabled, true);

      const withdrawRes = await fetch(`${apiBaseUrl}/api/sep24/withdraw/interactive`, {
        method: 'POST',
        headers: customerHeaders(CUSTOMER_B),
        body: JSON.stringify({ assetCode: 'USDC', amount: '75.00', account: userAccount }),
      });

      assert.equal(withdrawRes.status, 200);
      const withdrawBody = await withdrawRes.json();
      assert.equal(withdrawBody.id, 'anchor-wd-1');
      assert.equal(whatsappSentMessages.length, 1);
      assert.equal(whatsappSentMessages[0].to, '+2348077778888');
      assert.ok(whatsappSentMessages[0].body.includes('75.00 USDC withdrawal'));

      const txRes = await fetch(`${apiBaseUrl}/api/sep24/transaction?id=anchor-wd-1`, {
        headers: customerHeaders(CUSTOMER_B),
      });
      assert.equal(txRes.status, 200);
      const txBody = await txRes.json();
      assert.equal(txBody.transaction.id, 'anchor-wd-1');
      assert.equal(txBody.transaction.kind, 'withdrawal');
    });
  });

  test('handles expired or unknown short URLs, missing parameters, and malformed anchor callbacks safely', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const unknownRes = await fetch(`${apiBaseUrl}/api/sep24/r/nonexistent-code`);
      assert.equal(unknownRes.status, 404);

      const missingAssetRes = await fetch(`${apiBaseUrl}/api/sep24/deposit/interactive`, {
        method: 'POST',
        headers: customerHeaders(),
        body: JSON.stringify({}),
      });
      assert.equal(missingAssetRes.status, 400);

      const badCallbackRes = await postCallback(apiBaseUrl, { transaction: { id: 'only-id-no-status' } });
      assert.equal(badCallbackRes.status, 400);
    });
  });
});

describe('SEP-24 route security', () => {
  const startDeposit = (apiBaseUrl, { headers = customerHeaders(), body } = {}) => fetch(
    `${apiBaseUrl}/api/sep24/deposit/interactive`,
    { method: 'POST', headers, body: JSON.stringify(body || { assetCode: 'USDC', amount: '10', account: userAccount }) },
  );

  test('starting an interactive flow requires a SendAm customer session', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const noSession = await startDeposit(apiBaseUrl, {
        headers: { 'x-anchor-authorization': 'Bearer sep10-valid-jwt', 'content-type': 'application/json' },
      });
      assert.equal(noSession.status, 401);

      const badSession = await startDeposit(apiBaseUrl, { headers: customerHeaders(bearerFor('unknown')) });
      assert.equal(badSession.status, 401);

      assert.equal(transactionsDb.size, 0);
      assert.equal(whatsappSentMessages.length, 0);
    });
  });

  test('the transaction status lookup requires a SendAm customer session', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const res = await fetch(`${apiBaseUrl}/api/sep24/transaction?id=anchor-wd-1`, {
        headers: { 'x-anchor-authorization': 'Bearer sep10-valid-jwt' },
      });
      assert.equal(res.status, 401);
    });
  });

  test('identity, anchor URL, callback URL and link domain in the request body are ignored', async () => {
    let rogueHits = 0;
    const rogue = http.createServer((req, res) => { rogueHits += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    await new Promise((resolve) => rogue.listen(0, resolve));
    const rogueUrl = `http://127.0.0.1:${rogue.address().port}`;
    try {
      await withTestServers(async ({ apiBaseUrl }) => {
        const res = await startDeposit(apiBaseUrl, {
          body: {
            assetCode: 'USDC',
            amount: '10',
            account: userAccount,
            userId: 'victim-user',
            phoneNumber: '+2340000000000',
            transferServerUrl: rogueUrl,
            serverUrl: rogueUrl,
            callbackUrl: `${rogueUrl}/steal`,
            publicBaseUrl: 'https://phish.example',
            walletUrl: 'https://phish.example',
            extraFields: { injected: 'yes' },
          },
        });
        assert.equal(res.status, 200);
        const body = await res.json();

        const tx = transactionsDb.get(body.data.transactionId);
        assert.equal(tx.userId, 'user-sep24-1');
        assert.equal(whatsappSentMessages.length, 1);
        assert.equal(whatsappSentMessages[0].to, '+2348055556666');
        assert.ok(body.shortUrl.startsWith(`${apiBaseUrl}/api/sep24/r/`));
        assert.ok(!whatsappSentMessages[0].body.includes('phish.example'));

        const infoRes = await fetch(`${apiBaseUrl}/api/sep24/info?transferServerUrl=${encodeURIComponent(rogueUrl)}`);
        assert.equal(infoRes.status, 200);
      });
      assert.equal(rogueHits, 0, 'the server must never call a URL supplied by the caller');
    } finally {
      await new Promise((resolve) => rogue.close(resolve));
    }
  });

  test('the short-link JSON view does not expose the customer phone number or user id', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const res = await startDeposit(apiBaseUrl);
      const { shortCode } = await res.json();
      const jsonRes = await fetch(`${apiBaseUrl}/api/sep24/r/${shortCode}?format=json`);
      assert.equal(jsonRes.status, 200);
      const text = await jsonRes.text();
      assert.ok(!text.includes('+2348055556666'));
      assert.ok(!text.includes('user-sep24-1'));
    });
  });

  test('anchor callbacks without a valid signature cannot change a transaction', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const res = await startDeposit(apiBaseUrl);
      const { data } = await res.json();
      const payload = { transaction: { id: 'anchor-dep-1', status: 'completed', amount_in: '10' } };

      const unsigned = await postCallback(apiBaseUrl, payload, { signature: null });
      assert.equal(unsigned.status, 401);

      const wrongSecret = await postCallback(apiBaseUrl, payload, { signature: sign(JSON.stringify(payload), 'wrong-secret') });
      assert.equal(wrongSecret.status, 401);

      const tampered = await postCallback(apiBaseUrl, payload, {
        signature: sign(JSON.stringify({ transaction: { id: 'anchor-dep-1', status: 'pending_anchor' } })),
      });
      assert.equal(tampered.status, 401);

      assert.equal(transactionsDb.get(data.transactionId).status, 'pending');
      assert.equal(whatsappSentMessages.length, 1, 'no completion message may be sent');
    });
  });

  test('anchor callbacks are refused when no webhook secret is configured', async () => {
    const previous = config.stellar.anchorWebhookSecret;
    config.stellar.anchorWebhookSecret = null;
    try {
      await withTestServers(async ({ apiBaseUrl }) => {
        const payload = { transaction: { id: 'anchor-dep-1', status: 'completed' } };
        const res = await postCallback(apiBaseUrl, payload, { signature: sign(JSON.stringify(payload)) });
        assert.equal(res.status, 503);
      });
    } finally {
      config.stellar.anchorWebhookSecret = previous;
    }
  });
});

describe('SEP-24 monotonic callback guards & idempotent ledger reconciliation (#1382)', () => {
  const startDeposit = (apiBaseUrl, { headers = customerHeaders(), body } = {}) => fetch(
    `${apiBaseUrl}/api/sep24/deposit/interactive`,
    { method: 'POST', headers, body: JSON.stringify(body || { assetCode: 'USDC', amount: '100', account: userAccount }) },
  );

  test('blocks regressive status overwrites (completed -> pending_anchor and pending_stellar -> pending_user_transfer_start)', async () => {
    await withTestServers(async ({ apiBaseUrl }) => {
      const startRes = await startDeposit(apiBaseUrl);
      assert.equal(startRes.status, 200);
      const { data } = await startRes.json();

      // Advance forward: incomplete -> pending_anchor -> pending_stellar
      const anchorRes = await postCallback(apiBaseUrl, {
        transaction: { id: 'anchor-dep-1', kind: 'deposit', status: 'pending_anchor', amount_in: '100' },
      });
      assert.equal(anchorRes.status, 200);
      assert.equal((await anchorRes.json()).data.updated, true);

      const stellarRes = await postCallback(apiBaseUrl, {
        transaction: { id: 'anchor-dep-1', kind: 'deposit', status: 'pending_stellar', amount_in: '100' },
      });
      assert.equal(stellarRes.status, 200);
      assert.equal((await stellarRes.json()).data.updated, true);

      // Out-of-order regression: pending_stellar -> pending_user_transfer_start must be ignored
      const staleRes = await postCallback(apiBaseUrl, {
        transaction: { id: 'anchor-dep-1', kind: 'deposit', status: 'pending_user_transfer_start' },
      });
      assert.equal(staleRes.status, 200);
      const staleBody = await staleRes.json();
      assert.equal(staleBody.data.updated, false);
      assert.equal(staleBody.data.ignoredRegression, true);
      assert.equal(staleBody.data.anchorStatus, 'pending_stellar');
      assert.equal(transactionsDb.get(data.transactionId).metadata.sep24.anchorStatus, 'pending_stellar');

      // Advance to completed
      const completedRes = await postCallback(apiBaseUrl, {
        transaction: {
          id: 'anchor-dep-1',
          kind: 'deposit',
          status: 'completed',
          amount_in: '100',
          amount_out: '99.5',
          stellar_transaction_id: 'stellar-tx-final-1',
        },
      });
      assert.equal(completedRes.status, 200);
      assert.equal((await completedRes.json()).data.updated, true);
      assert.equal(transactionsDb.get(data.transactionId).status, 'completed');
      const notificationsAfterComplete = whatsappSentMessages.length;

      // Regressive callback after terminal completed: completed -> pending_anchor must be blocked
      const regressAfterDone = await postCallback(apiBaseUrl, {
        transaction: { id: 'anchor-dep-1', kind: 'deposit', status: 'pending_anchor' },
      });
      assert.equal(regressAfterDone.status, 200);
      const regressBody = await regressAfterDone.json();
      assert.equal(regressBody.data.updated, false);
      assert.equal(regressBody.data.ignoredRegression, true);
      assert.equal(regressBody.data.ignoredTerminal, true);
      assert.equal(regressBody.data.anchorStatus, 'completed');
      assert.equal(transactionsDb.get(data.transactionId).status, 'completed');
      assert.equal(whatsappSentMessages.length, notificationsAfterComplete);

      // Duplicate completed callback is idempotent and does not re-notify
      const duplicateRes = await postCallback(apiBaseUrl, {
        transaction: { id: 'anchor-dep-1', kind: 'deposit', status: 'completed', amount_out: '99.5' },
      });
      assert.equal(duplicateRes.status, 200);
      const dupBody = await duplicateRes.json();
      assert.equal(dupBody.data.updated, false);
      assert.equal(dupBody.data.duplicate, true);
      assert.equal(whatsappSentMessages.length, notificationsAfterComplete);
    });
  });

  test('handleAnchorCallback reconciles completed settlement into double-entry ledger idempotently', async () => {
    const ledgerEntries = [];
    const txMap = new Map([
      ['tx-ledger-1', {
        id: 'tx-ledger-1',
        userId: 'user-sep24-1',
        type: 'deposit',
        amount: '100',
        asset: 'USDC',
        rail: 'sep24',
        status: 'processing',
        providerTransactionId: 'anchor-ledger-1',
        recipientPhoneNumber: '+2348055556666',
        metadata: { sep24: { anchorTransactionId: 'anchor-ledger-1', anchorStatus: 'pending_stellar', kind: 'deposit', assetCode: 'USDC' } },
      }],
    ]);
    const ledgerPrisma = {
      transaction: {
        findFirst: async ({ where }) => [...txMap.values()].find((t) => t.providerTransactionId === where.providerTransactionId) || null,
        update: async ({ where, data }) => {
          const next = { ...txMap.get(where.id), ...data };
          txMap.set(where.id, next);
          return next;
        },
      },
      ledgerEntry: {
        findFirst: async ({ where }) => ledgerEntries.find((e) => e.reference === where.reference) || null,
        create: async ({ data }) => {
          const entry = { id: `le-${ledgerEntries.length + 1}`, ...data };
          ledgerEntries.push(entry);
          return entry;
        },
      },
    };

    const first = await sep24Client.handleAnchorCallback(
      {
        transaction: {
          id: 'anchor-ledger-1',
          kind: 'deposit',
          status: 'completed',
          asset_code: 'USDC',
          amount_in: '100',
          amount_out: '99.25',
          amount_fee: '0.75',
          stellar_transaction_id: 'stellar-settle-1',
        },
      },
      { prisma: ledgerPrisma, redis: null, sendTextMessage: async () => ({ outcome: 'accepted' }) },
    );

    assert.equal(first.updated, true);
    assert.equal(first.ledgerReconciliation.reconciled, true);
    assert.equal(first.ledgerReconciliation.reference, 'sep24:anchor-ledger-1:settlement');
    assert.equal(ledgerEntries.length, 2); // settlement + fee
    assert.equal(ledgerEntries[0].debitAccountId, 'clearing:stellar_settlement');
    assert.equal(ledgerEntries[0].creditAccountId, 'user:user-sep24-1');
    assert.equal(ledgerEntries[0].amount, '99.2500000');
    assert.equal(ledgerEntries[1].creditAccountId, 'clearing:platform_fee_revenue');

    // Duplicate callback must NOT double-post to ledger
    const second = await sep24Client.handleAnchorCallback(
      { transaction: { id: 'anchor-ledger-1', status: 'completed', amount_out: '99.25' } },
      { prisma: ledgerPrisma, redis: null, sendTextMessage: async () => ({ outcome: 'accepted' }) },
    );
    assert.equal(second.updated, false);
    assert.equal(second.duplicate, true);
    assert.equal(ledgerEntries.length, 2);
  });
});
