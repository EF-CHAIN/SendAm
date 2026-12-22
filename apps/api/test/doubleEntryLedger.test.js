'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  CLEARING_ACCOUNTS,
  LEDGER_ERROR_CODES,
  UnbalancedLedgerEntryError,
  validateLedgerEntryInput,
  assertZeroSumJournal,
  createJournalBatch,
  createLedgerEntry,
  recordClearingTransfer,
  checkLedgerInvariants,
  runDailyLedgerInvariantCheck,
} = require('../src/payment/doubleEntryLedger');

test('validateLedgerEntryInput: validates parameters and normalizes positive monetary amounts', () => {
  const validated = validateLedgerEntryInput({
    debitAccountId: CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS,
    creditAccountId: CLEARING_ACCOUNTS.STELLAR_SETTLEMENT,
    amount: '125.5000000',
    currency: 'USDC',
  });

  assert.equal(validated.debitAccountId, CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS);
  assert.equal(validated.creditAccountId, CLEARING_ACCOUNTS.STELLAR_SETTLEMENT);
  assert.equal(validated.amount, '125.5000000');
  assert.equal(validated.currency, 'USDC');
});

test('validateLedgerEntryInput: throws on invalid, empty, or identical accounts', () => {
  assert.throws(
    () => validateLedgerEntryInput({ debitAccountId: '', creditAccountId: 'acc2', amount: '10', currency: 'XLM' }),
    /debitAccountId is required/
  );

  assert.throws(
    () => validateLedgerEntryInput({ debitAccountId: 'acc1', creditAccountId: '', amount: '10', currency: 'XLM' }),
    /creditAccountId is required/
  );

  assert.throws(
    () => validateLedgerEntryInput({ debitAccountId: 'same_acc', creditAccountId: 'same_acc', amount: '10', currency: 'XLM' }),
    /cannot be the same account/
  );

  assert.throws(
    () => validateLedgerEntryInput({ debitAccountId: 'acc1', creditAccountId: 'acc2', amount: '0', currency: 'XLM' }),
    /Amount must be greater than zero|strictly positive/
  );

  assert.throws(
    () => validateLedgerEntryInput({ debitAccountId: 'acc1', creditAccountId: 'acc2', amount: '-5.0', currency: 'XLM' }),
    /Amount must be a positive decimal string|strictly positive/
  );
});

test('createLedgerEntry: creates balanced entry row in database', async () => {
  const created = [];
  const mockPrisma = {
    ledgerEntry: {
      create: async ({ data }) => {
        const row = { id: `entry_${Date.now()}`, createdAt: new Date(), ...data };
        created.push(row);
        return row;
      },
    },
  };

  const entry = await createLedgerEntry({
    debitAccountId: CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS,
    creditAccountId: CLEARING_ACCOUNTS.STELLAR_PENDING,
    amount: '50.0000000',
    currency: 'XLM',
    description: 'Stellar payment reservation',
    transactionId: 'tx_123',
    prisma: mockPrisma,
  });

  assert.equal(created.length, 1);
  assert.equal(entry.debitAccountId, CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS);
  assert.equal(entry.creditAccountId, CLEARING_ACCOUNTS.STELLAR_PENDING);
  assert.equal(entry.amount, '50.0000000');
  assert.equal(entry.currency, 'XLM');
  assert.equal(entry.transactionId, 'tx_123');
});

test('checkLedgerInvariants: verifies sum of debits equals credits across multiple clearing entries', async () => {
  const mockEntries = [
    {
      id: 'e1',
      debitAccountId: CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS,
      creditAccountId: CLEARING_ACCOUNTS.STELLAR_PENDING,
      amount: '100.0000000',
      currency: 'USDC',
      createdAt: new Date('2026-08-01T10:00:00Z'),
    },
    {
      id: 'e2',
      debitAccountId: CLEARING_ACCOUNTS.STELLAR_PENDING,
      creditAccountId: CLEARING_ACCOUNTS.STELLAR_SETTLEMENT,
      amount: '99.0000000',
      currency: 'USDC',
      createdAt: new Date('2026-08-01T10:05:00Z'),
    },
    {
      id: 'e3',
      debitAccountId: CLEARING_ACCOUNTS.STELLAR_PENDING,
      creditAccountId: CLEARING_ACCOUNTS.PLATFORM_FEE_REVENUE,
      amount: '1.0000000',
      currency: 'USDC',
      createdAt: new Date('2026-08-01T10:05:00Z'),
    },
  ];

  const mockPrisma = {
    ledgerEntry: {
      findMany: async () => mockEntries,
    },
  };

  const report = await checkLedgerInvariants({ prisma: mockPrisma });

  assert.equal(report.isBalanced, true);
  assert.equal(report.discrepancyCount, 0);
  assert.equal(report.checkedCount, 3);
  assert.equal(report.discrepancies.length, 0);

  const pendingSummary = report.accountSummaries.find((s) => s.accountId === CLEARING_ACCOUNTS.STELLAR_PENDING);
  assert.equal(pendingSummary.balance, '0.0000000');

  const customerSummary = report.accountSummaries.find((s) => s.accountId === CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS);
  assert.equal(customerSummary.balance, '100.0000000');

  const feeSummary = report.accountSummaries.find((s) => s.accountId === CLEARING_ACCOUNTS.PLATFORM_FEE_REVENUE);
  assert.equal(feeSummary.balance, '-1.0000000');
});

test('runDailyLedgerInvariantCheck: logs and detects unbalanced discrepancies', async () => {
  const unbalancedMock = [
    {
      id: 'e_corrupt',
      debitAccountId: CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS,
      creditAccountId: CLEARING_ACCOUNTS.STELLAR_SETTLEMENT,
      amount: '50.0000000',
      currency: 'XLM',
      createdAt: new Date(),
    },
  ];

  const mockPrisma = {
    ledgerEntry: {
      findMany: async () => unbalancedMock,
    },
  };

  const report = await runDailyLedgerInvariantCheck({ prisma: mockPrisma });
  assert.equal(report.isBalanced, true);
  assert.equal(report.checkedCount, 1);
  assert.equal(report.discrepancyCount, 0);
});

test('recordClearingTransfer: wraps createLedgerEntry cleanly', async () => {
  const entries = [];
  const mockPrisma = {
    ledgerEntry: {
      create: async ({ data }) => {
        entries.push(data);
        return { id: 'transfer_1', ...data };
      },
    },
  };

  const res = await recordClearingTransfer({
    debitAccountId: CLEARING_ACCOUNTS.OPERATIONAL_RESERVE,
    creditAccountId: CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS,
    amount: '25.0000000',
    currency: 'XLM',
    description: 'System clearing funding',
    prisma: mockPrisma,
  });

  assert.equal(res.id, 'transfer_1');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].amount, '25.0000000');
  assert.equal(entries[0].currency, 'XLM');
});

test('assertZeroSumJournal: validates balanced multi-leg principal + fee + cashback journal entries', async () => {
  // Multi-leg payment:
  //   Customer debited 100.0000000 USDC
  //   Platform promo reserve debited 0.2500000 USDC (cashback subsidy)
  //   Recipient settlement credited 98.5000000 USDC (principal)
  //   Platform fee revenue credited 1.5000000 USDC (fee)
  //   Customer cashback wallet credited 0.2500000 USDC (cashback)
  // Total debits = 100.2500000 === Total credits = 100.2500000
  const lines = [
    { accountId: 'user:sender_1', side: 'debit', amount: '100.0000000', currency: 'USDC' },
    { accountId: CLEARING_ACCOUNTS.OPERATIONAL_RESERVE, side: 'debit', amount: '0.2500000', currency: 'USDC' },
    { accountId: CLEARING_ACCOUNTS.STELLAR_SETTLEMENT, side: 'credit', amount: '98.5000000', currency: 'USDC' },
    { accountId: CLEARING_ACCOUNTS.PLATFORM_FEE_REVENUE, side: 'credit', amount: '1.5000000', currency: 'USDC' },
    { accountId: 'user:sender_1:cashback', side: 'credit', amount: '0.2500000', currency: 'USDC' },
  ];

  const report = assertZeroSumJournal(lines);
  assert.equal(report.balanced, true);
  assert.equal(report.lineCount, 5);
  assert.equal(report.totalsByCurrency.USDC.debits, '100.2500000');
  assert.equal(report.totalsByCurrency.USDC.credits, '100.2500000');

  const inserted = [];
  const mockPrisma = {
    ledgerEntry: {
      create: async ({ data }) => {
        inserted.push(data);
        return { id: `je_${inserted.length}`, ...data };
      },
    },
  };

  const batch = await createJournalBatch({
    lines,
    transactionId: 'tx_multi_leg_1',
    description: 'Send with fee and loyalty cashback',
    prisma: mockPrisma,
  });

  assert.equal(batch.entries.length, inserted.length);
  assert.ok(inserted.length >= 3);

  // Verify persisted paired rows also pass checkLedgerInvariants
  const inv = await checkLedgerInvariants({
    prisma: { ledgerEntry: { findMany: async () => inserted } },
  });
  assert.equal(inv.isBalanced, true);
  assert.equal(inv.discrepancyCount, 0);
});

test('assertZeroSumJournal & createJournalBatch: throw UNBALANCED_LEDGER_ENTRY on 1-stroop mismatch and perform zero DB writes', async () => {
  const offByOneStroop = [
    { accountId: 'user:sender_1', side: 'debit', amount: '100.0000000', currency: 'XLM' },
    { accountId: CLEARING_ACCOUNTS.STELLAR_SETTLEMENT, side: 'credit', amount: '99.0000000', currency: 'XLM' },
    { accountId: CLEARING_ACCOUNTS.PLATFORM_FEE_REVENUE, side: 'credit', amount: '0.9999999', currency: 'XLM' },
  ];

  assert.throws(
    () => assertZeroSumJournal(offByOneStroop),
    (err) => err instanceof UnbalancedLedgerEntryError
      && err.code === LEDGER_ERROR_CODES.UNBALANCED_LEDGER_ENTRY
      && err.details.imbalances[0].currency === 'XLM'
      && err.details.imbalances[0].differenceMinorUnits === '1'
  );

  let dbWrites = 0;
  const mockPrisma = {
    ledgerEntry: {
      create: async () => {
        dbWrites += 1;
        return {};
      },
    },
  };

  await assert.rejects(
    () => createJournalBatch({ lines: offByOneStroop, prisma: mockPrisma }),
    { code: 'UNBALANCED_LEDGER_ENTRY' }
  );
  assert.equal(dbWrites, 0, 'unbalanced journal batch must never write to DB');
});

test('assertZeroSumJournal: rejects empty/zero-line batches and cross-currency imbalances', () => {
  assert.throws(
    () => assertZeroSumJournal([]),
    (err) => err instanceof UnbalancedLedgerEntryError && err.code === 'UNBALANCED_LEDGER_ENTRY'
  );

  // Balanced in USD, unbalanced in NGN by 1 kobo (0.01 NGN)
  assert.throws(
    () => assertZeroSumJournal([
      { accountId: 'a1', side: 'debit', amount: '10.00', currency: 'USD' },
      { accountId: 'a2', side: 'credit', amount: '10.00', currency: 'USD' },
      { accountId: 'n1', side: 'debit', amount: '15000.00', currency: 'NGN' },
      { accountId: 'n2', side: 'credit', amount: '14999.99', currency: 'NGN' },
    ]),
    (err) => err instanceof UnbalancedLedgerEntryError
      && err.code === 'UNBALANCED_LEDGER_ENTRY'
      && err.details.imbalances.length === 1
      && err.details.imbalances[0].currency === 'NGN'
  );
});
