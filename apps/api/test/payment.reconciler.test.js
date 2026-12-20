const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// ---------------------------------------------------------------------------
// Mock config/stellar and wallet/stellar.adapter before requiring the SUT
// so the Stellar SDK (not installed locally) is never touched.
// ---------------------------------------------------------------------------
const injectMock = (relativeFromSrc, factory) => {
  const abs = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports: factory() };
};

injectMock('config/stellar', () => ({ server: {}, StellarSdk: {} }));
injectMock('config/horizon', () => ({ isHorizonWriteUncertain: () => false, attachHorizonResilience: () => {} }));
injectMock('config/env', () => ({ stellar: { network: 'testnet', usdcIssuer: 'ISSUER' } }));
injectMock('utils/logger', () => ({ info: () => {}, warn: () => {}, error: () => {} }));
injectMock('wallet/stellar.adapter', () => ({
  getTransactionUrl: (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
}));

const {
  reconcileStaleTransactions,
  listLedgerDiscrepancies,
  listStuckPayments,
  operatorResolveStuckPayment,
} = require('../src/payment/payment.reconciler');


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// A transaction old enough to be picked up by reconciliation (past staleAgeMs)
// but recent enough that its ledger sequence window is still open (< 5 min).
const recentPendingTx = (overrides = {}) => ({
  id: 'tx_100',
  status: 'pending',
  amount: '10',
  txHash: 'hash_abc',
  createdAt: new Date(Date.now() - 6 * 60 * 1000), // 6 min old — past staleAgeMs(5m)
  metadata: {},
  user: { wallets: [{ publicKey: 'G_SENDER' }] },
  ...overrides,
});

// A transaction old enough that its ledger sequence window is definitively
// closed (> LEDGER_SEQUENCE_WINDOW_MS = 5 min) AND past max stale age (> 15m).
const expiredTx = (overrides = {}) => ({
  id: 'tx_old',
  status: 'pending',
  amount: '50',
  txHash: 'hash_old',
  createdAt: new Date(Date.now() - 30 * 60 * 1000), // 30 min old
  metadata: {},
  user: { wallets: [{ publicKey: 'G_SENDER' }] },
  ...overrides,
});

// `ledgerClosedAt` is the close time of the latest ledger Horizon reports;
// it defaults to now. Pass `ledgerClosedAt: 'error'` to make that lookup fail.
const makeHorizon = ({ txResult, payments = [], ledgerClosedAt = new Date() } = {}) => ({
  transactions: () => ({
    transaction: () => ({
      call: async () => {
        if (txResult === 'found') return { successful: true };
        if (txResult === 'failed') return { successful: false };
        if (txResult === '429' || txResult === '503') {
          throw Object.assign(new Error(`Request failed with status code ${txResult}`), { response: { status: Number(txResult) } });
        }
        throw { response: { status: 404 } };
      },
    }),
  }),
  ledgers: () => ({
    order: () => ({
      limit: () => ({
        call: async () => {
          if (ledgerClosedAt === 'error') throw new Error('socket hang up');
          return { records: [{ closed_at: new Date(ledgerClosedAt).toISOString() }] };
        },
      }),
    }),
  }),
  payments: () => ({
    forAccount: () => ({
      order: () => ({ limit: () => ({ call: async () => ({ records: payments }) }) }),
    }),
  }),
});

const makePrisma = (txList) => {
  const updated = [];
  const map = new Map(txList.map((t) => [t.id, { ...t }]));
  return {
    _updated: updated,
    transaction: {
      findMany: async () => Array.from(map.values()),
      findUnique: async ({ where }) => map.get(where.id) || null,
      update: async (args) => {
        updated.push(args);
        const cur = map.get(args.where.id) || {};
        const res = { ...cur, ...args.data };
        map.set(args.where.id, res);
        return res;
      },
      updateMany: async (args) => {
        updated.push(args);
        const item = map.get(args.where.id);
        if (item) {
          Object.assign(item, args.data, {
            metadata: { ...(item.metadata || {}), ...(args.data.metadata || {}) },
          });
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
  };
};

// ---------------------------------------------------------------------------
// Confirmed: Horizon returns successful=true → success + receipt callback
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: txHash confirmed on Horizon → success', async () => {
  const prisma = makePrisma([recentPendingTx()]);
  const transitions = [];

  await reconcileStaleTransactions({
    prisma,
    horizonServer: makeHorizon({ txResult: 'found' }),
    onTransition: async (tx, toState) => transitions.push([tx.id, toState]),
  });

  assert.equal(prisma._updated.length, 1);
  assert.equal(prisma._updated[0].data.status, 'success');
  assert.ok(prisma._updated[0].data.explorerUrl.includes('hash_abc'));
  assert.ok(prisma._updated[0].data.metadata.confirmedAt, 'confirmedAt must be recorded');
  assert.deepEqual(transitions, [['tx_100', 'success']]);
});

// ---------------------------------------------------------------------------
// Ledger-backed failure: Horizon returns successful=false → failed immediately
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: txHash on ledger but successful=false → failed', async () => {
  const prisma = makePrisma([recentPendingTx()]);

  await reconcileStaleTransactions({
    prisma,
    horizonServer: makeHorizon({ txResult: 'failed' }),
  });

  assert.equal(prisma._updated[0].data.status, 'failed');
  assert.match(prisma._updated[0].data.metadata.reconciliationError, /unsuccessful/);
});

// ---------------------------------------------------------------------------
// Transient 404: window still open → no update, retry next cycle
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: Horizon 404 while ledger sequence window is open → no status change (retry)', async () => {
  // Use a 2-min-old tx with staleAgeMs=1min so it's stale but window still open.
  const freshTx = recentPendingTx({
    id: 'tx_fresh2',
    createdAt: new Date(Date.now() - 2 * 60 * 1000), // 2 min old
  });
  const prisma = makePrisma([freshTx]);

  await reconcileStaleTransactions({
    prisma,
    staleAgeMs: 1 * 60 * 1000, // 1 min stale cutoff — tx is 2 min old, so it qualifies
    horizonServer: makeHorizon({ txResult: '404' }),
  });

  // No update — 404 is transient because ledger sequence window (5 min) hasn't closed yet
  assert.equal(prisma._updated.length, 0, 'pending tx must NOT be updated while window is open');
});

// ---------------------------------------------------------------------------
// Expired: 404 + ledger sequence window closed → expired (not failed)
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: Horizon 404 after ledger sequence window closed → expired', async () => {
  const prisma = makePrisma([expiredTx()]);

  await reconcileStaleTransactions({
    prisma,
    horizonServer: makeHorizon({ txResult: '404' }),
  });

  assert.equal(prisma._updated[0].data.status, 'expired');
  assert.equal(
    prisma._updated[0].data.metadata.reconciliationError,
    'ledger_sequence_expired',
    'reason must be ledger_sequence_expired, not a wall-clock message',
  );
  assert.ok(prisma._updated[0].data.metadata.expiredAt);
});

// ---------------------------------------------------------------------------
// maxTime boundary: expiry follows the latest closed ledger, not the local clock
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: Horizon 404 is only conclusive once a ledger closes past the window', async () => {
  const lastWrite = new Date(Date.now() - 30 * 60 * 1000);
  const windowEnd = lastWrite.getTime() + 5 * 60 * 1000;
  const cases = [
    { name: 'ledger still before the window end', ledgerClosedAt: windowEnd - 1000, expected: undefined },
    { name: 'ledger exactly at the window end', ledgerClosedAt: windowEnd, expected: undefined },
    { name: 'ledger past the window end', ledgerClosedAt: windowEnd + 1000, expected: 'expired' },
  ];

  for (const { name, ledgerClosedAt, expected } of cases) {
    const prisma = makePrisma([expiredTx({ createdAt: lastWrite, updatedAt: lastWrite })]);

    await reconcileStaleTransactions({
      prisma,
      horizonServer: makeHorizon({ txResult: '404', ledgerClosedAt }),
    });

    assert.equal(prisma._updated[0]?.data.status, expected, name);
  }
});

// ---------------------------------------------------------------------------
// Retried payment: the window runs from the last write, not from createdAt
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: Horizon 404 on a payment rewritten 1 min ago → no change even if created long ago', async () => {
  const prisma = makePrisma([expiredTx({ updatedAt: new Date(Date.now() - 60 * 1000) })]);

  await reconcileStaleTransactions({
    prisma,
    horizonServer: makeHorizon({ txResult: '404' }),
  });

  assert.equal(prisma._updated.length, 0, 'a freshly rebuilt envelope may still land');
});

// ---------------------------------------------------------------------------
// Inconclusive Horizon answers never fail a payment that has a txHash
// ---------------------------------------------------------------------------
for (const txResult of ['429', '503']) {
  test(`reconcileStaleTransactions: Horizon ${txResult} on an old txHash → no status change`, async () => {
    const prisma = makePrisma([expiredTx()]);

    await reconcileStaleTransactions({
      prisma,
      horizonServer: makeHorizon({ txResult }),
    });

    assert.equal(prisma._updated.length, 0, `a ${txResult} says nothing about the transaction`);
  });
}

test('reconcileStaleTransactions: Horizon 404 but the latest ledger cannot be read → no status change', async () => {
  const prisma = makePrisma([expiredTx()]);

  await reconcileStaleTransactions({
    prisma,
    horizonServer: makeHorizon({ txResult: '404', ledgerClosedAt: 'error' }),
  });

  assert.equal(prisma._updated.length, 0, 'expiry cannot be proven without a ledger close time');
});

// ---------------------------------------------------------------------------
// The real SDK builder: only the HTTP client is stubbed, so a wrong method
// name on TransactionCallBuilder fails here instead of being hidden by a mock.
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: looks up the hash through the real Horizon SDK builder', async (t) => {
  const { Horizon } = require('@stellar/stellar-sdk');
  const requested = [];
  t.mock.method(Horizon.AxiosClient, 'get', async (url) => {
    requested.push(url);
    if (url.includes('/transactions/hash_old')) {
      return { data: { hash: 'hash_old', successful: true, created_at: '2026-12-01T00:00:00Z' } };
    }
    throw new Error(`unexpected request ${url}`);
  });
  const prisma = makePrisma([expiredTx()]);

  await reconcileStaleTransactions({
    prisma,
    horizonServer: new Horizon.Server('https://horizon-testnet.stellar.org'),
  });

  assert.deepEqual(requested, ['https://horizon-testnet.stellar.org/transactions/hash_old']);
  assert.equal(prisma._updated[0].data.status, 'success');
});

// ---------------------------------------------------------------------------
// No txHash path: match via payment history → success + receipt
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: no txHash, payment history match → success', async () => {
  const tx = expiredTx({ txHash: null, destination: 'G_RECIPIENT' });
  const prisma = makePrisma([tx]);
  const transitions = [];

  const horizonWithHistory = makeHorizon({
    payments: [{ type: 'payment', amount: '50', to: 'G_RECIPIENT', transaction_hash: 'hash_from_history' }],
  });

  await reconcileStaleTransactions({
    prisma,
    horizonServer: horizonWithHistory,
    onTransition: async (t, toState) => transitions.push([t.id, toState]),
  });

  assert.equal(prisma._updated[0].data.status, 'success');
  assert.equal(prisma._updated[0].data.txHash, 'hash_from_history');
  assert.deepEqual(transitions, [['tx_old', 'success']]);
});

// ---------------------------------------------------------------------------
// Max stale age: no Horizon evidence + window closed → failed (ledger_sequence_expired)
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: no txHash, no history, window closed, max stale exceeded → failed with ledger_sequence_expired', async () => {
  const tx = expiredTx({ txHash: null });
  const prisma = makePrisma([tx]);

  await reconcileStaleTransactions({
    prisma,
    staleAgeMs: 5 * 60 * 1000,
    horizonServer: makeHorizon(), // 404 for txHash (but txHash is null anyway), no payment history
  });

  assert.equal(prisma._updated[0].data.status, 'failed');
  assert.equal(
    prisma._updated[0].data.metadata.reconciliationError,
    'ledger_sequence_expired',
  );
  assert.ok(prisma._updated[0].data.metadata.failedAt);
});

// ---------------------------------------------------------------------------
// Premature settlement prevention: window still open + no match → no update
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: no match found, window still open → no premature failure', async () => {
  const tx = recentPendingTx({ txHash: null, createdAt: new Date(Date.now() - 2 * 60 * 1000) });
  const prisma = makePrisma([tx]);

  await reconcileStaleTransactions({
    prisma,
    staleAgeMs: 1 * 60 * 1000,
    horizonServer: makeHorizon(),
  });

  assert.equal(prisma._updated.length, 0, 'must not fail a transaction while its window is still open');
});

// ---------------------------------------------------------------------------
// onTransition hook (#1276)
// ---------------------------------------------------------------------------
// Honours the status filter, so a second run only sees rows still open.
const makeStatefulPrisma = (tx) => {
  const prisma = makePrisma([tx]);
  const findAll = prisma.transaction.findMany;
  prisma.transaction.findMany = async ({ where }) =>
    (await findAll()).filter((row) => where.status.in.includes(row.status));
  return prisma;
};

const TRANSITION_CASES = [
  ['hash confirmed', recentPendingTx(), { txResult: 'found' }, 'success'],
  ['payment history match', expiredTx({ txHash: null }), { payments: [{ type: 'payment', amount: '50', transaction_hash: 'h' }] }, 'success'],
  ['unsuccessful on ledger', recentPendingTx(), { txResult: 'failed' }, 'failed'],
  ['hash not found after the window', expiredTx(), {}, 'expired'],
  ['no hash and no evidence', expiredTx({ txHash: null }), {}, 'failed'],
];

for (const [name, tx, horizon, toState] of TRANSITION_CASES) {
  test(`onTransition: ${name} → called once with ${toState}, not again on a second run`, async () => {
    const prisma = makeStatefulPrisma(tx);
    const calls = [];
    const run = () => reconcileStaleTransactions({
      prisma,
      horizonServer: makeHorizon(horizon),
      onTransition: async (updated, state) => calls.push([updated.id, updated.status, state]),
    });

    assert.equal((await run()).updatedCount, 1);
    assert.equal((await run()).updatedCount, 0);
    assert.deepEqual(calls, [[tx.id, toState, toState]]);
  });

  test(`onTransition: ${name} → a throwing callback keeps the ${toState} transition`, async () => {
    const prisma = makeStatefulPrisma(tx);
    const result = await reconcileStaleTransactions({
      prisma,
      horizonServer: makeHorizon(horizon),
      onTransition: async () => { throw new Error('callback down'); },
    });

    assert.equal(result.updatedCount, 1);
    assert.equal((await prisma.transaction.findUnique({ where: { id: tx.id } })).status, toState);
  });
}

test('onTransition: not called when another writer wins the compare-and-set', async () => {
  const prisma = makeStatefulPrisma(recentPendingTx());
  prisma.transaction.updateMany = async () => ({ count: 0 });
  const calls = [];
  await reconcileStaleTransactions({
    prisma,
    horizonServer: makeHorizon({ txResult: 'found' }),
    onTransition: async (...args) => calls.push(args),
  });
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Empty set: nothing to process
// ---------------------------------------------------------------------------
test('reconcileStaleTransactions: no stale transactions returns zero counts', async () => {
  const prisma = makePrisma([]);

  const result = await reconcileStaleTransactions({ prisma, horizonServer: makeHorizon() });

  assert.equal(result.processedCount, 0);
  assert.equal(result.updatedCount, 0);
});

test('listLedgerDiscrepancies detects unbalanced journal entries', async () => {
  const report = await listLedgerDiscrepancies({
    prisma: {
      journalEntry: {
        findMany: async () => [
          {
            id: 'entry_bad',
            eventType: 'payment.reserved',
            transactionId: 'tx_bad',
            postings: [
              { asset: 'XLM', amount: '-10.0000000' },
              { asset: 'XLM', amount: '9.0000000' },
            ],
          },
        ],
      },
    },
  });

  assert.equal(report.checkedCount, 1);
  assert.equal(report.discrepancyCount, 1);
  assert.equal(report.discrepancies[0].type, 'unbalanced_entry');
});

test('listStuckPayments returns ledger evidence and retry history', async () => {
  const result = await listStuckPayments({
    prisma: {
      transaction: {
        findMany: async () => [
          {
            id: 'tx_stuck',
            status: 'processing',
            createdAt: new Date(Date.now() - 60 * 60 * 1000),
            metadata: { retryHistory: [{ action: 'retry' }] },
            ledgerEntries: [{ id: 'entry_1', postings: [] }],
          },
        ],
      },
    },
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].retryHistory.length, 1);
  assert.equal(result[0].ledgerEvidence.length, 1);
});

test('operatorResolveStuckPayment requires reason and records retry action without settling twice', async () => {
  await assert.rejects(() => operatorResolveStuckPayment({
    prisma: {},
    transactionId: 'tx_stuck',
    action: 'retry',
    reason: '',
    adminId: 'admin_1',
  }), /reason/);

  const updates = [];
  const stuckTx = { id: 'tx_stuck', status: 'pending', metadata: {} };
  const prismaMock = {
    $transaction: async (fn) => fn({
      transaction: {
        findUnique: async ({ where }) => (where.id === stuckTx.id ? { ...stuckTx } : null),
        updateMany: async ({ data }) => {
          updates.push(data);
          Object.assign(stuckTx, data);
          return { count: 1 };
        },
      },
    }),
  };

  const updated = await operatorResolveStuckPayment({
    prisma: prismaMock,
    transactionId: 'tx_stuck',
    action: 'retry',
    reason: 'horizon timeout cleared',
    adminId: 'admin_1',
  });

  assert.equal(updated.status, 'processing');
  assert.equal(updates[0].metadata.retryHistory.length, 1);

  await assert.rejects(() => operatorResolveStuckPayment({
    prisma: {
      $transaction: async (fn) => fn({
        transaction: {
          findUnique: async () => ({ id: 'tx_done', status: 'success', metadata: {} }),
        },
      }),
    },
    transactionId: 'tx_done',
    action: 'retry',
    reason: 'checking duplicate',
    adminId: 'admin_1',
  }), /cannot be retried/);
});
