'use strict';

// End-of-day ledger reconciliation (#1003).
//
// Compares the Stellar ledger (Horizon) with the local database for the
// preceding 24 hours and produces an audit report. For every platform-held
// Stellar wallet it reads the payment operations closed in the window, then
// matches them to Transaction rows by hash and amount. Findings:
//
//   missing_in_db        on-chain outgoing payment with no database record
//   missing_on_chain     database says confirmed, but the hash is not on the ledger
//   pending_but_on_chain database still pending/processing though the ledger closed it
//   amount_mismatch      hash matches but amounts differ (compared in exact stroops)
//   status_mismatch      database and ledger disagree about success/failure
//   stale_pending        pending with no hash well after the grace period
//
// The job only detects and reports: it never rewrites transaction state.
// Payments stay with payment.reconciler, which owns state transitions.

const logger = require('../utils/logger');
const { toStroops, formatUnits } = require('../utils/money');
const { increment } = require('../observability/metrics');

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 200;
const MAX_PAGES_PER_ACCOUNT = 50;
const MAX_REPORTED_DISCREPANCIES = 500;
const DEFAULT_RUN_HOUR_UTC = 0;
const SCHEDULER_TICK_MS = 10 * 60 * 1000;
const STALE_PENDING_GRACE_MS = 60 * 60 * 1000;
const DEFAULT_FEE_TOLERANCE_STROOPS = 1_000_000n; // 0.1000000 XLM/USDC
const REPORT_ACTION = 'reconciliation.daily_report';

const DISCREPANCY = Object.freeze({
  MISSING_IN_DB: 'missing_in_db',
  MISSING_ON_CHAIN: 'missing_on_chain',
  PENDING_BUT_ON_CHAIN: 'pending_but_on_chain',
  AMOUNT_MISMATCH: 'amount_mismatch',
  STATUS_MISMATCH: 'status_mismatch',
  STALE_PENDING: 'stale_pending',
});

const DRIFT_CATEGORY = Object.freeze({
  MISSING_INTERNAL_TX: 'missing_internal_tx',
  UNRECORDED_FEE: 'unrecorded_fee',
  UNEXPECTED_EXTERNAL_DEBIT: 'unexpected_external_debit',
  LEDGER_STATE_DRIFT: 'ledger_state_drift',
});

const SEVERITY_RANK = Object.freeze({
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

const OPEN_STATUSES = ['pending', 'processing', 'escalated'];
const DEAD_STATUSES = ['failed', 'cancelled', 'expired'];

const defaultPrisma = () => require('../common/prisma');
const defaultHorizon = () => require('../config/stellar').server;

const safeStroops = (value) => {
  try {
    return toStroops(value);
  } catch (_error) {
    return null;
  }
};

const amountsEqual = (a, b) => {
  const left = safeStroops(a);
  const right = safeStroops(b);
  return left !== null && right !== null && left === right;
};

const chainAssetCode = (record) => (record.asset_type === 'native' ? 'XLM' : record.asset_code);

const assetMatches = (record, asset) => !asset
  || String(asset).toUpperCase() === String(chainAssetCode(record) || '').toUpperCase();

/**
 * Classifies a reconciliation discrepancy into an actionable ops triage category,
 * severity level, and stroop-exact drift delta.
 */
const triageDiscrepancy = (item, { feeToleranceStroops = DEFAULT_FEE_TOLERANCE_STROOPS } = {}) => {
  const tolerance = typeof feeToleranceStroops === 'bigint'
    ? feeToleranceStroops
    : BigInt(feeToleranceStroops);

  const absBigInt = (n) => (n < 0n ? -n : n);

  if (item.type === DISCREPANCY.MISSING_IN_DB) {
    const chainStroops = safeStroops(item.chainAmount);
    if (item.direction === 'incoming') {
      return {
        category: DRIFT_CATEGORY.MISSING_INTERNAL_TX,
        severity: 'high',
        recommendedAction: 'Verify deposit memo/sender on Horizon and backfill missing internal deposit transaction.',
        driftStroops: chainStroops !== null ? chainStroops.toString() : null,
        driftAmount: chainStroops !== null ? formatUnits(chainStroops, 7) : null,
      };
    }
    return {
      category: DRIFT_CATEGORY.UNEXPECTED_EXTERNAL_DEBIT,
      severity: 'critical',
      recommendedAction: 'Escalate immediately: on-chain outgoing debit has no matching internal transaction.',
      driftStroops: chainStroops !== null ? (-chainStroops).toString() : null,
      driftAmount: chainStroops !== null ? formatUnits(chainStroops, 7) : null,
    };
  }

  if (item.type === DISCREPANCY.AMOUNT_MISMATCH) {
    const dbStroops = safeStroops(item.dbAmount);
    const chainStroops = safeStroops(item.chainAmount);
    const delta = dbStroops !== null && chainStroops !== null ? chainStroops - dbStroops : null;
    const absDelta = delta !== null ? absBigInt(delta) : null;
    const driftStroops = delta !== null ? delta.toString() : null;
    const driftAmount = absDelta !== null ? formatUnits(absDelta, 7) : null;

    if (item.feeDrift === true || (absDelta !== null && absDelta > 0n && absDelta <= tolerance)) {
      return {
        category: DRIFT_CATEGORY.UNRECORDED_FEE,
        severity: 'medium',
        recommendedAction: 'Post fee adjustment journal entry after verifying Stellar transaction fee_charged.',
        driftStroops,
        driftAmount,
      };
    }
    if (delta !== null && delta > 0n) {
      return {
        category: DRIFT_CATEGORY.UNEXPECTED_EXTERNAL_DEBIT,
        severity: 'critical',
        recommendedAction: 'Investigate on-chain over-debit exceeding recorded DB transaction amount.',
        driftStroops,
        driftAmount,
      };
    }
    return {
      category: DRIFT_CATEGORY.MISSING_INTERNAL_TX,
      severity: 'high',
      recommendedAction: 'Compare DB ledger record with Horizon operation amount and reconcile shortfall.',
      driftStroops,
      driftAmount,
    };
  }

  if (item.type === DISCREPANCY.MISSING_ON_CHAIN) {
    const dbStroops = safeStroops(item.dbAmount);
    return {
      category: DRIFT_CATEGORY.MISSING_INTERNAL_TX,
      severity: 'critical',
      recommendedAction: 'Transaction marked successful internally was not found on Horizon; verify txHash and reverse if unsettled.',
      driftStroops: dbStroops !== null ? dbStroops.toString() : null,
      driftAmount: dbStroops !== null ? formatUnits(dbStroops, 7) : null,
    };
  }

  if (item.type === DISCREPANCY.STATUS_MISMATCH) {
    return {
      category: DRIFT_CATEGORY.LEDGER_STATE_DRIFT,
      severity: 'high',
      recommendedAction: 'Reconcile conflicting DB and Horizon transaction finality states via operator playbook §4b.',
      driftStroops: null,
      driftAmount: null,
    };
  }

  return {
    category: DRIFT_CATEGORY.LEDGER_STATE_DRIFT,
    severity: 'medium',
    recommendedAction: 'Run payment reconciler or review stuck pending transaction.',
    driftStroops: null,
    driftAmount: null,
  };
};

/**
 * Compares Horizon account balances against internal ledger balances using
 * exact 7-decimal stroop arithmetic (zero false-positive drift on exact matches)
 * and classifies any drift into actionable triage categories.
 *
 * @param {object} params
 * @param {Array<{ account: string, asset: string, balance: string }>} params.horizonBalances
 * @param {Array<{ account: string, asset: string, balance: string, unrecordedFeeEstimate?: string }>} params.internalBalances
 * @param {bigint|number} [params.feeToleranceStroops]
 */
const reconcileBalancesWithTriage = ({
  horizonBalances = [],
  internalBalances = [],
  feeToleranceStroops = DEFAULT_FEE_TOLERANCE_STROOPS,
} = {}) => {
  const tolerance = typeof feeToleranceStroops === 'bigint'
    ? feeToleranceStroops
    : BigInt(feeToleranceStroops);

  const keyOf = (account, asset) => `${account}:::${String(asset || '').toUpperCase()}`;
  const horizonMap = new Map();
  const internalMap = new Map();

  for (const h of horizonBalances) {
    horizonMap.set(keyOf(h.account, h.asset), h);
  }
  for (const i of internalBalances) {
    internalMap.set(keyOf(i.account, i.asset), i);
  }

  const allKeys = new Set([...horizonMap.keys(), ...internalMap.keys()]);
  const findings = [];

  for (const key of allKeys) {
    const h = horizonMap.get(key);
    const i = internalMap.get(key);
    const [account, asset] = key.split(':::');
    const hStroops = safeStroops(h ? h.balance : '0');
    const iStroops = safeStroops(i ? i.balance : '0');

    if (hStroops === null || iStroops === null) continue;

    const diff = hStroops - iStroops; // > 0: Horizon higher than DB; < 0: Horizon lower than DB
    if (diff === 0n) continue; // Exact 7-decimal stroop match -> zero drift

    const absDiff = diff < 0n ? -diff : diff;
    const feeEstimate = i?.unrecordedFeeEstimate ? safeStroops(i.unrecordedFeeEstimate) : null;

    let category;
    let severity;
    let recommendedAction;

    if (diff > 0n) {
      category = DRIFT_CATEGORY.MISSING_INTERNAL_TX;
      severity = 'high';
      recommendedAction = 'Horizon balance exceeds internal ledger; scan for uncredited incoming deposits or missing internal tx.';
    } else if ((feeEstimate !== null && absDiff === feeEstimate) || absDiff <= tolerance) {
      category = DRIFT_CATEGORY.UNRECORDED_FEE;
      severity = 'medium';
      recommendedAction = 'Horizon balance is lower by a fee-sized delta; post unrecorded Stellar network fee entry.';
    } else {
      category = DRIFT_CATEGORY.UNEXPECTED_EXTERNAL_DEBIT;
      severity = 'critical';
      recommendedAction = 'Horizon balance is unexpectedly lower than internal ledger; investigate unauthorized external debit.';
    }

    findings.push({
      account,
      asset,
      horizonBalance: formatUnits(hStroops, 7),
      internalBalance: formatUnits(iStroops, 7),
      driftStroops: diff.toString(),
      driftAmount: formatUnits(absDiff, 7),
      category,
      severity,
      recommendedAction,
    });
  }

  return {
    checkedAccounts: allKeys.size,
    driftCount: findings.length,
    balanced: findings.length === 0,
    findings,
  };
};

/** Payment operations closed on Horizon for one account since `since`. */
const fetchAccountPayments = async ({ horizon, publicKey, since, includeIncomingDeposits = false }) => {
  const found = [];
  let page = await horizon.payments().forAccount(publicKey).order('desc').limit(PAGE_SIZE)
    .includeFailed(true)
    .call();
  for (let pages = 0; pages < MAX_PAGES_PER_ACCOUNT; pages += 1) {
    const records = page.records || [];
    if (records.length === 0) break;
    let reachedWindowStart = false;
    for (const record of records) {
      if (new Date(record.created_at) < since) {
        reachedWindowStart = true;
        break;
      }
      if (record.type === 'payment') {
        if (record.from === publicKey) {
          found.push({ ...record, __direction: 'outgoing' });
        } else if (includeIncomingDeposits && record.to === publicKey) {
          found.push({ ...record, __direction: 'incoming' });
        }
      }
    }
    if (reachedWindowStart || records.length < PAGE_SIZE) break;
    page = await page.next();
  }
  return found;
};

const listPlatformAccounts = async (prisma, network) => {
  const wallets = await prisma.wallet.findMany({
    where: { chain: 'stellar', ...(network ? { network } : {}), publicKey: { not: null } },
    select: { publicKey: true },
  });
  return [...new Set(wallets.map((wallet) => wallet.publicKey))];
};

const isNotFound = (error) => error?.response?.status === 404 || error?.name === 'NotFoundError';

const runLedgerReconciliation = async ({
  prisma = defaultPrisma(),
  horizonServer,
  now = () => new Date(),
  windowMs = DAY_MS,
  network,
  includeIncomingDeposits = false,
  feeToleranceStroops = DEFAULT_FEE_TOLERANCE_STROOPS,
  alertOps,
  audit,
  log = logger,
} = {}) => {
  const horizon = horizonServer || defaultHorizon();
  const writeAudit = audit || require('../common/audit.service').writeAuditLog;
  const windowEnd = now();
  const windowStart = new Date(windowEnd.getTime() - windowMs);
  const discrepancies = [];
  const add = (type, details) => {
    const base = { type, ...details };
    discrepancies.push({
      ...base,
      triage: triageDiscrepancy(base, { feeToleranceStroops }),
    });
  };

  const accounts = await listPlatformAccounts(prisma, network);

  // 1. Ledger side: outgoing (and optionally incoming deposit) payments, deduped by hash.
  const onChain = new Map();
  const scanErrors = [];
  for (const publicKey of accounts) {
    try {
      const payments = await fetchAccountPayments({
        horizon,
        publicKey,
        since: windowStart,
        includeIncomingDeposits,
      });
      for (const payment of payments) {
        const hash = payment.transaction_hash;
        if (!onChain.has(hash)) {
          onChain.set(hash, { hash, payment, publicKey, direction: payment.__direction || 'outgoing' });
        }
      }
    } catch (error) {
      // A partial scan must never be reported as clean.
      scanErrors.push({ publicKey, message: error.message });
      log.warn('ledger_reconciliation_account_failed', { publicKey, message: error.message });
    }
  }

  // 2. Database side: stellar transactions created in the window, plus any row
  // matching a hash seen on-chain (it may have been created just before it).
  const hashes = [...onChain.keys()];
  const dbRows = await prisma.transaction.findMany({
    where: {
      rail: 'stellar',
      OR: [
        { createdAt: { gte: windowStart, lte: windowEnd } },
        ...(hashes.length ? [{ txHash: { in: hashes } }] : []),
      ],
    },
    select: {
      id: true, txHash: true, amount: true, asset: true, status: true, createdAt: true,
    },
  });
  const dbByHash = new Map(dbRows.filter((row) => row.txHash).map((row) => [row.txHash, row]));

  // 3. Ledger -> database.
  for (const { hash, payment, direction } of onChain.values()) {
    const row = dbByHash.get(hash);
    const chainOk = payment.transaction_successful !== false;
    if (!row) {
      if (chainOk) {
        add(DISCREPANCY.MISSING_IN_DB, {
          txHash: hash,
          direction,
          chainAmount: payment.amount,
          chainAsset: chainAssetCode(payment),
          source: payment.from,
          destination: payment.to,
        });
      }
      continue;
    }
    if (!chainOk) {
      if (row.status === 'success') {
        add(DISCREPANCY.STATUS_MISMATCH, {
          transactionId: row.id, txHash: hash, dbStatus: row.status, chainStatus: 'failed',
        });
      }
      continue;
    }
    if (OPEN_STATUSES.includes(row.status)) {
      add(DISCREPANCY.PENDING_BUT_ON_CHAIN, {
        transactionId: row.id, txHash: hash, dbStatus: row.status, chainStatus: 'success',
      });
    } else if (DEAD_STATUSES.includes(row.status)) {
      add(DISCREPANCY.STATUS_MISMATCH, {
        transactionId: row.id, txHash: hash, dbStatus: row.status, chainStatus: 'success',
      });
    }
    if (!amountsEqual(row.amount, payment.amount) || !assetMatches(payment, row.asset)) {
      add(DISCREPANCY.AMOUNT_MISMATCH, {
        transactionId: row.id,
        txHash: hash,
        dbAmount: row.amount,
        dbAsset: row.asset,
        chainAmount: payment.amount,
        chainAsset: chainAssetCode(payment),
      });
    }
  }

  // 4. Database -> ledger.
  for (const row of dbRows) {
    if (row.txHash && onChain.has(row.txHash)) continue;
    if (row.status === 'success' && row.txHash) {
      // Not seen in the scan; confirm directly before calling it missing.
      try {
        const tx = await horizon.transactions().transaction(row.txHash).call();
        if (tx && tx.successful === false) {
          add(DISCREPANCY.STATUS_MISMATCH, {
            transactionId: row.id, txHash: row.txHash, dbStatus: row.status, chainStatus: 'failed',
          });
        }
      } catch (error) {
        if (isNotFound(error)) {
          add(DISCREPANCY.MISSING_ON_CHAIN, {
            transactionId: row.id, txHash: row.txHash, dbStatus: row.status, dbAmount: row.amount,
          });
        } else {
          scanErrors.push({ txHash: row.txHash, message: error.message });
        }
      }
    } else if (OPEN_STATUSES.includes(row.status) && !row.txHash
      && windowEnd.getTime() - new Date(row.createdAt).getTime() > STALE_PENDING_GRACE_MS) {
      add(DISCREPANCY.STALE_PENDING, {
        transactionId: row.id, dbStatus: row.status, dbAmount: row.amount, createdAt: row.createdAt,
      });
    }
  }

  const counts = discrepancies.reduce((acc, item) => ({ ...acc, [item.type]: (acc[item.type] || 0) + 1 }), {});
  const countsByCategory = discrepancies.reduce((acc, item) => {
    const cat = item.triage?.category || DRIFT_CATEGORY.LEDGER_STATE_DRIFT;
    return { ...acc, [cat]: (acc[cat] || 0) + 1 };
  }, {});
  const countsBySeverity = discrepancies.reduce((acc, item) => {
    const sev = item.triage?.severity || 'medium';
    return { ...acc, [sev]: (acc[sev] || 0) + 1 };
  }, {});
  const highestSeverity = discrepancies.reduce((best, item) => {
    const sev = item.triage?.severity || 'low';
    return (SEVERITY_RANK[sev] || 0) > (SEVERITY_RANK[best] || 0) ? sev : best;
  }, 'none');

  const report = {
    reportDate: windowEnd.toISOString().slice(0, 10),
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    accountsScanned: accounts.length,
    scanErrors,
    onChainPayments: onChain.size,
    databaseTransactions: dbRows.length,
    discrepancyCount: discrepancies.length,
    counts,
    triageSummary: {
      highestSeverity,
      countsByCategory,
      countsBySeverity,
    },
    complete: scanErrors.length === 0,
    truncated: discrepancies.length > MAX_REPORTED_DISCREPANCIES,
    discrepancies: discrepancies.slice(0, MAX_REPORTED_DISCREPANCIES),
  };

  // 5. Flag database-linked findings for operator review (one open item each).
  let checkpointsCreated = 0;
  for (const item of discrepancies.filter((entry) => entry.transactionId)) {
    try {
      const existing = await prisma.reconciliationCheckpoint.findFirst({
        where: { transactionId: item.transactionId, checkpointType: 'ledger_horizon', status: 'mismatch' },
        select: { id: true },
      });
      if (existing) continue;
      await prisma.reconciliationCheckpoint.create({
        data: {
          transactionId: item.transactionId,
          checkpointType: 'ledger_horizon',
          status: 'mismatch',
          mismatchDetails: { ...item, detectedAt: windowEnd.toISOString() },
          evidence: { reportDate: report.reportDate },
        },
      });
      checkpointsCreated += 1;
    } catch (error) {
      log.warn('ledger_reconciliation_checkpoint_failed', { transactionId: item.transactionId, message: error.message });
    }
  }
  report.checkpointsCreated = checkpointsCreated;

  // 6. Audit report. Failing to persist it fails the run rather than hiding it.
  await writeAudit({
    actorType: 'system',
    actorId: 'ledger-reconciliation',
    action: REPORT_ACTION,
    entityType: 'LedgerReconciliation',
    entityId: report.reportDate,
    metadata: report,
  });

  // 7. Alert ops with actionable drill-down data whenever ledger drift is found.
  if (report.discrepancyCount > 0) {
    const alertPayload = {
      event: 'ledger.drift_detected',
      reportDate: report.reportDate,
      severity: report.triageSummary.highestSeverity,
      discrepancyCount: report.discrepancyCount,
      countsByCategory: report.triageSummary.countsByCategory,
      countsBySeverity: report.triageSummary.countsBySeverity,
      drillDown: report.discrepancies.slice(0, 25),
    };
    increment('sendam_ledger_drift_alerts_total', { severity: alertPayload.severity });
    log.warn('ledger_drift_alert_emitted', {
      reportDate: alertPayload.reportDate,
      severity: alertPayload.severity,
      discrepancyCount: alertPayload.discrepancyCount,
      countsByCategory: alertPayload.countsByCategory,
    });
    if (typeof alertOps === 'function') {
      try {
        await alertOps(alertPayload);
      } catch (err) {
        log.error('ledger_drift_ops_alert_failed', { message: err.message });
      }
    }
    report.alertEmitted = true;
  } else {
    report.alertEmitted = false;
  }

  log.info('ledger_reconciliation_completed', {
    reportDate: report.reportDate,
    accountsScanned: report.accountsScanned,
    discrepancyCount: report.discrepancyCount,
    complete: report.complete,
  });
  return report;
};

/**
 * Daily scheduler. Fires once per UTC day after `runHourUtc`. A report already
 * written for the same date (by any replica) suppresses the run, so several
 * workers do not duplicate it.
 */
const startLedgerReconciliationScheduler = ({
  prisma,
  runHourUtc = Number(process.env.LEDGER_RECONCILIATION_HOUR_UTC || DEFAULT_RUN_HOUR_UTC),
  tickMs = SCHEDULER_TICK_MS,
  run = runLedgerReconciliation,
  now = () => new Date(),
  log = logger,
} = {}) => {
  let running = false;

  const tick = async () => {
    const current = now();
    if (running || current.getUTCHours() < runHourUtc) return null;
    running = true;
    try {
      const db = prisma || defaultPrisma();
      const reportDate = current.toISOString().slice(0, 10);
      const already = await db.auditLog.findFirst({
        where: { action: REPORT_ACTION, entityType: 'LedgerReconciliation', entityId: reportDate },
        select: { id: true },
      });
      if (already) return null;
      return await run({ prisma: db, now });
    } catch (error) {
      log.error('ledger_reconciliation_failed', { message: error.message });
      return null;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, tickMs);
  if (timer.unref) timer.unref();
  log.info('ledger_reconciliation_scheduler_started', { runHourUtc, tickMs });
  return { tick, stop: () => clearInterval(timer) };
};

module.exports = {
  runLedgerReconciliation,
  startLedgerReconciliationScheduler,
  triageDiscrepancy,
  reconcileBalancesWithTriage,
  DISCREPANCY,
  DRIFT_CATEGORY,
  DEFAULT_FEE_TOLERANCE_STROOPS,
  REPORT_ACTION,
};
