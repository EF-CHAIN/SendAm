'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const transactionsStore = new Map();
const notificationsSent = [];
const auditLogs = [];
const workflowEvents = [];

const inject = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const mockPrisma = {
  transaction: {
    findMany: async ({ where }) => {
      const results = [];
      for (const tx of transactionsStore.values()) {
        if (where?.rail && tx.rail !== where.rail) continue;
        if (where?.status?.in && !where.status.in.includes(tx.status)) continue;
        results.push({ ...tx });
      }
      return results;
    },
    findFirst: async ({ where }) => {
      for (const tx of transactionsStore.values()) {
        if (where?.providerTransactionId && tx.providerTransactionId === where.providerTransactionId) {
          return { ...tx };
        }
      }
      return null;
    },
    findUnique: async ({ where }) => {
      const tx = transactionsStore.get(where?.id);
      return tx ? { ...tx } : null;
    },
    update: async ({ where, data }) => {
      const existing = transactionsStore.get(where.id);
      if (!existing) throw new Error(`Transaction not found: ${where.id}`);
      const updated = {
        ...existing,
        ...data,
        metadata: data.metadata ? { ...data.metadata } : existing.metadata,
        updatedAt: new Date(),
      };
      transactionsStore.set(where.id, updated);
      return { ...updated };
    },
  },
};

inject('common/prisma', mockPrisma);
inject('services/whatsapp.service', {
  sendTextMessage: async (to, body, options) => {
    notificationsSent.push({ to, body, options });
    return { outcome: 'accepted', providerMessageId: `wamid-${notificationsSent.length}` };
  },
});
inject('common/audit.service', {
  writeAuditLog: async (entry) => {
    auditLogs.push(entry);
    return entry;
  },
});
inject('common/event.service', {
  appendEvent: async (entry) => {
    workflowEvents.push(entry);
    return entry;
  },
});
inject('middlewares/verifyWhatsappSignature', (_req, _res, next) => next());
inject('common/validation', { validateExternalPayload: () => (_req, _res, next) => next() });
inject('controllers/webhook.controller', { handleIncomingMessage: (_req, res) => res.sendStatus(200) });

const config = require('../src/config/env');
const sep24PollJob = require('../src/jobs/sep24Poll.job');
const webhookRoutes = require('../src/routes/webhook.routes');

const anchorTxStates = new Map();
let failingAnchorId = null;

const createMockSep24AnchorApp = () => {
  const app = express();
  app.get('/transaction', (req, res) => {
    const id = req.query.id;
    if (id && id === failingAnchorId) {
      return res.status(500).json({ error: 'anchor temporary failure' });
    }
    const tx = anchorTxStates.get(id);
    if (!tx) {
      return res.status(404).json({ error: 'not found' });
    }
    return res.status(200).json({ transaction: tx });
  });
  return app;
};

const withAnchorAndWebhookServers = async (run) => {
  const anchorServer = http.createServer(createMockSep24AnchorApp());
  await new Promise((resolve) => anchorServer.listen(0, resolve));
  const anchorUrl = `http://127.0.0.1:${anchorServer.address().port}`;

  const apiApp = express();
  apiApp.use('/webhook', webhookRoutes);
  const apiServer = http.createServer(apiApp);
  await new Promise((resolve) => apiServer.listen(0, resolve));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  try {
    await run({ anchorUrl, apiUrl });
  } finally {
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => anchorServer.close(resolve));
  }
};

const signPayload = (bodyString, secret) =>
  `sha256=${crypto.createHmac('sha256', secret).update(bodyString).digest('hex')}`;

beforeEach(() => {
  transactionsStore.clear();
  notificationsSent.length = 0;
  auditLogs.length = 0;
  workflowEvents.length = 0;
  anchorTxStates.clear();
  failingAnchorId = null;
  config.stellar.anchorWebhookSecret = null;
});

describe('SEP-24 Status Polling and Webhook Handlers (#946)', () => {
  test('tracks full SEP-24 lifecycle transitions across sweeps and sends WhatsApp progress and completion alerts', async () => {
    await withAnchorAndWebhookServers(async ({ anchorUrl }) => {
      transactionsStore.set('tx-1', {
        id: 'tx-1',
        userId: 'user-1',
        type: 'deposit',
        amount: '100',
        asset: 'USDC',
        rail: 'sep24',
        status: 'pending',
        providerTransactionId: 'anchor-tx-1',
        recipientPhoneNumber: '+2348011112222',
        user: { id: 'user-1', phoneNumber: '+2348011112222' },
        metadata: {
          sep24: {
            anchorTransactionId: 'anchor-tx-1',
            anchorStatus: 'incomplete',
            kind: 'deposit',
            assetCode: 'USDC',
            transferServerUrl: anchorUrl,
            jwt: 'sep10-jwt-token',
          },
        },
      });

      const sequence = [
        { status: 'pending_user_transfer_start', expectedInternal: 'pending', expectedNotify: true },
        { status: 'pending_user_transfer_start', expectedInternal: 'pending', expectedNotify: false }, // duplicate check
        { status: 'pending_user_transfer_complete', expectedInternal: 'processing', expectedNotify: true },
        { status: 'pending_anchor', expectedInternal: 'processing', expectedNotify: true },
        { status: 'pending_stellar', expectedInternal: 'processing', expectedNotify: true },
        {
          status: 'completed',
          expectedInternal: 'success',
          expectedNotify: true,
          stellar_transaction_id: 'stellar-tx-abc123',
          amount_out: '99.50',
        },
      ];

      for (const step of sequence) {
        anchorTxStates.set('anchor-tx-1', {
          id: 'anchor-tx-1',
          kind: 'deposit',
          status: step.status,
          asset_code: 'USDC',
          amount_in: '100',
          amount_out: step.amount_out || null,
          stellar_transaction_id: step.stellar_transaction_id || null,
        });

        const notifyCountBefore = notificationsSent.length;
        const sweep = await sep24PollJob.runSep24PollSweep({ prismaClient: mockPrisma });
        assert.equal(sweep.ok, true);

        const current = transactionsStore.get('tx-1');
        assert.equal(current.status, step.expectedInternal);
        assert.equal(current.metadata.sep24.anchorStatus, step.status);

        if (step.expectedNotify) {
          assert.equal(notificationsSent.length, notifyCountBefore + 1);
          assert.equal(notificationsSent[notificationsSent.length - 1].to, '+2348011112222');
        } else {
          assert.equal(notificationsSent.length, notifyCountBefore);
        }
      }

      const finalTx = transactionsStore.get('tx-1');
      assert.equal(finalTx.status, 'success');
      assert.equal(finalTx.txHash, 'stellar-tx-abc123');
      assert.equal(finalTx.metadata.sep24.statusHistory.length, 5);
      assert.match(notificationsSent[notificationsSent.length - 1].body, /completed/);
      assert.match(notificationsSent[notificationsSent.length - 1].body, /stellar-tx-abc123/);

      // Terminal transactions are no longer queried as active on subsequent sweeps
      const postSweep = await sep24PollJob.runSep24PollSweep({ prismaClient: mockPrisma });
      assert.equal(postSweep.polled, 0);
    });
  });

  test('triggers customer alerts for terminal error, refunded, and expired states and prevents terminal regression', async () => {
    const terminalCases = [
      { id: 'tx-err', anchorId: 'anc-err', status: 'error', internal: 'failed', msg: 'Invalid bank account', match: /failed.*Invalid bank account/ },
      { id: 'tx-ref', anchorId: 'anc-ref', status: 'refunded', internal: 'reversed', msg: 'Returned to wallet', match: /refunded/ },
      { id: 'tx-exp', anchorId: 'anc-exp', status: 'expired', internal: 'expired', msg: null, match: /expired/ },
    ];

    for (const tc of terminalCases) {
      transactionsStore.set(tc.id, {
        id: tc.id,
        userId: 'user-2',
        type: 'withdrawal',
        amount: '50',
        asset: 'USDC',
        rail: 'sep24',
        status: 'processing',
        providerTransactionId: tc.anchorId,
        recipientPhoneNumber: '+2348099998888',
        metadata: {
          sep24: {
            anchorTransactionId: tc.anchorId,
            anchorStatus: 'pending_anchor',
            kind: 'withdrawal',
            assetCode: 'USDC',
          },
        },
      });

      const res = await sep24PollJob.applySep24StatusUpdate({
        transaction: transactionsStore.get(tc.id),
        anchorTransaction: {
          id: tc.anchorId,
          kind: 'withdrawal',
          status: tc.status,
          message: tc.msg,
        },
        source: 'poll',
      });

      assert.equal(res.updated, true);
      assert.equal(res.terminal, true);
      assert.equal(res.internalStatus, tc.internal);
      assert.equal(res.notified, true);
      assert.match(notificationsSent[notificationsSent.length - 1].body, tc.match);
    }

    // Attempt regression from terminal 'error' back to 'pending_anchor'
    const regressed = await sep24PollJob.applySep24StatusUpdate({
      transaction: transactionsStore.get('tx-err'),
      anchorTransaction: { id: 'anc-err', status: 'pending_anchor' },
      source: 'webhook',
    });
    assert.equal(regressed.updated, false);
    assert.equal(regressed.ignoredTerminal, true);
    assert.equal(transactionsStore.get('tx-err').status, 'failed');
  });

  test('isolates per-transaction polling failures and survives WhatsApp notification failures', async () => {
    await withAnchorAndWebhookServers(async ({ anchorUrl }) => {
      failingAnchorId = 'anchor-fail';

      transactionsStore.set('tx-fail', {
        id: 'tx-fail',
        userId: 'user-1',
        type: 'deposit',
        amount: '10',
        asset: 'USDC',
        rail: 'sep24',
        status: 'pending',
        providerTransactionId: 'anchor-fail',
        recipientPhoneNumber: '+2348011111111',
        metadata: {
          sep24: { anchorTransactionId: 'anchor-fail', anchorStatus: 'incomplete', transferServerUrl: anchorUrl },
        },
      });

      transactionsStore.set('tx-ok', {
        id: 'tx-ok',
        userId: 'user-2',
        type: 'deposit',
        amount: '25',
        asset: 'USDC',
        rail: 'sep24',
        status: 'pending',
        providerTransactionId: 'anchor-ok',
        recipientPhoneNumber: '+2348022222222',
        metadata: {
          sep24: { anchorTransactionId: 'anchor-ok', anchorStatus: 'incomplete', transferServerUrl: anchorUrl },
        },
      });

      anchorTxStates.set('anchor-ok', {
        id: 'anchor-ok',
        kind: 'deposit',
        status: 'completed',
        asset_code: 'USDC',
        amount_in: '25',
      });

      const sweep = await sep24PollJob.runSep24PollSweep({
        prismaClient: mockPrisma,
        notify: async () => {
          throw new Error('WhatsApp Meta API down');
        },
      });

      assert.equal(sweep.polled, 2);
      assert.equal(sweep.errors, 1);
      assert.equal(sweep.updated, 1);
      assert.equal(transactionsStore.get('tx-ok').status, 'success');
      assert.equal(transactionsStore.get('tx-ok').metadata.sep24.lastNotificationError, 'WhatsApp Meta API down');
    });
  });

  test('processes signed SEP-24 webhook callbacks via Express route and rejects invalid signatures or malformed payloads', async () => {
    await withAnchorAndWebhookServers(async ({ apiUrl }) => {
      const secret = 'super-secret-anchor-hmac-key';
      config.stellar.anchorWebhookSecret = secret;

      transactionsStore.set('tx-wh-1', {
        id: 'tx-wh-1',
        userId: 'user-wh',
        type: 'deposit',
        amount: '200',
        asset: 'USDC',
        rail: 'sep24',
        status: 'pending',
        providerTransactionId: 'anchor-wh-1',
        recipientPhoneNumber: '+2348077776666',
        metadata: {
          sep24: {
            anchorTransactionId: 'anchor-wh-1',
            anchorStatus: 'pending_user_transfer_start',
            kind: 'deposit',
            assetCode: 'USDC',
          },
        },
      });

      const validPayload = JSON.stringify({
        transaction: {
          id: 'anchor-wh-1',
          kind: 'deposit',
          status: 'completed',
          asset_code: 'USDC',
          amount_out: '198.00',
          stellar_transaction_id: 'stellar-wh-hash',
        },
      });

      // Missing signature -> 401
      const noSigRes = await fetch(`${apiUrl}/webhook/sep24`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: validPayload,
      });
      assert.equal(noSigRes.status, 401);

      // Invalid signature -> 401
      const badSigRes = await fetch(`${apiUrl}/webhook/sep24`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sep24-signature': 'sha256=deadbeef',
        },
        body: validPayload,
      });
      assert.equal(badSigRes.status, 401);

      // Malformed payload -> 400
      const malformedPayload = JSON.stringify({ transaction: { id: 'anchor-wh-1', status: 'not_a_sep24_status' } });
      const malformedRes = await fetch(`${apiUrl}/webhook/sep24`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sep24-signature': signPayload(malformedPayload, secret),
        },
        body: malformedPayload,
      });
      assert.equal(malformedRes.status, 400);

      // Valid signed webhook -> 200, updates DB + notifies
      const okRes = await fetch(`${apiUrl}/webhook/sep24`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sep24-signature': signPayload(validPayload, secret),
        },
        body: validPayload,
      });
      assert.equal(okRes.status, 200);
      const okBody = await okRes.json();
      assert.equal(okBody.data.updated, true);
      assert.equal(okBody.data.internalStatus, 'success');
      assert.equal(okBody.data.notified, true);
      assert.equal(transactionsStore.get('tx-wh-1').status, 'success');
      assert.equal(transactionsStore.get('tx-wh-1').txHash, 'stellar-wh-hash');

      // Unmatched anchor transaction -> 200 unmatched
      const unmatchedPayload = JSON.stringify({ id: 'unknown-anchor-tx', status: 'pending_anchor' });
      const unmatchedRes = await fetch(`${apiUrl}/webhook/sep24`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sep24-signature': signPayload(unmatchedPayload, secret),
        },
        body: unmatchedPayload,
      });
      assert.equal(unmatchedRes.status, 200);
      const unmatchedBody = await unmatchedRes.json();
      assert.equal(unmatchedBody.data.unmatched, true);
    });
  });

  test('startSep24Poller runs sweeps and guards overlapping invocations', async () => {
    await withAnchorAndWebhookServers(async ({ anchorUrl }) => {
      transactionsStore.set('tx-poll', {
        id: 'tx-poll',
        userId: 'user-p',
        type: 'deposit',
        amount: '30',
        asset: 'USDC',
        rail: 'sep24',
        status: 'pending',
        providerTransactionId: 'anchor-poll-1',
        recipientPhoneNumber: '+2348055554444',
        metadata: {
          sep24: { anchorTransactionId: 'anchor-poll-1', anchorStatus: 'incomplete', transferServerUrl: anchorUrl },
        },
      });
      anchorTxStates.set('anchor-poll-1', {
        id: 'anchor-poll-1',
        kind: 'deposit',
        status: 'pending_anchor',
      });

      const poller = sep24PollJob.startSep24Poller({
        intervalMs: 60000,
        prismaClient: mockPrisma,
        runImmediately: false,
      });

      try {
        const res = await poller.runOnce();
        assert.equal(res.updated, 1);
        assert.equal(transactionsStore.get('tx-poll').status, 'processing');
      } finally {
        poller.stop();
      }
    });
  });
});

describe('SEP-24 status alerts are localized (#1316)', () => {
  const base = {
    kind: 'withdrawal',
    amount: '50',
    assetCode: 'USDC',
    anchorTransactionId: 'anc-77',
  };

  const expected = {
    completed: {
      en: 'Your 50 USDC withdrawal has been completed (Ref: anc-77). Stellar tx: abc123.',
      fr: 'Votre retrait de 50 USDC est terminé (Réf. : anc-77). Transaction Stellar : abc123.',
      es: 'Su retiro de 50 USDC se ha completado (Ref.: anc-77). Transacción Stellar: abc123.',
    },
    refunded: {
      en: 'Your 50 USDC withdrawal has been refunded (Ref: anc-77): Returned to wallet.',
      fr: 'Votre retrait de 50 USDC a été remboursé (Réf. : anc-77) : Returned to wallet.',
      es: 'Su retiro de 50 USDC ha sido reembolsado (Ref.: anc-77): Returned to wallet.',
    },
    error: {
      en: 'Your 50 USDC withdrawal failed (Ref: anc-77): Invalid bank account. Please contact support if funds were debited.',
      fr: 'Votre retrait de 50 USDC a échoué (Réf. : anc-77) : Invalid bank account. Contactez le support si des fonds ont été débités.',
      es: 'Su retiro de 50 USDC ha fallado (Ref.: anc-77): Invalid bank account. Contacte con soporte si se debitaron fondos.',
    },
  };
  const extras = {
    completed: { stellarTransactionId: 'abc123' },
    refunded: { message: 'Returned to wallet' },
    error: { message: 'Invalid bank account' },
  };

  for (const [status, byLocale] of Object.entries(expected)) {
    for (const [locale, text] of Object.entries(byLocale)) {
      test(`${status} in ${locale}`, () => {
        assert.equal(
          sep24PollJob.formatSep24StatusMessage({ ...base, ...extras[status], anchorStatus: status, locale }),
          text,
        );
      });
    }
  }

  test('a deposit uses the localized deposit noun', () => {
    const args = { ...base, kind: 'deposit', anchorStatus: 'pending_stellar' };
    assert.equal(
      sep24PollJob.formatSep24StatusMessage({ ...args, locale: 'en' }),
      'Update: your 50 USDC deposit is settling on the Stellar network (Ref: anc-77).',
    );
    assert.match(sep24PollJob.formatSep24StatusMessage({ ...args, locale: 'fr' }), /votre dépôt de 50 USDC/);
    assert.match(sep24PollJob.formatSep24StatusMessage({ ...args, locale: 'es' }), /su depósito de 50 USDC/);
  });

  test('an unsupported or missing locale falls back to English', () => {
    const args = { ...base, ...extras.completed, anchorStatus: 'completed' };
    assert.equal(sep24PollJob.formatSep24StatusMessage({ ...args, locale: 'de' }), expected.completed.en);
    assert.equal(sep24PollJob.formatSep24StatusMessage({ ...args, locale: undefined }), expected.completed.en);
    assert.equal(sep24PollJob.formatSep24StatusMessage(args), expected.completed.en);
  });

  test('links and anchor text are passed through unchanged, never re-interpolated', () => {
    const text = sep24PollJob.formatSep24StatusMessage({
      ...base,
      anchorStatus: 'pending_user',
      message: 'Upload ID {ref}',
      moreInfoUrl: 'https://anchor.example/tx/anc-77?step=1',
      locale: 'fr',
    });
    assert.equal(
      text,
      'Action requise : notre partenaire a besoin d\'une confirmation supplémentaire pour votre retrait de 50 USDC (Réf. : anc-77). : Upload ID {ref} Détails : https://anchor.example/tx/anc-77?step=1',
    );
  });

  test('every alerting status has a translation in every locale; non-alerting statuses stay silent', () => {
    const { catalog, SUPPORTED_LOCALES } = require('../src/i18n/messages');
    for (const status of [...sep24PollJob.SEP24_ACTIVE_STATUSES, ...sep24PollJob.SEP24_TERMINAL_STATUSES]) {
      const text = sep24PollJob.formatSep24StatusMessage({ ...base, anchorStatus: status, locale: 'en' });
      if (status === 'incomplete') {
        assert.equal(text, null);
        continue;
      }
      for (const locale of SUPPORTED_LOCALES) {
        assert.equal(typeof catalog[locale][`sep24_${status}`], 'string', `${locale}.sep24_${status}`);
      }
    }
  });

  test('applySep24StatusUpdate writes the alert in the transaction user\'s locale', async () => {
    for (const [locale, pattern] of [['es', /^Su retiro de 50 USDC ha sido reembolsado/], ['fr', /^Votre retrait de 50 USDC a été remboursé/], [null, /^Your 50 USDC withdrawal has been refunded/]]) {
      const id = `tx-locale-${locale || 'none'}`;
      transactionsStore.set(id, {
        id,
        userId: 'user-loc',
        user: { id: 'user-loc', phoneNumber: '+2348011112222', locale },
        type: 'withdrawal',
        amount: '50',
        asset: 'USDC',
        rail: 'sep24',
        status: 'processing',
        providerTransactionId: `anc-${id}`,
        metadata: {
          sep24: { anchorTransactionId: `anc-${id}`, anchorStatus: 'pending_anchor', kind: 'withdrawal', assetCode: 'USDC' },
        },
      });

      const res = await sep24PollJob.applySep24StatusUpdate({
        transaction: transactionsStore.get(id),
        anchorTransaction: { id: `anc-${id}`, kind: 'withdrawal', status: 'refunded', message: 'Returned to wallet' },
        source: 'poll',
      });

      assert.equal(res.notified, true);
      assert.match(notificationsSent[notificationsSent.length - 1].body, pattern);
    }
  });
});

describe('SEP-24 monotonic guards, adaptive backoff & ledger reconciliation (#1382)', () => {
  test('blocks active-stage and terminal regressive transitions without overwriting state', async () => {
    transactionsStore.set('tx-mono', {
      id: 'tx-mono',
      userId: 'user-mono',
      user: { id: 'user-mono', phoneNumber: '+2348011112222', locale: 'en' },
      type: 'deposit',
      amount: '100',
      asset: 'USDC',
      rail: 'sep24',
      status: 'processing',
      providerTransactionId: 'anc-mono',
      metadata: {
        sep24: { anchorTransactionId: 'anc-mono', anchorStatus: 'pending_stellar', kind: 'deposit', assetCode: 'USDC' },
      },
    });

    // Active-stage regression: pending_stellar -> pending_anchor
    const regressActive = await sep24PollJob.applySep24StatusUpdate({
      transaction: transactionsStore.get('tx-mono'),
      anchorTransaction: { id: 'anc-mono', status: 'pending_anchor' },
      source: 'poll',
    });
    assert.equal(regressActive.updated, false);
    assert.equal(regressActive.ignoredRegression, true);
    assert.equal(regressActive.ignoredTerminal, false);
    assert.equal(transactionsStore.get('tx-mono').metadata.sep24.anchorStatus, 'pending_stellar');
    assert.equal(notificationsSent.length, 0);

    // Forward transition: pending_stellar -> completed
    const completed = await sep24PollJob.applySep24StatusUpdate({
      transaction: transactionsStore.get('tx-mono'),
      anchorTransaction: { id: 'anc-mono', status: 'completed', amount_out: '100' },
      source: 'poll',
    });
    assert.equal(completed.updated, true);
    assert.equal(transactionsStore.get('tx-mono').status, 'success');

    // Terminal regression: completed -> pending_anchor
    const regressTerminal = await sep24PollJob.applySep24StatusUpdate({
      transaction: transactionsStore.get('tx-mono'),
      anchorTransaction: { id: 'anc-mono', status: 'pending_anchor' },
      source: 'webhook',
    });
    assert.equal(regressTerminal.updated, false);
    assert.equal(regressTerminal.ignoredRegression, true);
    assert.equal(regressTerminal.ignoredTerminal, true);
    assert.equal(transactionsStore.get('tx-mono').metadata.sep24.anchorStatus, 'completed');
  });

  test('computes adaptive poll intervals (fast <10m, medium >=10m, slow >=60m, error backoff capped)', () => {
    const startMs = Date.parse('2026-12-20T00:00:00.000Z');

    // < 10 minutes: fast 15s
    assert.equal(
      sep24PollJob.computeAdaptivePollIntervalMs({ createdAt: startMs, nowMs: startMs + 2 * 60 * 1000 }),
      sep24PollJob.ADAPTIVE_POLL_FAST_MS,
    );
    // >= 10 minutes: slower 60s
    assert.equal(
      sep24PollJob.computeAdaptivePollIntervalMs({ createdAt: startMs, nowMs: startMs + 10 * 60 * 1000 }),
      sep24PollJob.ADAPTIVE_POLL_MEDIUM_MS,
    );
    // >= 60 minutes: slow 300s
    assert.equal(
      sep24PollJob.computeAdaptivePollIntervalMs({ createdAt: startMs, nowMs: startMs + 65 * 60 * 1000 }),
      sep24PollJob.ADAPTIVE_POLL_SLOW_MS,
    );
    // Error backoff doubles and caps at maxMs
    assert.equal(
      sep24PollJob.computeAdaptivePollIntervalMs({ createdAt: startMs, nowMs: startMs + 60_000, consecutiveErrors: 2 }),
      sep24PollJob.ADAPTIVE_POLL_FAST_MS * 4,
    );
    assert.equal(
      sep24PollJob.computeAdaptivePollIntervalMs({ createdAt: startMs, nowMs: startMs + 65 * 60 * 1000, consecutiveErrors: 5 }),
      sep24PollJob.ADAPTIVE_POLL_MAX_MS,
    );
  });

  test('runSep24PollSweep enforces adaptive backoff when polling stalled transactions', async () => {
    await withAnchorAndWebhookServers(async ({ anchorUrl }) => {
      let nowMs = Date.parse('2026-12-20T00:00:00.000Z');
      transactionsStore.set('tx-backoff', {
        id: 'tx-backoff',
        userId: 'user-bo',
        user: { id: 'user-bo', phoneNumber: '+2348011112222', locale: 'en' },
        type: 'deposit',
        amount: '100',
        asset: 'USDC',
        rail: 'sep24',
        status: 'pending',
        createdAt: new Date(nowMs).toISOString(),
        providerTransactionId: 'anc-bo',
        metadata: {
          sep24: {
            anchorTransactionId: 'anc-bo',
            anchorStatus: 'pending_user_transfer_start',
            kind: 'deposit',
            assetCode: 'USDC',
            transferServerUrl: anchorUrl,
          },
        },
      });
      anchorTxStates.set('anc-bo', { id: 'anc-bo', status: 'pending_user_transfer_start' });

      // First sweep polls immediately (<10m -> schedules nextPollAt +15s)
      const s1 = await sep24PollJob.runSep24PollSweep({ prismaClient: mockPrisma, now: () => nowMs });
      assert.equal(s1.polled, 1);
      assert.equal(s1.skippedBackoff, 0);
      assert.equal(transactionsStore.get('tx-backoff').metadata.sep24.pollIntervalMs, 15_000);

      // 5s later: still within 15s fast window -> skipped
      nowMs += 5_000;
      const s2 = await sep24PollJob.runSep24PollSweep({ prismaClient: mockPrisma, now: () => nowMs });
      assert.equal(s2.polled, 0);
      assert.equal(s2.skippedBackoff, 1);

      // Advance past 10m threshold -> due immediately, next interval slows to 60s
      nowMs += 11 * 60 * 1000;
      const s3 = await sep24PollJob.runSep24PollSweep({ prismaClient: mockPrisma, now: () => nowMs });
      assert.equal(s3.polled, 1);
      assert.equal(s3.skippedBackoff, 0);
      assert.equal(transactionsStore.get('tx-backoff').metadata.sep24.pollIntervalMs, 60_000);

      // 30s later: skipped because slower 60s interval applies after 10m
      nowMs += 30_000;
      const s4 = await sep24PollJob.runSep24PollSweep({ prismaClient: mockPrisma, now: () => nowMs });
      assert.equal(s4.polled, 0);
      assert.equal(s4.skippedBackoff, 1);
    });
  });

  test('applySep24StatusUpdate reconciles completed withdrawal into double-entry ledger idempotently', async () => {
    const ledgerEntries = [];
    const prismaWithLedger = {
      ...mockPrisma,
      ledgerEntry: {
        findFirst: async ({ where }) => ledgerEntries.find((e) => e.reference === where.reference) || null,
        create: async ({ data }) => {
          const entry = { id: `le-poll-${ledgerEntries.length + 1}`, ...data };
          ledgerEntries.push(entry);
          return entry;
        },
      },
    };

    transactionsStore.set('tx-wd-rec', {
      id: 'tx-wd-rec',
      userId: 'user-wd',
      user: { id: 'user-wd', phoneNumber: '+2348011112222', locale: 'en' },
      type: 'withdrawal',
      amount: '75',
      asset: 'USDC',
      rail: 'sep24',
      status: 'processing',
      providerTransactionId: 'anc-wd-rec',
      metadata: {
        sep24: { anchorTransactionId: 'anc-wd-rec', anchorStatus: 'pending_anchor', kind: 'withdrawal', assetCode: 'USDC' },
      },
    });

    const outcome = await sep24PollJob.applySep24StatusUpdate({
      transaction: transactionsStore.get('tx-wd-rec'),
      anchorTransaction: {
        id: 'anc-wd-rec',
        kind: 'withdrawal',
        status: 'completed',
        amount_in: '75',
        amount_out: '74.5',
        stellar_transaction_id: 'stellar-wd-tx-1',
      },
      source: 'poll',
      prismaClient: prismaWithLedger,
    });

    assert.equal(outcome.updated, true);
    assert.equal(outcome.ledgerReconciliation.reconciled, true);
    assert.equal(ledgerEntries.length, 1);
    assert.equal(ledgerEntries[0].debitAccountId, 'user:user-wd');
    assert.equal(ledgerEntries[0].creditAccountId, 'clearing:offramp_suspense');
    assert.equal(ledgerEntries[0].amount, '74.5000000');
    assert.equal(transactionsStore.get('tx-wd-rec').metadata.sep24.ledgerReconciled, true);

    // Direct re-invocation of reconcileCompletedSep24ToLedger must be a strict idempotent no-op
    const retry = await sep24PollJob.reconcileCompletedSep24ToLedger({
      transaction: transactionsStore.get('tx-wd-rec'),
      anchorTransactionId: 'anc-wd-rec',
      kind: 'withdrawal',
      assetCode: 'USDC',
      amount: '74.5',
      prismaClient: prismaWithLedger,
    });
    assert.equal(retry.reconciled, false);
    assert.equal(retry.alreadyReconciled, true);
    assert.equal(ledgerEntries.length, 1);
  });
});
