const logger = require('../utils/logger');
const { transitionPaymentState } = require('./payment.transitions');
const { readSourceDebit } = require('./pathPaymentRouter');
const { creditVoucher, hasLoyaltyReward } = require('../pricing/loyaltyRebate');
const { postPaymentSettled } = require('./ledger.service');

const confirmPayment = ({ prisma, transaction, hash, reason, resultXdr, ledgerTime }) => {
  const confirmedAt = new Date(ledgerTime || Date.now()).toISOString();
  const path = transaction.metadata?.pathPayment;
  const metadata = { confirmedAt };
  if (path) {
    const { StellarSdk } = require('../config/stellar');
    const source = transaction.assetIssuer
      ? new StellarSdk.Asset(transaction.asset, transaction.assetIssuer) : StellarSdk.Asset.native();
    metadata.pathPayment = { ...path, sourceDebit: readSourceDebit(resultXdr, source) };
  }

  const settle = async (db) => {
    const settled = { ...transaction, status: 'success', txHash: hash, metadata: { ...transaction.metadata, ...metadata } };
    await creditVoucher({ db, transaction: settled });
    if (path) await postPaymentSettled({ tx: db, transaction: settled });
    return transitionPaymentState({
      db,
      transactionId: transaction.id,
      fromState: ['processing', 'pending'],
      toState: 'success',
      actor: { type: 'system', id: 'reconciler' },
      reason,
      extraData: { txHash: hash, explorerUrl: transactionUrl(hash) },
      metadata,
    });
  };
  return (path || hasLoyaltyReward(transaction)) && prisma.$transaction
    ? prisma.$transaction(settle) : settle(prisma);
};
const defaultHorizonServer = () => require('../config/stellar').server;
const writeAuditLog = async (args) => {
  try {
    return await require('../common/audit.service').writeAuditLog(args);
  } catch {
    return null;
  }
};
const transactionUrl = (hash) => {
  try {
    return require('../wallet/stellar.adapter').getTransactionUrl(hash);
  } catch {
    return `https://stellar.expert/explorer/testnet/tx/${hash}`;
  }
};

// Stellar transactions are built with setTimeout(30), so the envelope's
// maxTime is 30s after it was built. The row is always written after the
// build (onEnvelope stores the hash, or the submit result does), which makes
// updatedAt + 30s an upper bound on maxTime, even for a rebuilt envelope.
// We give a generous buffer beyond that before treating a missing hash as
// definitively expired.
const LEDGER_SEQUENCE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes — safely beyond setTimeout(30)

// Close time of the latest ledger Horizon has ingested, or null if unknown.
// Expiry is judged against this rather than the local clock: once a ledger
// closes past maxTime the envelope can never be included, and a lagging
// Horizon only makes the check more conservative.
const latestLedgerCloseMs = async (horizon) => {
  const { records: [ledger] = [] } = await horizon.ledgers().order('desc').limit(1).call();
  const closedAt = Date.parse(ledger?.closed_at);
  return Number.isFinite(closedAt) ? closedAt : null;
};

// A Horizon 404 for a txHash that was submitted recently can simply mean the
// ledger hasn't propagated to the node we hit yet (ingestion lag). We only
// treat the 404 as conclusive once the ledger sequence window has closed.
const isLedgerSequenceExpired = (tx, ledgerCloseMs) => {
  if (ledgerCloseMs == null) return false;
  return (new Date(tx.updatedAt || tx.createdAt).getTime() + LEDGER_SEQUENCE_WINDOW_MS) < ledgerCloseMs;
};

// Reconciles stuck transactions in 'processing' or 'pending' state by querying Horizon.
// Finality policy:
//   confirmed  → Horizon reports txHash present in a closed ledger (successful=true)
//   expired    → txHash 404 AND ledger sequence window has closed
//   pending    → txHash 404 but window still open (transient ingestion lag — retry next cycle),
//                or any other Horizon error (429, 5xx, timeout), which is never conclusive
//   failed     → definitive Horizon failure response OR exceeded max stale age
const reconcileStaleTransactions = async ({
  prisma,
  staleAgeMs = 5 * 60 * 1000, // 5 minutes
  maxTransactions = 50,
  horizonServer,
  loggerInstance = logger,
  // Optional callback(tx, toState), called once per committed transition to
  // success, failed or expired. A run that loses the compare-and-set never gets
  // here, and a callback error never undoes the transition.
  onTransition = null,
} = {}) => {
  const horizon = horizonServer || defaultHorizonServer();
  const cutoff = new Date(Date.now() - staleAgeMs);

  const staleTransactions = await prisma.transaction.findMany({
    where: {
      status: { in: ['processing', 'pending'] },
      createdAt: { lte: cutoff },
    },
    take: maxTransactions,
    include: {
      user: {
        select: {
          wallets: {
            where: { chain: 'stellar' },
            select: { publicKey: true },
          },
        },
      },
    },
  });

  if (staleTransactions.length === 0) {
    return { processedCount: 0, updatedCount: 0 };
  }

  const notifyTransition = async (updated, toState) => {
    if (!onTransition) return;
    try {
      await onTransition(updated, toState);
    } catch (err) {
      loggerInstance.warn(`Transition callback failed for tx ${updated?.id} (${toState}): ${err.message}`);
    }
  };

  let updatedCount = 0;
  let ledgerCloseMs;
  const ledgerClose = async () => {
    if (ledgerCloseMs === undefined) {
      try {
        ledgerCloseMs = await latestLedgerCloseMs(horizon);
      } catch (err) {
        loggerInstance.warn(`Horizon error reading the latest ledger: ${err.message}`);
        ledgerCloseMs = null;
      }
    }
    return ledgerCloseMs;
  };

  for (const tx of staleTransactions) {
    try {
      // 1. If we have a txHash, verify it on Horizon before anything else.
      if (tx.txHash) {
        let horizonTx = null;
        let notFound = false;

        try {
          horizonTx = await horizon.transactions().transaction(tx.txHash).call();
        } catch (err) {
          if (err.response?.status === 404) {
            notFound = true;
          } else {
            loggerInstance.warn(`Horizon error checking txHash ${tx.txHash} for tx ${tx.id}: ${err.message}`);
          }
        }
        if (horizonTx && horizonTx.successful) {
          // ✅ Confirmed — ledger-backed finality achieved.
          const updated = await confirmPayment({
            prisma, transaction: tx, hash: tx.txHash, resultXdr: horizonTx.result_xdr, ledgerTime: horizonTx.created_at,
            reason: 'Reconciled to success via on-chain txHash',
          });
          updatedCount += 1;
          loggerInstance.info(`Reconciled transaction ${tx.id} to success via txHash ${tx.txHash}`);

          await notifyTransition(updated, 'success');
          continue;
        }

        if (horizonTx && !horizonTx.successful) {
          // ❌ Definitive on-chain failure (e.g. op_underfunded recorded on ledger).
          const updated = await transitionPaymentState({
            db: prisma,
            transactionId: tx.id,
            fromState: ['processing', 'pending'],
            toState: 'failed',
            actor: { type: 'system', id: 'reconciler' },
            reason: 'Transaction included in ledger but marked unsuccessful',
            metadata: {
              reconciliationError: 'Transaction included in ledger but marked unsuccessful.',
              failedAt: new Date().toISOString(),
            },
          });
          updatedCount += 1;
          loggerInstance.info(`Reconciled transaction ${tx.id} to failed — ledger marked unsuccessful`);
          await notifyTransition(updated, 'failed');
          continue;
        }

        if (notFound) {
          if (!isLedgerSequenceExpired(tx, await ledgerClose())) {
            // ⏳ 404 but the ledger sequence window is still open — this is a
            // transient ingestion delay, not a failure. Leave as pending and
            // retry on the next reconciliation cycle.
            loggerInstance.info(`Transaction ${tx.id} txHash ${tx.txHash} returned 404 — ledger window still open, will retry`);
            continue;
          }

          // ❌ 404 + window closed = ledger sequence definitively expired.
          const updated = await transitionPaymentState({
            db: prisma,
            transactionId: tx.id,
            fromState: ['processing', 'pending'],
            toState: 'expired',
            actor: { type: 'system', id: 'reconciler' },
            reason: 'ledger_sequence_expired',
            metadata: {
              reconciliationError: 'ledger_sequence_expired',
              expiredAt: new Date().toISOString(),
            },
          });
          updatedCount += 1;
          loggerInstance.info(`Reconciled transaction ${tx.id} to expired — txHash not found after ledger sequence window closed`);
          await notifyTransition(updated, 'expired');
          continue;
        }

        // Horizon gave no answer either way (rate limit, 5xx, timeout). The
        // envelope may still land, so leave it for the next cycle.
        continue;
      }

      // 2. No txHash: query sender wallet payment history on Horizon.
      const senderPublicKey = tx.user?.wallets?.[0]?.publicKey;
      if (senderPublicKey && !tx.txHash && !tx.metadata?.pathPayment && !tx.metadata?.loyalty?.voucherId && !hasLoyaltyReward(tx)) {
        try {
          const paymentsResponse = await horizon.payments().forAccount(senderPublicKey).order('desc').limit(20).call();
          const matchingPayment = paymentsResponse.records.find((p) => {
            const isPayment = p.type === 'payment';
            const amountMatches = String(p.amount) === String(tx.amount);
            const toMatches = !tx.destination || p.to === tx.destination;
            return isPayment && amountMatches && toMatches;
          });

          if (matchingPayment) {
            const hash = matchingPayment.transaction_hash;
            const updated = await confirmPayment({
              prisma, transaction: tx, hash, ledgerTime: matchingPayment.created_at,
              reason: `Reconciled to success via payment history match on ${senderPublicKey}`,
            });
            updatedCount += 1;
            loggerInstance.info(`Reconciled transaction ${tx.id} to success via payment history match on ${senderPublicKey}`);

            await notifyTransition(updated, 'success');
            continue;
          }
        } catch (err) {
          loggerInstance.warn(`Horizon error checking payment history for account ${senderPublicKey}: ${err.message}`);
        }
      }

      // 3. No Horizon match found. Only mark failed after the maximum stale
      //    age AND the ledger sequence window is confirmed closed — never on
      //    wall-clock alone if the window could still be open.
      const maxStaleCutoff = new Date(Date.now() - staleAgeMs * 3);
      if (tx.createdAt <= maxStaleCutoff && isLedgerSequenceExpired(tx, await ledgerClose())) {
        const updated = await transitionPaymentState({
          db: prisma,
          transactionId: tx.id,
          fromState: ['processing', 'pending'],
          toState: 'failed',
          actor: { type: 'system', id: 'reconciler' },
          reason: 'ledger_sequence_expired (no on-chain evidence)',
          metadata: {
            reconciliationError: 'ledger_sequence_expired',
            failedAt: new Date().toISOString(),
          },
        });
        updatedCount += 1;
        loggerInstance.info(`Reconciled stale transaction ${tx.id} to failed — ledger sequence expired, no on-chain evidence`);
        await notifyTransition(updated, 'failed');
      }
    } catch (err) {
      loggerInstance.error(`Error reconciling transaction ${tx.id}`, err.message);
    }
  }

  return { processedCount: staleTransactions.length, updatedCount };
};

const { decimalToRatio, getAssetRule, parseUnits } = require('../utils/money');

const canonicalizeMonetaryAmount = (amountStr, assetCode) => {
  if (amountStr == null || String(amountStr).trim() === '') return null;
  const rule = getAssetRule(assetCode);
  const ratio = decimalToRatio(amountStr);
  const factor = 10n ** BigInt(rule.precision);
  const rounded = (ratio.numerator * factor + ratio.denominator / 2n) / ratio.denominator;
  const whole = rounded / factor;
  const frac = (rounded % factor).toString().padStart(rule.precision, '0');
  return rule.precision > 0 ? `${whole}.${frac}` : `${whole}`;
};

const reconcileMonetaryValues = async ({
  prisma,
  apply = false,
  maxRecords = 1000,
  loggerInstance = logger,
} = {}) => {
  let checkedCount = 0;
  let invalidCount = 0;
  let fixedCount = 0;
  const errors = [];

  try {
    const quotes = await prisma.quote.findMany({
      take: maxRecords,
      orderBy: { createdAt: 'desc' },
    });

    for (const q of quotes) {
      checkedCount += 1;
      let needsFix = false;
      const updates = {};

      try {
        if (q.sourceAmount && q.sourceCurrency) {
          const canonical = canonicalizeMonetaryAmount(q.sourceAmount, q.sourceCurrency);
          if (canonical !== String(q.sourceAmount)) {
            needsFix = true;
            updates.sourceAmount = canonical;
          }
        }
        if (q.targetAmount && q.targetCurrency) {
          const canonical = canonicalizeMonetaryAmount(q.targetAmount, q.targetCurrency);
          if (canonical !== String(q.targetAmount)) {
            needsFix = true;
            updates.targetAmount = canonical;
          }
        }
        if (q.fee && q.sourceCurrency) {
          const canonical = canonicalizeMonetaryAmount(q.fee, q.sourceCurrency);
          if (canonical !== String(q.fee)) {
            needsFix = true;
            updates.fee = canonical;
          }
        }
        if (q.rate != null) {
          const canonicalRate = decimalToRatio(q.rate).decimal;
          if (canonicalRate !== String(q.rate)) {
            needsFix = true;
            updates.rate = canonicalRate;
          }
        }

        if (needsFix) {
          invalidCount += 1;
          if (apply) {
            await prisma.quote.update({
              where: { id: q.id },
              data: updates,
            });
            fixedCount += 1;
            loggerInstance.info(`Reconciled Quote ${q.id} monetary fields: ${JSON.stringify(updates)}`);
          }
        }
      } catch (err) {
        errors.push({ id: q.id, type: 'Quote', error: err.message });
      }
    }

    const transactions = await prisma.transaction.findMany({
      take: maxRecords,
      orderBy: { createdAt: 'desc' },
    });

    for (const tx of transactions) {
      checkedCount += 1;
      let needsFix = false;
      const updates = {};

      try {
        if (tx.amount && tx.asset) {
          const canonical = canonicalizeMonetaryAmount(tx.amount, tx.asset);
          if (canonical !== String(tx.amount)) {
            needsFix = true;
            updates.amount = canonical;
          }
        }

        if (needsFix) {
          invalidCount += 1;
          if (apply) {
            await prisma.transaction.update({
              where: { id: tx.id },
              data: updates,
            });
            fixedCount += 1;
            loggerInstance.info(`Reconciled Transaction ${tx.id} monetary fields: ${JSON.stringify(updates)}`);
          }
        }
      } catch (err) {
        errors.push({ id: tx.id, type: 'Transaction', error: err.message });
      }
    }
  } catch (err) {
    loggerInstance.error('Error during monetary reconciliation', err.message);
    errors.push({ error: err.message });
  }

  return { checkedCount, invalidCount, fixedCount, errors };
};

const signedUnits = (amount, precision) => {
  const raw = String(amount || '0').trim();
  const sign = raw.startsWith('-') ? -1n : 1n;
  return sign * parseUnits(raw.replace(/^-/, '') || '0', precision);
};

const sumPostingsByAsset = (postings = [], useStellarPrecision) => {
  const totals = new Map();
  for (const posting of postings) {
    const precision = useStellarPrecision ? 7 : getAssetRule(posting.asset).precision;
    totals.set(posting.asset, (totals.get(posting.asset) || 0n) + signedUnits(posting.amount, precision));
  }
  return totals;
};

const listLedgerDiscrepancies = async ({ prisma, maxEntries = 500 } = {}) => {
  const entries = await prisma.journalEntry.findMany({
    take: maxEntries,
    orderBy: { createdAt: 'desc' },
    include: { postings: true, transaction: true },
  });
  const discrepancies = [];
  for (const entry of entries) {
    const totals = sumPostingsByAsset(entry.postings, entry.transaction?.metadata?.pathPayment?.sourceDebit);
    for (const [asset, total] of totals.entries()) {
      if (total !== 0n) {
        discrepancies.push({ type: 'unbalanced_entry', journalEntryId: entry.id, transactionId: entry.transactionId, asset });
      }
    }
    if (entry.eventType === 'payment.settled' && entry.transaction && entry.transaction.status !== 'success') {
      discrepancies.push({ type: 'ledger_stellar_state_mismatch', journalEntryId: entry.id, transactionId: entry.transactionId, status: entry.transaction.status });
    }
  }
  return { checkedCount: entries.length, discrepancyCount: discrepancies.length, discrepancies };
};

const listStuckPayments = async ({
  prisma,
  staleAgeMs = 15 * 60 * 1000,
  maxTransactions = 50,
} = {}) => {
  const cutoff = new Date(Date.now() - staleAgeMs);
  const payments = await prisma.transaction.findMany({
    where: {
      status: { in: ['processing', 'pending', 'escalated'] },
      createdAt: { lte: cutoff },
    },
    take: maxTransactions,
    orderBy: { createdAt: 'asc' },
    include: {
      ledgerEntries: { include: { postings: { include: { account: true } } }, orderBy: { createdAt: 'asc' } },
      user: { select: { phoneNumber: true } },
    },
  });

  return payments.map((payment) => ({
    ...payment,
    retryHistory: Array.isArray(payment.metadata?.retryHistory) ? payment.metadata.retryHistory : [],
    ledgerEvidence: payment.ledgerEntries,
  }));
};

const requireReason = (reason) => {
  const text = String(reason || '').trim();
  if (text.length < 5) throw new Error('A reason of at least 5 characters is required.');
  return text;
};

const operatorResolveStuckPayment = async ({
  prisma,
  transactionId,
  action,
  reason,
  adminId,
  now = new Date(),
} = {}) => {
  const cleanReason = requireReason(reason);
  const allowed = new Set(['retry', 'mark_resolved', 'escalate']);
  if (!allowed.has(action)) throw new Error('Invalid stuck payment action.');

  return prisma.$transaction(async (tx) => {
    const transaction = await tx.transaction.findUnique({ where: { id: transactionId } });
    if (!transaction) throw new Error('Transaction not found.');
    if (['success', 'resolved'].includes(transaction.status)) {
      throw new Error('Settled or resolved payments cannot be retried.');
    }

    const metadata = typeof transaction.metadata === 'object' && transaction.metadata !== null ? transaction.metadata : {};
    const retryHistory = Array.isArray(metadata.retryHistory) ? metadata.retryHistory : [];
    const actionEvent = { action, reason: cleanReason, adminId, at: now.toISOString() };
    const nextStatus = action === 'retry' ? 'processing' : action === 'mark_resolved' ? 'resolved' : 'escalated';
    const nextMetadata = {
      ...metadata,
      retryHistory: action === 'retry' ? [...retryHistory, actionEvent] : retryHistory,
      operatorActions: [...(Array.isArray(metadata.operatorActions) ? metadata.operatorActions : []), actionEvent],
      resolvedAt: action === 'mark_resolved' ? now.toISOString() : metadata.resolvedAt,
      escalatedAt: action === 'escalate' ? now.toISOString() : metadata.escalatedAt,
    };

    const updated = await transitionPaymentState({
      db: tx,
      transactionId: transaction.id,
      fromState: transaction.status,
      toState: nextStatus,
      actor: { type: 'administrator', id: adminId },
      reason: cleanReason,
      metadata: nextMetadata,
    });

    const audit = {
      actorType: 'administrator',
      actorId: adminId,
      action: `admin.payment.${action}`,
      entityType: 'Transaction',
      entityId: transaction.id,
      metadata: { reason: cleanReason, previousStatus: transaction.status, nextStatus },
    };
    if (tx.auditLog?.create) await tx.auditLog.create({ data: audit });
    else await writeAuditLog(audit);

    return updated;
  });
};

module.exports = {
  reconcileStaleTransactions,
  reconcileMonetaryValues,
  listLedgerDiscrepancies,
  listStuckPayments,
  operatorResolveStuckPayment,
};
