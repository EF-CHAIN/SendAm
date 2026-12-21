'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  verifyLedgerBalance,
  buildDrillReport,
  runRestoreDrill,
} = require('../scripts/verify-restore-drill');

test('buildDrillReport returns structured JSON metrics summary', () => {
  const report = buildDrillReport({
    durationMs: 4250,
    tableCounts: { User: 10, Wallet: 10, Transaction: 25 },
    ledgerBalanced: true,
  });

  assert.equal(report.durationMs, 4250);
  assert.deepEqual(report.tableCounts, { User: 10, Wallet: 10, Transaction: 25 });
  assert.equal(report.ledgerBalanced, true);
  assert.equal(report.passed, true);
});

test('verifyLedgerBalance returns balanced=true when LedgerEntry table is absent', async () => {
  const client = {
    query: async () => ({ rows: [{ exists: false }] }),
  };
  const result = await verifyLedgerBalance(client);
  assert.equal(result.checked, false);
  assert.equal(result.balanced, true);
});

test('verifyLedgerBalance detects balanced and imbalanced double-entry ledgers', async () => {
  const balancedClient = {
    query: async (sql) => {
      if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
      return { rows: [{ totalEntries: 6, imbalance: 0 }] };
    },
  };
  const balanced = await verifyLedgerBalance(balancedClient);
  assert.equal(balanced.checked, true);
  assert.equal(balanced.balanced, true);
  assert.equal(balanced.totalEntries, 6);

  const imbalancedClient = {
    query: async (sql) => {
      if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
      return { rows: [{ totalEntries: 5, imbalance: 12.5 }] };
    },
  };
  const imbalanced = await verifyLedgerBalance(imbalancedClient);
  assert.equal(imbalanced.checked, true);
  assert.equal(imbalanced.balanced, false);
  assert.equal(imbalanced.imbalance, 12.5);
});

test('runRestoreDrill throws with failed report when double-entry ledger is imbalanced', async () => {
  const validateDbPath = require.resolve('../scripts/validate-production-db');
  const drillPath = require.resolve('../scripts/verify-restore-drill');
  const prevValidateDb = require.cache[validateDbPath];

  require.cache[validateDbPath] = {
    id: validateDbPath,
    filename: validateDbPath,
    loaded: true,
    exports: { validateDatabase: async () => ({ valid: true }) },
  };
  delete require.cache[drillPath];

  try {
    const { runRestoreDrill: runWithMock } = require('../scripts/verify-restore-drill');
    const now = new Date('2026-12-20T10:00:00.000Z');
    const clientFactory = () => ({
      connect: async () => {},
      end: async () => {},
      query: async (sql) => {
        if (sql.includes('count(*)::int AS count FROM "User"')) return { rows: [{ count: 2 }] };
        if (sql.includes('count(*)::int AS count FROM "Wallet"')) return { rows: [{ count: 2 }] };
        if (sql.includes('count(*)::int AS count FROM "Transaction"')) return { rows: [{ count: 4 }] };
        if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
        if (sql.includes('LedgerEntry')) return { rows: [{ totalEntries: 4, imbalance: 5 }] };
        if (sql.includes('encryptedSecretKey')) return { rows: [] };
        return { rows: [] };
      },
    });

    await assert.rejects(
      () => runWithMock({
        env: {
          DATABASE_URL: 'postgresql://local/test',
          LATEST_BACKUP_COMPLETED_AT: '2026-12-20T09:30:00.000Z',
        },
        now,
        clientFactory,
        decrypt: (v) => v,
      }),
      (err) => {
        assert.match(err.message, /Double-entry ledger verification failed/i);
        assert.equal(err.report.ledgerBalanced, false);
        assert.equal(err.report.passed, false);
        assert.deepEqual(err.report.tableCounts, { User: 2, Wallet: 2, Transaction: 4 });
        assert.equal(typeof err.report.durationMs, 'number');
        return true;
      }
    );
  } finally {
    if (prevValidateDb) require.cache[validateDbPath] = prevValidateDb;
    else delete require.cache[validateDbPath];
    delete require.cache[drillPath];
  }
});

test('runRestoreDrill returns passed report with durationMs, tableCounts, and ledgerBalanced', async () => {
  const validateDbPath = require.resolve('../scripts/validate-production-db');
  const drillPath = require.resolve('../scripts/verify-restore-drill');
  const prevValidateDb = require.cache[validateDbPath];

  require.cache[validateDbPath] = {
    id: validateDbPath,
    filename: validateDbPath,
    loaded: true,
    exports: { validateDatabase: async () => ({ valid: true }) },
  };
  delete require.cache[drillPath];

  try {
    const { runRestoreDrill: runWithMock } = require('../scripts/verify-restore-drill');
    const now = new Date('2026-12-20T10:00:00.000Z');
    const clientFactory = () => ({
      connect: async () => {},
      end: async () => {},
      query: async (sql) => {
        if (sql.includes('count(*)::int AS count FROM "User"')) return { rows: [{ count: 3 }] };
        if (sql.includes('count(*)::int AS count FROM "Wallet"')) return { rows: [{ count: 3 }] };
        if (sql.includes('count(*)::int AS count FROM "Transaction"')) return { rows: [{ count: 7 }] };
        if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
        if (sql.includes('LedgerEntry')) return { rows: [{ totalEntries: 14, imbalance: 0 }] };
        if (sql.includes('encryptedSecretKey')) return { rows: [] };
        return { rows: [] };
      },
    });

    const report = await runWithMock({
      env: {
        DATABASE_URL: 'postgresql://local/test',
        LATEST_BACKUP_COMPLETED_AT: '2026-12-20T09:30:00.000Z',
      },
      now,
      clientFactory,
      decrypt: (v) => v,
    });

    assert.equal(report.passed, true);
    assert.equal(report.ledgerBalanced, true);
    assert.deepEqual(report.tableCounts, { User: 3, Wallet: 3, Transaction: 7 });
    assert.equal(report.durationMs, 0);
  } finally {
    if (prevValidateDb) require.cache[validateDbPath] = prevValidateDb;
    else delete require.cache[validateDbPath];
    delete require.cache[drillPath];
  }
});
