'use strict';

const defaultPrisma = () => require('../common/prisma');
const logger = require('../utils/logger');
const { assertValidAmount, parseUnits, formatUnits, getAssetRule } = require('../utils/money');

const LEDGER_ERROR_CODES = Object.freeze({
  UNBALANCED_LEDGER_ENTRY: 'UNBALANCED_LEDGER_ENTRY',
});

class UnbalancedLedgerEntryError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'UnbalancedLedgerEntryError';
    this.code = LEDGER_ERROR_CODES.UNBALANCED_LEDGER_ENTRY;
    this.details = details;
    this.statusCode = 400;
  }
}

const CLEARING_ACCOUNTS = Object.freeze({
  CUSTOMER_DEPOSITS: 'clearing:customer_deposits',
  STELLAR_SETTLEMENT: 'clearing:stellar_settlement',
  STELLAR_PENDING: 'clearing:stellar_pending',
  PLATFORM_FEE_REVENUE: 'clearing:platform_fee_revenue',
  OPERATIONAL_RESERVE: 'clearing:operational_reserve',
  OFFRAMP_SUSPENSE: 'clearing:offramp_suspense',
  EXCHANGE_CLEARING: 'clearing:exchange_clearing',
});

const validateLedgerEntryInput = ({
  debitAccountId,
  creditAccountId,
  amount,
  currency,
}) => {
  if (!debitAccountId || typeof debitAccountId !== 'string' || !debitAccountId.trim()) {
    throw new Error('debitAccountId is required and must be a non-empty string.');
  }

  if (!creditAccountId || typeof creditAccountId !== 'string' || !creditAccountId.trim()) {
    throw new Error('creditAccountId is required and must be a non-empty string.');
  }

  if (debitAccountId.trim() === creditAccountId.trim()) {
    throw new Error('debitAccountId and creditAccountId cannot be the same account.');
  }

  if (!currency || typeof currency !== 'string' || !currency.trim()) {
    throw new Error('currency is required and must be a valid asset code.');
  }

  const effectiveCurrency = currency.trim().toUpperCase();
  const normalizedAmount = assertValidAmount(amount, effectiveCurrency);

  const rule = getAssetRule(effectiveCurrency);
  const units = parseUnits(normalizedAmount, rule.precision);
  if (units <= 0n) {
    throw new Error('Ledger entry amount must be strictly positive.');
  }

  return {
    debitAccountId: debitAccountId.trim(),
    creditAccountId: creditAccountId.trim(),
    amount: normalizedAmount,
    currency: effectiveCurrency,
  };
};

/**
 * Pre-commit zero-sum invariant assertion helper for journal batches.
 * Rejects empty/zero-line batches and any batch where sum(debits) !== sum(credits)
 * for any currency using exact BigInt minor-unit math (1 stroop sensitivity).
 *
 * Accepts either:
 *  - Single-sided journal lines: `{ accountId, side: 'debit'|'credit', amount, currency }`
 *    (or `{ accountId, debit, credit, currency }`)
 *  - Paired transfer lines: `{ debitAccountId, creditAccountId, amount, currency }`
 *    (or explicit `{ debitAmount, creditAmount }`)
 *
 * @param {Array<object>} lines
 * @returns {{ balanced: true, lineCount: number, totalsByCurrency: Record<string, { debits: string, credits: string, precision: number }> }}
 */
const assertZeroSumJournal = (lines) => {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new UnbalancedLedgerEntryError(
      'Journal batch must contain at least one ledger line.',
      { reason: 'empty_journal_batch', lineCount: 0 }
    );
  }

  const perCurrency = new Map();

  const ensureBucket = (rawCurrency, index) => {
    if (!rawCurrency || typeof rawCurrency !== 'string' || !rawCurrency.trim()) {
      throw new UnbalancedLedgerEntryError(
        `Journal line ${index} is missing a valid currency code.`,
        { reason: 'invalid_currency', lineIndex: index }
      );
    }
    const currency = rawCurrency.trim().toUpperCase();
    const rule = getAssetRule(currency);
    if (!perCurrency.has(currency)) {
      perCurrency.set(currency, { debits: 0n, credits: 0n, precision: rule.precision });
    }
    return { currency, bucket: perCurrency.get(currency), precision: rule.precision };
  };

  const parseStrictPositiveUnits = (rawAmount, currency, precision, index, label) => {
    let normalized;
    try {
      normalized = assertValidAmount(rawAmount, currency);
    } catch (err) {
      throw new UnbalancedLedgerEntryError(
        `Journal line ${index} has invalid ${label} amount: ${err.message}`,
        { reason: 'invalid_amount', lineIndex: index, currency }
      );
    }
    const units = parseUnits(normalized, precision);
    if (units <= 0n) {
      throw new UnbalancedLedgerEntryError(
        `Journal line ${index} ${label} amount must be strictly positive.`,
        { reason: 'non_positive_amount', lineIndex: index, currency }
      );
    }
    return units;
  };

  lines.forEach((line, index) => {
    if (!line || typeof line !== 'object') {
      throw new UnbalancedLedgerEntryError(
        `Journal line ${index} must be an object.`,
        { reason: 'invalid_line', lineIndex: index }
      );
    }

    const { currency, bucket, precision } = ensureBucket(line.currency, index);

    // Paired entry format: { debitAccountId, creditAccountId, amount | debitAmount & creditAmount }
    if (line.debitAccountId !== undefined || line.creditAccountId !== undefined) {
      if (!line.debitAccountId || typeof line.debitAccountId !== 'string' || !line.debitAccountId.trim()) {
        throw new UnbalancedLedgerEntryError(
          `Journal line ${index} requires a non-empty debitAccountId.`,
          { reason: 'invalid_account', lineIndex: index }
        );
      }
      if (!line.creditAccountId || typeof line.creditAccountId !== 'string' || !line.creditAccountId.trim()) {
        throw new UnbalancedLedgerEntryError(
          `Journal line ${index} requires a non-empty creditAccountId.`,
          { reason: 'invalid_account', lineIndex: index }
        );
      }
      if (line.debitAccountId.trim() === line.creditAccountId.trim()) {
        throw new UnbalancedLedgerEntryError(
          `Journal line ${index} debitAccountId and creditAccountId cannot be the same account.`,
          { reason: 'same_account', lineIndex: index }
        );
      }
      const debitRaw = line.debitAmount !== undefined ? line.debitAmount : line.amount;
      const creditRaw = line.creditAmount !== undefined ? line.creditAmount : line.amount;
      bucket.debits += parseStrictPositiveUnits(debitRaw, currency, precision, index, 'debit');
      bucket.credits += parseStrictPositiveUnits(creditRaw, currency, precision, index, 'credit');
      return;
    }

    // Single-sided journal line format: { accountId, side: 'debit'|'credit', amount } or { accountId, debit, credit }
    if (!line.accountId || typeof line.accountId !== 'string' || !line.accountId.trim()) {
      throw new UnbalancedLedgerEntryError(
        `Journal line ${index} requires a non-empty accountId.`,
        { reason: 'invalid_account', lineIndex: index }
      );
    }

    if (line.side !== undefined) {
      const side = String(line.side).trim().toLowerCase();
      if (side !== 'debit' && side !== 'credit') {
        throw new UnbalancedLedgerEntryError(
          `Journal line ${index} side must be "debit" or "credit".`,
          { reason: 'invalid_side', lineIndex: index }
        );
      }
      const units = parseStrictPositiveUnits(line.amount, currency, precision, index, side);
      if (side === 'debit') bucket.debits += units;
      else bucket.credits += units;
      return;
    }

    const hasDebit = line.debit !== undefined && line.debit !== null && line.debit !== '' && String(line.debit) !== '0';
    const hasCredit = line.credit !== undefined && line.credit !== null && line.credit !== '' && String(line.credit) !== '0';
    if (hasDebit === hasCredit) {
      throw new UnbalancedLedgerEntryError(
        `Journal line ${index} must specify exactly one positive debit or credit side.`,
        { reason: 'invalid_line_sides', lineIndex: index }
      );
    }
    if (hasDebit) {
      bucket.debits += parseStrictPositiveUnits(line.debit, currency, precision, index, 'debit');
    } else {
      bucket.credits += parseStrictPositiveUnits(line.credit, currency, precision, index, 'credit');
    }
  });

  const imbalances = [];
  const totalsByCurrency = {};

  for (const [currency, stat] of perCurrency.entries()) {
    const diff = stat.debits - stat.credits;
    totalsByCurrency[currency] = {
      debits: formatUnits(stat.debits, stat.precision),
      credits: formatUnits(stat.credits, stat.precision),
      precision: stat.precision,
    };
    if (diff !== 0n) {
      imbalances.push({
        currency,
        debits: formatUnits(stat.debits, stat.precision),
        credits: formatUnits(stat.credits, stat.precision),
        difference: formatUnits(diff < 0n ? -diff : diff, stat.precision),
        differenceMinorUnits: diff.toString(),
      });
    }
  }

  if (imbalances.length > 0) {
    const summary = imbalances
      .map((item) => `${item.currency} (debits=${item.debits}, credits=${item.credits}, diff=${item.differenceMinorUnits} minor units)`)
      .join('; ');
    throw new UnbalancedLedgerEntryError(
      `Unbalanced double-entry journal batch: ${summary}`,
      { reason: 'debits_credits_mismatch', imbalances }
    );
  }

  return {
    balanced: true,
    lineCount: lines.length,
    totalsByCurrency,
  };
};

/**
 * Converts balanced single-sided or paired journal lines into normalized
 * paired double-entry rows ready for `ledgerEntry.create`, validating the
 * zero-sum invariant first.
 */
const decomposeBalancedJournalToPairs = (lines) => {
  assertZeroSumJournal(lines);

  const pairs = [];
  const singleSidedByCurrency = new Map();

  for (const line of lines) {
    const currency = String(line.currency).trim().toUpperCase();
    const { precision } = getAssetRule(currency);
    if (line.debitAccountId && line.creditAccountId) {
      const amount = assertValidAmount(line.debitAmount ?? line.amount, currency);
      pairs.push({
        debitAccountId: line.debitAccountId.trim(),
        creditAccountId: line.creditAccountId.trim(),
        amount,
        currency,
        description: line.description ?? null,
        reference: line.reference ?? null,
        metadata: line.metadata ?? {},
      });
      continue;
    }

    if (!singleSidedByCurrency.has(currency)) {
      singleSidedByCurrency.set(currency, { debits: [], credits: [], precision });
    }
    const bucket = singleSidedByCurrency.get(currency);
    const isDebit = line.side
      ? String(line.side).trim().toLowerCase() === 'debit'
      : Boolean(line.debit && String(line.debit) !== '0');
    const rawAmt = line.side ? line.amount : (isDebit ? line.debit : line.credit);
    const units = parseUnits(assertValidAmount(rawAmt, currency), precision);
    const entry = {
      accountId: line.accountId.trim(),
      remaining: units,
      description: line.description ?? null,
      reference: line.reference ?? null,
      metadata: line.metadata ?? {},
    };
    if (isDebit) bucket.debits.push(entry);
    else bucket.credits.push(entry);
  }

  for (const [currency, { debits, credits, precision }] of singleSidedByCurrency.entries()) {
    let di = 0;
    let ci = 0;
    while (di < debits.length && ci < credits.length) {
      const d = debits[di];
      const c = credits[ci];
      const matched = d.remaining < c.remaining ? d.remaining : c.remaining;
      if (matched > 0n) {
        pairs.push({
          debitAccountId: d.accountId,
          creditAccountId: c.accountId,
          amount: formatUnits(matched, precision),
          currency,
          description: d.description || c.description || null,
          reference: d.reference || c.reference || null,
          metadata: { ...c.metadata, ...d.metadata },
        });
        d.remaining -= matched;
        c.remaining -= matched;
      }
      if (d.remaining === 0n) di += 1;
      if (c.remaining === 0n) ci += 1;
    }
  }

  return pairs;
};

/**
 * Validates a multi-leg journal batch against the zero-sum invariant BEFORE
 * inserting into the database. Throws `UnbalancedLedgerEntryError` with zero
 * DB writes if unbalanced or empty.
 */
const createJournalBatch = async ({
  lines,
  description = null,
  transactionId = null,
  reference = null,
  metadata = {},
  prisma = defaultPrisma(),
}) => {
  const validation = assertZeroSumJournal(lines);
  const pairs = decomposeBalancedJournalToPairs(lines);

  const client = prisma || defaultPrisma();
  const persist = async (tx) => {
    const created = [];
    for (const pair of pairs) {
      const row = await createLedgerEntry({
        debitAccountId: pair.debitAccountId,
        creditAccountId: pair.creditAccountId,
        amount: pair.amount,
        currency: pair.currency,
        description: pair.description || description,
        transactionId,
        reference: pair.reference || reference,
        metadata: { ...metadata, ...pair.metadata },
        prisma: tx,
      });
      created.push(row);
    }
    return created;
  };

  const entries = typeof client.$transaction === 'function'
    ? await client.$transaction((tx) => persist(tx))
    : await persist(client);

  return {
    entries,
    validation,
  };
};

const createLedgerEntry = async ({
  debitAccountId,
  creditAccountId,
  amount,
  currency,
  description = null,
  transactionId = null,
  reference = null,
  metadata = {},
  prisma = defaultPrisma(),
}) => {
  const validated = validateLedgerEntryInput({
    debitAccountId,
    creditAccountId,
    amount,
    currency,
  });

  const entryData = {
    debitAccountId: validated.debitAccountId,
    creditAccountId: validated.creditAccountId,
    amount: validated.amount,
    currency: validated.currency,
    description: description ? String(description) : null,
    transactionId: transactionId ? String(transactionId) : null,
    reference: reference ? String(reference) : null,
    metadata,
  };

  const client = prisma || defaultPrisma();
  return client.ledgerEntry.create({
    data: entryData,
  });
};

const recordClearingTransfer = async ({
  debitAccountId,
  creditAccountId,
  amount,
  currency,
  description,
  transactionId,
  reference,
  metadata,
  prisma = defaultPrisma(),
}) => {
  return createLedgerEntry({
    debitAccountId,
    creditAccountId,
    amount,
    currency,
    description,
    transactionId,
    reference,
    metadata,
    prisma,
  });
};

const checkLedgerInvariants = async ({
  prisma = defaultPrisma(),
  currency,
  maxEntries = 10000,
} = {}) => {
  const client = prisma || defaultPrisma();
  const where = {};
  if (currency) {
    where.currency = String(currency).trim().toUpperCase();
  }

  const entries = await client.ledgerEntry.findMany({
    where,
    take: maxEntries,
    orderBy: { createdAt: 'asc' },
  });

  const balancesPerCurrency = new Map();
  const accountBalances = new Map();

  for (const entry of entries) {
    const assetRule = getAssetRule(entry.currency);
    const units = parseUnits(entry.amount, assetRule.precision);

    if (!balancesPerCurrency.has(entry.currency)) {
      balancesPerCurrency.set(entry.currency, {
        totalDebits: 0n,
        totalCredits: 0n,
        precision: assetRule.precision,
      });
    }

    const currRecord = balancesPerCurrency.get(entry.currency);
    currRecord.totalDebits += units;
    currRecord.totalCredits += units;

    const debitKey = `${entry.currency}:::${entry.debitAccountId}`;
    const creditKey = `${entry.currency}:::${entry.creditAccountId}`;

    accountBalances.set(debitKey, (accountBalances.get(debitKey) || 0n) + units);
    accountBalances.set(creditKey, (accountBalances.get(creditKey) || 0n) - units);
  }

  const discrepancies = [];
  let isBalanced = true;

  for (const [currCode, stat] of balancesPerCurrency.entries()) {
    const diff = stat.totalDebits - stat.totalCredits;
    if (diff !== 0n) {
      isBalanced = false;
      discrepancies.push({
        currency: currCode,
        totalDebits: formatUnits(stat.totalDebits, stat.precision),
        totalCredits: formatUnits(stat.totalCredits, stat.precision),
        discrepancy: formatUnits(diff, stat.precision),
      });
    }
  }

  const accountSummaries = [];
  for (const [key, bal] of accountBalances.entries()) {
    const [currCode, accId] = key.split(':::');
    const assetRule = getAssetRule(currCode);
    accountSummaries.push({
      accountId: accId,
      currency: currCode,
      balance: formatUnits(bal, assetRule.precision),
    });
  }

  return {
    isBalanced,
    checkedCount: entries.length,
    discrepancyCount: discrepancies.length,
    discrepancies,
    accountSummaries,
    verifiedAt: new Date().toISOString(),
  };
};

const runDailyLedgerInvariantCheck = async ({
  prisma = defaultPrisma(),
  log = logger,
} = {}) => {
  const result = await checkLedgerInvariants({ prisma });

  if (!result.isBalanced) {
    log.error('daily_ledger_invariant_discrepancy_detected', {
      discrepancies: result.discrepancies,
      checkedCount: result.checkedCount,
    });
  } else {
    log.info('daily_ledger_invariant_check_passed', {
      checkedCount: result.checkedCount,
      discrepancyCount: 0,
      verifiedAt: result.verifiedAt,
    });
  }

  return result;
};

module.exports = {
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
};
