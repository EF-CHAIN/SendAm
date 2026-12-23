'use strict';

const crypto = require('node:crypto');
const axios = require('axios');
const config = require('../config/env');
const logger = require('../utils/logger');
const { increment, setGauge } = require('../observability/metrics');
const { outboundHeaders } = require('../observability/context');
const { t } = require('../i18n/messages');

/**
 * Monotonic progression ranks for SEP-24 transaction lifecycle states (#1382).
 * Active states advance monotonically; terminal states (>= 100) are immutable.
 */
const SEP24_STATUS_RANK = Object.freeze({
  incomplete: 0,
  pending_user_transfer_start: 10,
  pending_user: 15,
  pending_trust: 15,
  pending_user_transfer_complete: 20,
  pending_external: 30,
  pending_anchor: 40,
  pending_stellar: 50,
  completed: 100,
  refunded: 100,
  expired: 100,
  error: 100,
  no_market: 100,
  too_small: 100,
  too_large: 100,
});

const SEP24_TERMINAL_SET = Object.freeze(new Set([
  'completed',
  'refunded',
  'expired',
  'error',
  'no_market',
  'too_small',
  'too_large',
]));

const canTransitionSep24Status = (currentStatus, nextStatus) => {
  const next = String(nextStatus || '').trim().toLowerCase();
  if (!(next in SEP24_STATUS_RANK)) {
    return {
      allowed: false,
      duplicate: false,
      regressive: false,
      terminalLocked: false,
      reason: 'unknown_status',
    };
  }
  const current = currentStatus ? String(currentStatus).trim().toLowerCase() : null;
  if (!current || !(current in SEP24_STATUS_RANK)) {
    return {
      allowed: true,
      duplicate: false,
      regressive: false,
      terminalLocked: false,
      reason: 'initial_status',
    };
  }
  if (current === next) {
    return {
      allowed: false,
      duplicate: true,
      regressive: false,
      terminalLocked: SEP24_TERMINAL_SET.has(current),
      reason: 'duplicate_status',
    };
  }
  if (SEP24_TERMINAL_SET.has(current)) {
    return {
      allowed: false,
      duplicate: false,
      regressive: true,
      terminalLocked: true,
      reason: 'terminal_status_immutable',
    };
  }
  if (SEP24_STATUS_RANK[next] < SEP24_STATUS_RANK[current]) {
    return {
      allowed: false,
      duplicate: false,
      regressive: true,
      terminalLocked: false,
      reason: 'regressive_status_transition',
    };
  }
  return {
    allowed: true,
    duplicate: false,
    regressive: false,
    terminalLocked: false,
    reason: 'forward_transition',
  };
};

const reconcileCompletedSep24ToLedger = async ({
  transaction,
  anchorTransactionId,
  kind = 'deposit',
  assetCode = 'USDC',
  amount = null,
  amountFee = null,
  stellarTransactionId = null,
  prismaClient = null,
  recordClearingTransferFn = null,
} = {}) => {
  const refBase = `sep24:${String(anchorTransactionId || transaction?.id || '').trim()}`;
  const settlementRef = `${refBase}:settlement`;
  const existingSep24 = transaction?.metadata?.sep24 || {};

  if (existingSep24.ledgerReconciled && existingSep24.ledgerEntryId) {
    return {
      reconciled: false,
      alreadyReconciled: true,
      reference: existingSep24.ledgerReference || settlementRef,
      ledgerEntryId: existingSep24.ledgerEntryId,
    };
  }

  const resolvedAmount = amount != null && String(amount).trim() !== ''
    ? String(amount).trim()
    : (transaction?.amount != null ? String(transaction.amount).trim() : null);

  if (!resolvedAmount || Number(resolvedAmount) <= 0 || !Number.isFinite(Number(resolvedAmount))) {
    return {
      reconciled: false,
      alreadyReconciled: false,
      skipped: true,
      reason: 'non_positive_amount',
      reference: settlementRef,
    };
  }

  if (!recordClearingTransferFn && !prismaClient?.ledgerEntry?.create) {
    return {
      reconciled: false,
      alreadyReconciled: false,
      skipped: true,
      reason: 'ledger_unavailable',
      reference: settlementRef,
    };
  }

  if (prismaClient?.ledgerEntry?.findFirst) {
    const existing = await prismaClient.ledgerEntry.findFirst({
      where: { reference: settlementRef },
    });
    if (existing) {
      return {
        reconciled: false,
        alreadyReconciled: true,
        reference: settlementRef,
        ledgerEntryId: existing.id || null,
      };
    }
  }

  const { CLEARING_ACCOUNTS, recordClearingTransfer } = require('../payment/doubleEntryLedger');
  const writer = recordClearingTransferFn || recordClearingTransfer;
  const isWithdrawal = String(kind || '').toLowerCase().includes('withdraw');
  const customerAccount = transaction?.userId
    ? `user:${transaction.userId}`
    : CLEARING_ACCOUNTS.CUSTOMER_DEPOSITS;
  const currency = String(assetCode || transaction?.asset || 'USDC').trim().toUpperCase();

  const entry = await writer({
    debitAccountId: isWithdrawal ? customerAccount : CLEARING_ACCOUNTS.STELLAR_SETTLEMENT,
    creditAccountId: isWithdrawal ? CLEARING_ACCOUNTS.OFFRAMP_SUSPENSE : customerAccount,
    amount: resolvedAmount,
    currency,
    description: `SEP-24 ${isWithdrawal ? 'withdrawal' : 'deposit'} settlement (${anchorTransactionId})`,
    transactionId: transaction?.id || null,
    reference: settlementRef,
    metadata: {
      rail: 'sep24',
      kind: isWithdrawal ? 'withdrawal' : 'deposit',
      anchorTransactionId,
      ...(stellarTransactionId ? { stellarTransactionId } : {}),
    },
    prisma: prismaClient,
  });

  let feeEntry = null;
  if (amountFee != null && Number(amountFee) > 0 && Number.isFinite(Number(amountFee))) {
    const feeRef = `${refBase}:fee`;
    const existingFee = prismaClient?.ledgerEntry?.findFirst
      ? await prismaClient.ledgerEntry.findFirst({ where: { reference: feeRef } })
      : null;
    if (!existingFee) {
      feeEntry = await writer({
        debitAccountId: customerAccount,
        creditAccountId: CLEARING_ACCOUNTS.PLATFORM_FEE_REVENUE,
        amount: String(amountFee).trim(),
        currency,
        description: `SEP-24 ${isWithdrawal ? 'withdrawal' : 'deposit'} anchor fee (${anchorTransactionId})`,
        transactionId: transaction?.id || null,
        reference: feeRef,
        metadata: {
          rail: 'sep24',
          kind: isWithdrawal ? 'withdrawal' : 'deposit',
          anchorTransactionId,
        },
        prisma: prismaClient,
      });
    }
  }

  return {
    reconciled: true,
    alreadyReconciled: false,
    reference: settlementRef,
    ledgerEntryId: entry?.id || null,
    feeLedgerEntryId: feeEntry?.id || null,
  };
};

const getDefaultPrisma = () => {
  try {
    return require('../common/prisma');
  } catch (_err) {
    return null;
  }
};

const getDefaultNotify = () => require('../services/whatsapp.service').sendTextMessage;

const getDefaultAuditLogger = () => {
  try {
    return require('../common/audit.service').writeAuditLog;
  } catch (_err) {
    return null;
  }
};

const getDefaultEventAppender = () => {
  try {
    return require('../common/event.service').appendEvent;
  } catch (_err) {
    return null;
  }
};

const SEP24_ACTIVE_STATUSES = Object.freeze([
  'incomplete',
  'pending_user_transfer_start',
  'pending_user_transfer_complete',
  'pending_external',
  'pending_anchor',
  'pending_stellar',
  'pending_trust',
  'pending_user',
]);

const SEP24_TERMINAL_STATUSES = Object.freeze([
  'completed',
  'refunded',
  'expired',
  'error',
  'no_market',
  'too_small',
  'too_large',
]);

const SEP24_STATUSES = Object.freeze([
  ...SEP24_ACTIVE_STATUSES,
  ...SEP24_TERMINAL_STATUSES,
]);

const SEP24_TO_INTERNAL_STATUS = Object.freeze({
  incomplete: 'pending',
  pending_user_transfer_start: 'pending',
  pending_user_transfer_complete: 'processing',
  pending_external: 'processing',
  pending_anchor: 'processing',
  pending_stellar: 'processing',
  pending_trust: 'pending',
  pending_user: 'pending',
  completed: 'success',
  refunded: 'reversed',
  expired: 'expired',
  error: 'failed',
  no_market: 'failed',
  too_small: 'failed',
  too_large: 'failed',
});

const DEFAULT_POLL_INTERVAL_MS = 15000;
const DEFAULT_BATCH_SIZE = 50;

// Adaptive polling backoff thresholds (#1382): fast initially (<10m),
// slower after 10m, and gentle long-tail backoff after 60m or consecutive errors.
const ADAPTIVE_POLL_FAST_MS = 15_000;
const ADAPTIVE_POLL_SLOW_THRESHOLD_MS = 10 * 60 * 1000;
const ADAPTIVE_POLL_MEDIUM_MS = 60_000;
const ADAPTIVE_POLL_LONG_THRESHOLD_MS = 60 * 60 * 1000;
const ADAPTIVE_POLL_SLOW_MS = 300_000;
const ADAPTIVE_POLL_MAX_MS = 600_000;

/**
 * Computes the adaptive poll interval for an active SEP-24 transaction based on
 * its elapsed age and consecutive error count.
 *
 * - Age < 10 minutes: fast polling (`15s` default)
 * - 10 minutes <= Age < 60 minutes: medium polling (`60s` default)
 * - Age >= 60 minutes: slow polling (`300s` default)
 * - Consecutive poll errors multiply the base interval exponentially up to `maxMs`.
 */
const computeAdaptivePollIntervalMs = ({
  createdAt = null,
  startedAt = null,
  consecutiveErrors = 0,
  nowMs = Date.now(),
  fastMs = ADAPTIVE_POLL_FAST_MS,
  mediumMs = ADAPTIVE_POLL_MEDIUM_MS,
  slowMs = ADAPTIVE_POLL_SLOW_MS,
  slowAfterMs = ADAPTIVE_POLL_SLOW_THRESHOLD_MS,
  longAfterMs = ADAPTIVE_POLL_LONG_THRESHOLD_MS,
  maxMs = ADAPTIVE_POLL_MAX_MS,
} = {}) => {
  const originRaw = startedAt || createdAt;
  const originMs = originRaw instanceof Date
    ? originRaw.getTime()
    : (typeof originRaw === 'number' ? originRaw : Date.parse(String(originRaw || '')));
  const ageMs = Number.isFinite(originMs) ? Math.max(0, nowMs - originMs) : 0;

  let baseIntervalMs = fastMs;
  if (ageMs >= longAfterMs) {
    baseIntervalMs = slowMs;
  } else if (ageMs >= slowAfterMs) {
    baseIntervalMs = mediumMs;
  }

  const errCount = Math.max(0, Math.floor(Number(consecutiveErrors) || 0));
  const multiplier = errCount > 0 ? (2 ** Math.min(errCount, 4)) : 1;
  return Math.min(maxMs, Math.round(baseIntervalMs * multiplier));
};

/**
 * Determines whether a SEP-24 transaction is due for another poll tick at `nowMs`.
 * Transactions that have never been polled are always immediately due.
 */
const isTransactionDueForPoll = (transaction, nowMs = Date.now(), options = {}) => {
  const sep24 = transaction?.metadata?.sep24;
  if (!sep24 || typeof sep24 !== 'object') return true;

  if (sep24.nextPollAt) {
    const nextMs = Date.parse(String(sep24.nextPollAt));
    if (Number.isFinite(nextMs)) {
      return nowMs >= nextMs;
    }
  }

  if (!sep24.lastPolledAt) return true;
  const lastMs = Date.parse(String(sep24.lastPolledAt));
  if (!Number.isFinite(lastMs)) return true;

  const intervalMs = computeAdaptivePollIntervalMs({
    createdAt: transaction?.createdAt,
    startedAt: sep24.startedAt,
    consecutiveErrors: sep24.consecutivePollErrors || 0,
    nowMs,
    ...options,
  });
  return (nowMs - lastMs) >= intervalMs;
};

const isTerminalSep24Status = (status) =>
  SEP24_TERMINAL_STATUSES.includes(String(status || '').trim().toLowerCase());

const isKnownSep24Status = (status) =>
  SEP24_STATUSES.includes(String(status || '').trim().toLowerCase());

// Statuses that produce a customer alert; each has a `sep24_<status>` key in
// i18n/messages.js (en, fr, es) — #1316.
const SEP24_NOTIFIED_STATUSES = Object.freeze([
  'pending_user_transfer_start',
  'pending_user_transfer_complete',
  'pending_trust',
  'pending_user',
  'pending_external',
  'pending_anchor',
  'pending_stellar',
  'completed',
  'refunded',
  'expired',
  'error',
  'no_market',
  'too_small',
  'too_large',
]);

/**
 * Customer-facing text for a SEP-24 status change, in the customer's locale
 * (falls back to en). Amounts, references, anchor messages and links are
 * passed through unchanged; only the surrounding wording is translated.
 * Returns null for statuses that do not notify.
 */
const formatSep24StatusMessage = ({
  anchorStatus,
  kind = 'deposit',
  amount,
  assetCode = 'USDC',
  anchorTransactionId,
  message,
  moreInfoUrl,
  stellarTransactionId,
  locale = 'en',
} = {}) => {
  const status = String(anchorStatus || '').trim().toLowerCase();
  if (!SEP24_NOTIFIED_STATUSES.includes(status)) return null;

  const isWithdrawal = String(kind).toLowerCase().includes('withdraw');
  const params = {
    action: t(isWithdrawal ? 'sep24_action_withdrawal' : 'sep24_action_deposit', {}, locale),
    amount: amount ? `${amount} ${assetCode}` : assetCode,
    asset: assetCode,
    ref: anchorTransactionId ? t('sep24_ref', { id: anchorTransactionId }, locale) : '',
    detail: message ? t('sep24_detail', { message }, locale) : '',
    link: moreInfoUrl ? t('sep24_link', { url: moreInfoUrl }, locale) : '',
    stellarTx: stellarTransactionId ? t('sep24_stellar_tx', { id: stellarTransactionId }, locale) : '',
  };

  return t(`sep24_${status}`, params, locale);
};

const fetchAnchorTransaction = async ({
  transferServerUrl,
  anchorTransactionId,
  jwt = null,
  lang = null,
  axiosImpl = axios,
  timeoutMs = Number(config?.requestLimits?.upstreamTimeoutMs ?? 10000),
} = {}) => {
  const baseUrl = String(transferServerUrl || config?.stellar?.sep24Url || '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('SEP-24 transferServerUrl is required to poll transaction status');
  }
  if (!anchorTransactionId) {
    throw new Error('anchorTransactionId is required to poll SEP-24 transaction status');
  }

  const token = jwt ? String(jwt).trim().replace(/^Bearer\s+/i, '') : '';
  const headers = {
    ...outboundHeaders(),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const response = await axiosImpl.get(`${baseUrl}/transaction`, {
    params: {
      id: String(anchorTransactionId),
      ...(lang ? { lang } : {}),
    },
    headers,
    timeout: timeoutMs,
  });

  const payload = response.data?.transaction || response.data;
  if (!payload || !payload.id || !payload.status) {
    throw new Error(`Malformed SEP-24 /transaction response for anchor transaction ${anchorTransactionId}`);
  }
  return payload;
};

const applySep24StatusUpdate = async ({
  transaction,
  anchorTransaction,
  source = 'poll',
  prismaClient = getDefaultPrisma(),
  notify = getDefaultNotify(),
  writeAuditLog = getDefaultAuditLogger(),
  appendEvent = getDefaultEventAppender(),
  recordClearingTransfer = null,
  nowMs = Date.now(),
} = {}) => {
  if (!transaction) {
    throw new Error('transaction is required to apply SEP-24 status update');
  }

  const nextAnchorStatus = String(anchorTransaction?.status || '').trim().toLowerCase();
  if (!isKnownSep24Status(nextAnchorStatus)) {
    throw new Error(`Unknown SEP-24 status: ${anchorTransaction?.status}`);
  }

  const existingMeta = transaction.metadata && typeof transaction.metadata === 'object'
    ? transaction.metadata
    : {};
  const existingSep24 = existingMeta.sep24 && typeof existingMeta.sep24 === 'object'
    ? existingMeta.sep24
    : {};

  const anchorTransactionId = String(
    anchorTransaction?.id
      || existingSep24.anchorTransactionId
      || transaction.providerTransactionId
      || '',
  ).trim();

  const currentAnchorStatus = existingSep24.anchorStatus
    ? String(existingSep24.anchorStatus).trim().toLowerCase()
    : null;

  const transition = canTransitionSep24Status(currentAnchorStatus, nextAnchorStatus);
  if (!transition.allowed) {
    if (transition.regressive) {
      increment('sendam_sep24_regressive_transitions_blocked_total', {
        from: currentAnchorStatus || 'none',
        to: nextAnchorStatus,
        source,
      });
      logger.warn('sep24_regressive_status_ignored', {
        transactionId: transaction.id,
        anchorTransactionId,
        fromAnchorStatus: currentAnchorStatus,
        attemptedAnchorStatus: nextAnchorStatus,
        reason: transition.reason,
        source,
      });
    }
    return {
      updated: false,
      duplicate: transition.duplicate,
      ignoredTerminal: transition.terminalLocked && !transition.duplicate,
      ignoredRegression: transition.regressive,
      transactionId: transaction.id,
      anchorTransactionId,
      anchorStatus: currentAnchorStatus || nextAnchorStatus,
      attemptedStatus: nextAnchorStatus,
      internalStatus: transaction.status,
      notified: false,
      ledgerReconciliation: {
        reconciled: false,
        alreadyReconciled: Boolean(existingSep24.ledgerReconciled),
      },
    };
  }

  const internalStatus = SEP24_TO_INTERNAL_STATUS[nextAnchorStatus];
  const nowIso = new Date(nowMs).toISOString();
  const stellarTransactionId = anchorTransaction?.stellar_transaction_id
    || anchorTransaction?.stellar_tx_id
    || existingSep24.stellarTransactionId
    || null;
  const externalTransactionId = anchorTransaction?.external_transaction_id
    || existingSep24.externalTransactionId
    || null;
  const amountIn = anchorTransaction?.amount_in != null
    ? String(anchorTransaction.amount_in)
    : (existingSep24.amountIn || null);
  const amountOut = anchorTransaction?.amount_out != null
    ? String(anchorTransaction.amount_out)
    : (existingSep24.amountOut || null);
  const amountFee = anchorTransaction?.amount_fee != null
    ? String(anchorTransaction.amount_fee)
    : (existingSep24.amountFee || null);
  const kind = anchorTransaction?.kind || existingSep24.kind || transaction.type || 'deposit';
  const assetCode = existingSep24.assetCode || anchorTransaction?.asset_code || transaction.asset || 'USDC';
  const moreInfoUrl = anchorTransaction?.more_info_url || existingSep24.moreInfoUrl || null;
  const anchorMessage = anchorTransaction?.message || null;

  const existingHistory = Array.isArray(existingSep24.statusHistory) ? existingSep24.statusHistory : [];
  const nextHistory = [
    ...existingHistory,
    {
      from: currentAnchorStatus,
      to: nextAnchorStatus,
      source,
      timestamp: nowIso,
      ...(anchorMessage ? { message: anchorMessage } : {}),
    },
  ];

  const notifiedStatuses = Array.isArray(existingSep24.notifiedStatuses)
    ? [...existingSep24.notifiedStatuses]
    : [];

  let ledgerReconciliation = null;
  if (nextAnchorStatus === 'completed') {
    ledgerReconciliation = await reconcileCompletedSep24ToLedger({
      transaction,
      anchorTransactionId,
      kind,
      assetCode,
      amount: amountOut || amountIn || (transaction.amount && transaction.amount !== '0' ? transaction.amount : null),
      amountFee,
      stellarTransactionId,
      prismaClient,
      recordClearingTransferFn: recordClearingTransfer,
    });
  }

  const pollIntervalMs = isTerminalSep24Status(nextAnchorStatus)
    ? null
    : computeAdaptivePollIntervalMs({
      createdAt: transaction.createdAt,
      startedAt: anchorTransaction?.started_at || existingSep24.startedAt || null,
      consecutiveErrors: 0,
      nowMs,
    });

  let updatedSep24Meta = {
    ...existingSep24,
    anchorTransactionId,
    anchorStatus: nextAnchorStatus,
    previousAnchorStatus: currentAnchorStatus,
    kind,
    assetCode,
    amountIn,
    amountOut,
    amountFee,
    externalTransactionId,
    stellarTransactionId,
    moreInfoUrl,
    message: anchorMessage,
    startedAt: anchorTransaction?.started_at || existingSep24.startedAt || null,
    completedAt: anchorTransaction?.completed_at || existingSep24.completedAt || null,
    lastSource: source,
    updatedAt: nowIso,
    statusHistory: nextHistory,
    notifiedStatuses,
    ...(source === 'poll' ? {
      lastPolledAt: nowIso,
      pollAttempts: (Number(existingSep24.pollAttempts) || 0) + 1,
      consecutivePollErrors: 0,
      ...(pollIntervalMs != null ? {
        pollIntervalMs,
        nextPollAt: new Date(nowMs + pollIntervalMs).toISOString(),
      } : {
        pollIntervalMs: null,
        nextPollAt: null,
      }),
    } : {}),
    ...(ledgerReconciliation?.reconciled ? {
      ledgerReconciled: true,
      ledgerReconciledAt: nowIso,
      ledgerEntryId: ledgerReconciliation.ledgerEntryId,
      ledgerReference: ledgerReconciliation.reference,
    } : {}),
  };

  let updatedTransaction = transaction;
  if (prismaClient?.transaction?.update) {
    const resolvedAmount = amountIn && (!transaction.amount || transaction.amount === '0')
      ? amountIn
      : undefined;

    updatedTransaction = await prismaClient.transaction.update({
      where: { id: transaction.id },
      data: {
        status: internalStatus,
        ...(stellarTransactionId ? { txHash: String(stellarTransactionId) } : {}),
        ...(resolvedAmount ? { amount: resolvedAmount } : {}),
        metadata: {
          ...existingMeta,
          sep24: updatedSep24Meta,
        },
      },
    });
  }

  increment('sendam_sep24_status_transitions_total', {
    from: currentAnchorStatus || 'none',
    to: nextAnchorStatus,
    source,
  });

  if (typeof writeAuditLog === 'function') {
    await writeAuditLog({
      actorType: 'system',
      actorId: source === 'webhook' ? 'sep24_webhook' : 'sep24_poller',
      action: 'sep24.status.transitioned',
      entityType: 'Transaction',
      entityId: String(transaction.id),
      metadata: {
        anchorTransactionId,
        fromAnchorStatus: currentAnchorStatus,
        toAnchorStatus: nextAnchorStatus,
        internalStatus,
        source,
      },
    }).catch((err) => logger.warn('sep24_audit_log_failed', { message: err.message }));
  }

  if (typeof appendEvent === 'function') {
    await appendEvent({
      eventType: 'sep24.status.updated',
      aggregateType: 'Transaction',
      aggregateId: String(transaction.id),
      actorType: 'system',
      actorId: source === 'webhook' ? 'sep24_webhook' : 'sep24_poller',
      payload: {
        anchorTransactionId,
        from: currentAnchorStatus,
        to: nextAnchorStatus,
        internalStatus,
        source,
      },
    }).catch(() => {});
  }

  const phoneNumber = transaction.user?.phoneNumber
    || transaction.recipientPhoneNumber
    || existingSep24.phoneNumber
    || anchorTransaction?.phone_number
    || null;

  const notificationText = formatSep24StatusMessage({
    // Same resolution as the WhatsApp assistant: the user's saved locale, else en.
    locale: transaction.user?.locale || 'en',
    anchorStatus: nextAnchorStatus,
    kind,
    amount: amountOut || amountIn || (transaction.amount && transaction.amount !== '0' ? transaction.amount : null),
    assetCode,
    anchorTransactionId,
    message: anchorMessage,
    moreInfoUrl,
    stellarTransactionId,
  });

  let notified = false;
  if (
    phoneNumber
    && notificationText
    && typeof notify === 'function'
    && !notifiedStatuses.includes(nextAnchorStatus)
  ) {
    try {
      const sendResult = await notify(phoneNumber, notificationText, {
        ...(prismaClient?.notification?.create ? { prisma: prismaClient } : {}),
        notification: {
          userId: transaction.userId || null,
          type: isTerminalSep24Status(nextAnchorStatus) ? 'sep24_terminal_update' : 'sep24_progress_update',
          referenceType: 'transaction',
          referenceId: transaction.id,
        },
      });

      const failedOutcome = sendResult === null
        || sendResult?.outcome === 'permanent_failure'
        || sendResult?.outcome === 'unknown';

      if (failedOutcome) {
        increment('sendam_sep24_notifications_total', { status: nextAnchorStatus, result: 'failed' });
        logger.warn('sep24_notification_failed', {
          transactionId: transaction.id,
          anchorTransactionId,
          status: nextAnchorStatus,
          outcome: sendResult?.outcome || 'transient_failure',
        });
      } else {
        notified = true;
        notifiedStatuses.push(nextAnchorStatus);
        updatedSep24Meta = {
          ...updatedSep24Meta,
          notifiedStatuses,
        };
        if (prismaClient?.transaction?.update) {
          await prismaClient.transaction.update({
            where: { id: transaction.id },
            data: {
              metadata: {
                ...(updatedTransaction?.metadata || existingMeta),
                sep24: updatedSep24Meta,
              },
            },
          });
        }
        increment('sendam_sep24_notifications_total', { status: nextAnchorStatus, result: 'sent' });
      }
    } catch (err) {
      increment('sendam_sep24_notifications_total', { status: nextAnchorStatus, result: 'failed' });
      logger.warn('sep24_notification_error', {
        transactionId: transaction.id,
        anchorTransactionId,
        status: nextAnchorStatus,
        message: err.message,
      });
      if (prismaClient?.transaction?.update) {
        await prismaClient.transaction.update({
          where: { id: transaction.id },
          data: {
            metadata: {
              ...(updatedTransaction?.metadata || existingMeta),
              sep24: {
                ...updatedSep24Meta,
                lastNotificationError: err.message,
              },
            },
          },
        }).catch(() => {});
      }
    }
  }

  return {
    updated: true,
    duplicate: false,
    ignoredTerminal: false,
    ignoredRegression: false,
    transactionId: transaction.id,
    anchorTransactionId,
    previousAnchorStatus: currentAnchorStatus,
    anchorStatus: nextAnchorStatus,
    internalStatus,
    terminal: isTerminalSep24Status(nextAnchorStatus),
    notified,
    ...(ledgerReconciliation ? { ledgerReconciliation } : {}),
  };
};

const recordPollBackoffMetadata = async ({
  transaction,
  prismaClient,
  nowMs,
  consecutivePollErrors = 0,
  lastPollError = null,
}) => {
  if (!prismaClient?.transaction?.update || !transaction?.id) return;
  const existingMeta = transaction.metadata && typeof transaction.metadata === 'object'
    ? transaction.metadata
    : {};
  const existingSep24 = existingMeta.sep24 && typeof existingMeta.sep24 === 'object'
    ? existingMeta.sep24
    : {};
  const pollIntervalMs = computeAdaptivePollIntervalMs({
    createdAt: transaction.createdAt,
    startedAt: existingSep24.startedAt || null,
    consecutiveErrors: consecutivePollErrors,
    nowMs,
  });
  const nowIso = new Date(nowMs).toISOString();

  await prismaClient.transaction.update({
    where: { id: transaction.id },
    data: {
      metadata: {
        ...existingMeta,
        sep24: {
          ...existingSep24,
          lastPolledAt: nowIso,
          pollIntervalMs,
          nextPollAt: new Date(nowMs + pollIntervalMs).toISOString(),
          pollAttempts: (Number(existingSep24.pollAttempts) || 0) + 1,
          consecutivePollErrors,
          ...(lastPollError ? { lastPollError } : {}),
        },
      },
    },
  }).catch(() => {});
};

const pollSep24Transaction = async (transaction, deps = {}) => {
  const sep24Meta = transaction?.metadata?.sep24 || {};
  const anchorTransactionId = transaction?.providerTransactionId || sep24Meta.anchorTransactionId;
  if (!anchorTransactionId) {
    throw new Error(`Transaction ${transaction?.id} is missing SEP-24 anchorTransactionId`);
  }

  const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
  const transferServerUrl = sep24Meta.transferServerUrl
    || deps.transferServerUrl
    || config?.stellar?.sep24Url;

  let jwt = sep24Meta.jwt || deps.jwt || null;
  if (!jwt && typeof deps.resolveJwt === 'function') {
    jwt = await deps.resolveJwt(transaction);
  }

  const anchorTransaction = await fetchAnchorTransaction({
    transferServerUrl,
    anchorTransactionId,
    jwt,
    axiosImpl: deps.axiosImpl || axios,
    timeoutMs: deps.timeoutMs,
  });

  const outcome = await applySep24StatusUpdate({
    transaction,
    anchorTransaction,
    source: 'poll',
    prismaClient: deps.prismaClient,
    notify: deps.notify,
    writeAuditLog: deps.writeAuditLog,
    appendEvent: deps.appendEvent,
    recordClearingTransfer: deps.recordClearingTransfer || null,
    nowMs,
  });

  if (!outcome.updated && !isTerminalSep24Status(outcome.anchorStatus)) {
    await recordPollBackoffMetadata({
      transaction,
      prismaClient: deps.prismaClient,
      nowMs,
      consecutivePollErrors: 0,
    });
  }

  return outcome;
};

const runSep24PollSweep = async (deps = {}) => {
  const prismaClient = deps.prismaClient || getDefaultPrisma();
  if (!prismaClient?.transaction?.findMany) {
    return { ok: true, polled: 0, updated: 0, terminal: 0, unchanged: 0, skippedBackoff: 0, errors: 0 };
  }

  const batchSize = Number(deps.batchSize || DEFAULT_BATCH_SIZE);
  const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
  const respectBackoff = deps.respectBackoff !== undefined
    ? Boolean(deps.respectBackoff)
    : typeof deps.now === 'function';

  let activeTransactions;
  try {
    activeTransactions = await prismaClient.transaction.findMany({
      where: {
        rail: 'sep24',
        status: { in: ['pending', 'processing'] },
      },
      include: {
        user: { select: { id: true, phoneNumber: true, locale: true } },
      },
      orderBy: { updatedAt: 'asc' },
      take: batchSize,
    });
  } catch (err) {
    logger.error('sep24_poller_load_failed', { message: err.message });
    return { ok: false, polled: 0, updated: 0, terminal: 0, unchanged: 0, skippedBackoff: 0, errors: 1 };
  }

  let polled = 0;
  let updated = 0;
  let terminal = 0;
  let unchanged = 0;
  let skippedBackoff = 0;
  let errors = 0;

  for (const tx of activeTransactions) {
    if (respectBackoff && !isTransactionDueForPoll(tx, nowMs)) {
      skippedBackoff += 1;
      continue;
    }

    polled += 1;
    try {
      const outcome = await pollSep24Transaction(tx, { ...deps, prismaClient, now: () => nowMs });
      if (outcome.updated) {
        updated += 1;
        if (outcome.terminal) terminal += 1;
      } else {
        unchanged += 1;
      }
    } catch (err) {
      errors += 1;
      const prevErrors = Number(tx?.metadata?.sep24?.consecutivePollErrors) || 0;
      await recordPollBackoffMetadata({
        transaction: tx,
        prismaClient,
        nowMs,
        consecutivePollErrors: prevErrors + 1,
        lastPollError: err.message,
      });
      logger.error('sep24_poll_transaction_failed', {
        transactionId: tx?.id,
        anchorTransactionId: tx?.providerTransactionId || tx?.metadata?.sep24?.anchorTransactionId,
        message: err.message,
      });
    }
  }

  return { ok: true, polled, updated, terminal, unchanged, skippedBackoff, errors };
};

const startSep24Poller = ({
  intervalMs = Number(config?.stellar?.sep24PollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
  prismaClient = getDefaultPrisma(),
  notify = getDefaultNotify(),
  axiosImpl = axios,
  resolveJwt = null,
  transferServerUrl = null,
  jwt = null,
  batchSize = DEFAULT_BATCH_SIZE,
  respectBackoff = true,
  recordClearingTransfer = null,
  runImmediately = true,
} = {}) => {
  const deps = {
    prismaClient,
    notify,
    axiosImpl,
    resolveJwt,
    transferServerUrl,
    jwt,
    batchSize,
    respectBackoff,
    recordClearingTransfer,
  };

  let lastSuccessfulSweepAt = 0;
  let inFlight = false;

  setGauge('sendam_sep24_poll_sweep_last_success_timestamp_seconds', () => lastSuccessfulSweepAt / 1000);
  setGauge('sendam_sep24_poll_sweep_age_seconds', () => (
    lastSuccessfulSweepAt ? Math.max(0, (Date.now() - lastSuccessfulSweepAt) / 1000) : -1
  ));

  const runOnce = async () => {
    if (inFlight) {
      return { ok: true, skipped: true, reason: 'sweep_in_flight' };
    }
    inFlight = true;
    try {
      const result = await runSep24PollSweep(deps);
      if (result.ok) {
        lastSuccessfulSweepAt = Date.now();
      }
      return result;
    } finally {
      inFlight = false;
    }
  };

  logger.info('sep24_poller_started', { intervalMs });

  if (runImmediately) {
    runOnce().catch((err) => {
      logger.error('sep24_poller_initial_sweep_failed', { message: err.message });
    });
  }

  const timer = setInterval(() => {
    runOnce().catch((err) => {
      logger.error('sep24_poller_sweep_failed', { message: err.message });
    });
  }, intervalMs);

  if (timer.unref) timer.unref();

  const stop = () => {
    clearInterval(timer);
    logger.info('sep24_poller_stopped');
  };

  return { stop, runOnce };
};

const verifyAnchorWebhookSignature = ({ rawBody, signature, secret } = {}) => {
  if (!secret || !signature || rawBody == null) return false;

  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const receivedHex = String(signature).trim().replace(/^sha256=/i, '');
  if (!/^[0-9a-fA-F]+$/.test(receivedHex)) return false;

  const expectedHex = crypto
    .createHmac('sha256', String(secret))
    .update(rawText)
    .digest('hex');

  const receivedBuf = Buffer.from(receivedHex.toLowerCase(), 'utf8');
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  if (receivedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(receivedBuf, expectedBuf);
};

const parseWebhookTransactionPayload = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('Invalid SEP-24 webhook payload'), { statusCode: 400 });
  }
  const tx = payload.transaction && typeof payload.transaction === 'object'
    ? payload.transaction
    : payload;

  const anchorTransactionId = String(tx.id || tx.transaction_id || '').trim();
  const status = String(tx.status || '').trim().toLowerCase();

  if (!anchorTransactionId || !status) {
    throw Object.assign(new Error('SEP-24 webhook payload must include transaction id and status'), {
      statusCode: 400,
    });
  }
  if (!isKnownSep24Status(status)) {
    throw Object.assign(new Error(`Unsupported SEP-24 status in webhook payload: ${status}`), {
      statusCode: 400,
    });
  }

  return {
    ...tx,
    id: anchorTransactionId,
    status,
  };
};

const handleSep24WebhookCallback = async (payload, options = {}) => {
  const prismaClient = options.prismaClient || options.prisma || getDefaultPrisma();
  const txPayload = parseWebhookTransactionPayload(payload);

  let dbTransaction = null;
  if (prismaClient?.transaction?.findFirst) {
    dbTransaction = await prismaClient.transaction.findFirst({
      where: { providerTransactionId: txPayload.id },
      include: { user: true },
    });
  }

  if (!dbTransaction && txPayload.external_transaction_id && prismaClient?.transaction?.findUnique) {
    dbTransaction = await prismaClient.transaction.findUnique({
      where: { id: String(txPayload.external_transaction_id) },
      include: { user: true },
    });
  }

  if (!dbTransaction) {
    increment('sendam_sep24_webhooks_total', { status: txPayload.status, result: 'unmatched' });
    logger.info('sep24_webhook_unmatched', {
      anchorTransactionId: txPayload.id,
      status: txPayload.status,
    });
    return {
      processed: true,
      unmatched: true,
      updated: false,
      anchorTransactionId: txPayload.id,
      anchorStatus: txPayload.status,
      notified: false,
    };
  }

  const result = await applySep24StatusUpdate({
    transaction: dbTransaction,
    anchorTransaction: txPayload,
    source: 'webhook',
    prismaClient,
    notify: options.notify || getDefaultNotify(),
    writeAuditLog: options.writeAuditLog || getDefaultAuditLogger(),
    appendEvent: options.appendEvent || getDefaultEventAppender(),
    recordClearingTransfer: options.recordClearingTransfer || null,
  });

  increment('sendam_sep24_webhooks_total', {
    status: txPayload.status,
    result: result.updated ? 'updated' : 'ignored',
  });

  return {
    processed: true,
    unmatched: false,
    ...result,
  };
};

const createSep24WebhookHandler = (options = {}) => async (req, res, next) => {
  try {
    // Lazy: the middleware requires this module for verifyAnchorWebhookSignature.
    const { checkAnchorSignature } = require('../middlewares/verifyAnchorSignature');
    const signatureCheck = checkAnchorSignature(req, { secret: options.webhookSecret });
    if (!signatureCheck.ok) {
      increment('sendam_sep24_webhooks_total', {
        status: 'unknown',
        result: signatureCheck.status === 503 ? 'not_configured' : 'invalid_signature',
      });
      return res.status(signatureCheck.status).json({
        success: false,
        error: signatureCheck.error,
      });
    }

    const result = await handleSep24WebhookCallback(req.body, options);
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error.statusCode === 400) {
      increment('sendam_sep24_webhooks_total', { status: 'unknown', result: 'malformed' });
      return res.status(400).json({
        success: false,
        error: error.message,
      });
    }
    return next(error);
  }
};

module.exports = {
  SEP24_ACTIVE_STATUSES,
  SEP24_TERMINAL_STATUSES,
  SEP24_STATUSES,
  SEP24_STATUS_RANK,
  SEP24_TO_INTERNAL_STATUS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_BATCH_SIZE,
  ADAPTIVE_POLL_FAST_MS,
  ADAPTIVE_POLL_SLOW_THRESHOLD_MS,
  ADAPTIVE_POLL_MEDIUM_MS,
  ADAPTIVE_POLL_LONG_THRESHOLD_MS,
  ADAPTIVE_POLL_SLOW_MS,
  ADAPTIVE_POLL_MAX_MS,
  isTerminalSep24Status,
  isKnownSep24Status,
  canTransitionSep24Status,
  computeAdaptivePollIntervalMs,
  isTransactionDueForPoll,
  reconcileCompletedSep24ToLedger,
  formatSep24StatusMessage,
  fetchAnchorTransaction,
  applySep24StatusUpdate,
  pollSep24Transaction,
  runSep24PollSweep,
  startSep24Poller,
  verifyAnchorWebhookSignature,
  parseWebhookTransactionPayload,
  handleSep24WebhookCallback,
  createSep24WebhookHandler,
};
