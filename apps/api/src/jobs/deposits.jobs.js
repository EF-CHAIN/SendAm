// Deposit poller — #31 + #158
//
// Background loop that watches every Stellar wallet for inbound payments and
// notifies the owner over WhatsApp/sim.  Runs as a plain in-process
// setInterval (no Redis/BullMQ dependency at this scale).
//
// Design rules (from the issue spec, updated for #158):
//
//  1. New inbound payment → exactly one notification, cursor advanced.
//  2. Re-running with the same cursor → zero notifications.
//  3. Outbound payments and old history never notify.
//  4. One failing wallet never stalls the loop.
//  5. Atomic outbox: the cursor is advanced AND a durable outbox intent
//     (DepositOutboxRecord) is written in a single DB transaction BEFORE
//     attempting delivery.  A crash between persistence and delivery leaves a
//     pending outbox row that the retry worker will deliver exactly once via
//     the idempotent stellarPaymentId key — no lost or duplicate alerts.
//  6. First poll of a null-cursor wallet: initialise cursor to the latest
//     Horizon paging token without notifying.  This prevents replaying
//     the entire payment history when a wallet is first seen by the poller.
//  7. Multi-page Horizon results are drained within a single poll cycle so
//     no records are skipped when more than one page (200) of payments is
//     pending for a wallet.
//

'use strict';

const { server: horizonServer } = require('../config/stellar');
const prisma = require('../common/prisma');
const { sendTextMessage } = require('../services/whatsapp.service');
const { withOutboxTrace } = require('../services/notificationOutbox.service');
const { injectTraceContext } = require('../observability/tracing');
const { getExchangeRate } = require('../pricing/pricing.service');
const logger = require('../utils/logger');
const config = require('../config/env');
const assetIdentity = require('../wallet/assetIdentity');
const muxedAccounts = require('../wallet/muxedAccounts');
const { setGauge } = require('../observability/metrics');
const { t } = require('../i18n/messages');
const { formatAmountByLocale } = require('../i18n/formatters');
const { getRecipientDisplayCurrency } = require('../utils/validators');

// ---------------------------------------------------------------------------
// Forward-only cursor persistence
//
// Horizon paging tokens are monotonically increasing numeric strings. A replay
// (duplicate poll, stale replica, re-delivered page) must never move the saved
// cursor backwards, or already-credited payments would be fetched again. The
// guard is evaluated inside the same transaction that writes the outbox row.
// ---------------------------------------------------------------------------

/**
 * True when `candidate` should replace `current`. Numeric tokens (what Horizon
 * issues) compare numerically via BigInt so the cursor is forward-only. A token
 * that cannot be compared is accepted when it differs, so an unexpected format
 * can never freeze a wallet's cursor.
 */
const isCursorAhead = (candidate, current) => {
  if (candidate == null) return false;
  if (current == null) return true;
  if (candidate === current) return false;
  try {
    return BigInt(candidate) > BigInt(current);
  } catch (_e) {
    return true;
  }
};

/**
 * Persist `cursor` for a wallet only if it moves forward. Works with a Prisma
 * client or an interactive-transaction client. Returns true if written.
 */
const persistCursorIfAhead = async (client, walletId, cursor) => {
  const row = await client.wallet.findUnique({ where: { id: walletId }, select: { paymentCursor: true } });
  if (!isCursorAhead(cursor, row?.paymentCursor)) return false;
  await client.wallet.update({ where: { id: walletId }, data: { paymentCursor: cursor } });
  return true;
};

// ---------------------------------------------------------------------------
// Notification text — "You received 20 USDC (~₦31,000)"
// Localized through the i18n catalog in the customer's locale (#1316). The
// fiat hint is best-effort and in the customer's own display currency: if
// there is no currency for them, or no rate for it, the hint is omitted —
// it never falls back to naira.
// ---------------------------------------------------------------------------

const FIAT_HINT_FORMAT = Object.freeze({
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
  currencyDisplay: 'narrowSymbol',
});

/**
 * Format a deposit notification message.
 *
 * @param {string|number} amount   - e.g. "20.0000000"
 * @param {string}        asset    - e.g. "USDC" | "XLM" | "native"
 * @param {number|null}   fiatRate - units of `options.currency` per 1 unit of
 *   asset (may be null)
 * @param {boolean}       [trusted=true] - whether the issuer matches this
 *   service's configured issuer for `asset`. An untrusted deposit (e.g. a
 *   same-code token from an unrecognised issuer) is never worded as if it
 *   were the real, trusted asset — no fiat value is implied either (#285).
 * @param {object}        [options]
 * @param {string}        [options.locale='en'] - customer locale (en, fr, es)
 * @param {string|null}   [options.currency=null] - customer display currency
 *   (e.g. NGN, GHS, KES). Without one no fiat hint is shown.
 * @returns {string}
 */
const formatDepositMessage = (amount, asset, fiatRate, trusted = true, { locale = 'en', currency = null } = {}) => {
  const displayAsset = asset === 'native' ? 'XLM' : asset;
  const numericAmount = Number(amount);

  // Format the amount: strip trailing fractional zeros (e.g. "20.0000000" → "20"),
  // but only after the decimal point — never strip digits before it.
  let displayAmount;
  if (Number.isFinite(numericAmount)) {
    // toFixed(7) gives us a consistent representation, then strip trailing
    // decimal zeros and the decimal point if it becomes redundant.
    const fixed = numericAmount.toFixed(7);
    // Strip trailing zeros after decimal, then the decimal itself if empty.
    const stripped = fixed.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    displayAmount = Number(stripped).toLocaleString('en-US', { maximumFractionDigits: 7 });
  } else {
    displayAmount = String(amount);
  }

  if (!trusted) {
    return t('deposit_unrecognized_issuer', { amount: displayAmount, asset: displayAsset }, locale);
  }

  let hint = '';
  const rate = fiatRate == null ? NaN : Number(fiatRate);
  if (currency && Number.isFinite(rate) && Number.isFinite(numericAmount)) {
    const rounded = Math.round(numericAmount * rate);
    const value = formatAmountByLocale(rounded, currency, locale, FIAT_HINT_FORMAT);
    hint = t('deposit_value_hint', { value }, locale);
  }

  return t('deposit_received', { amount: displayAmount, asset: displayAsset, hint }, locale);
};

/**
 * The locale a deposit alert is written in: the notified user's saved locale,
 * resolved the way the WhatsApp assistant does (`user.locale || 'en'`; t()
 * itself falls back to en for anything unsupported). The wallet row may carry
 * its owner's locale already; anyone else (a muxed sub-account owner) is
 * looked up. Never throws: a lookup failure means English.
 */
const resolveRecipientLocale = async ({ prismaClient, userId, wallet }) => {
  if (userId && wallet?.userId === userId && wallet?.user?.locale) return wallet.user.locale;
  if (!userId || !prismaClient?.user?.findUnique) return wallet?.user?.locale || 'en';
  try {
    const user = await prismaClient.user.findUnique({ where: { id: userId }, select: { locale: true } });
    return user?.locale || 'en';
  } catch (_err) {
    return 'en';
  }
};

// ---------------------------------------------------------------------------
// Horizon helpers
// ---------------------------------------------------------------------------

/**
 * Fetch one page of payment operations for a public key, starting at cursor.
 * Returns { records, nextCursor }.
 *
 * We ask for `order=asc` with `cursor` so new payments arrive in
 * chronological order and we can advance the cursor page-by-page.
 *
 * @param {object} horizon - Horizon.Server instance (injected for tests)
 * @param {string} publicKey
 * @param {string|null} cursor - paging token; null means "from the beginning"
 * @returns {Promise<{ records: object[], nextCursor: string|null }>}
 */
const fetchPaymentsPage = async (horizon, publicKey, cursor) => {
  let builder = horizon
    .payments()
    .forAccount(publicKey)
    .order('asc')
    .limit(200);

  if (cursor != null) {
    builder = builder.cursor(cursor);
  }

  const page = await builder.call();
  const records = page.records || [];

  // The next cursor for this account is the paging_token of the last record
  // we received.  If the page was empty the cursor stays where it is.
  const lastRecord = records[records.length - 1];
  const nextCursor = lastRecord ? lastRecord.paging_token : cursor;

  return { records, nextCursor };
};

/**
 * Fetch the latest paging token for an account without replaying history.
 * Uses order=desc limit=1 when available, falls back to asc paging.
 */
const fetchLatestCursor = async (horizon, publicKey) => {
  try {
    const builder = horizon.payments().forAccount(publicKey).order('desc').limit(1);
    const page = await builder.call();
    const rec = page.records && page.records[0];
    if (rec && rec.paging_token) return rec.paging_token;
  } catch (_) {
    // fall through to asc fallback
  }
  // Fallback: fetch one asc page and use its last token (may be oldest if history >200
  // but still prevents empty-cursor crash; caller will advance via polling)
  try {
    const { nextCursor } = await fetchPaymentsPage(horizon, publicKey, null);
    return nextCursor;
  } catch (_) {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Per-wallet poll helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Per-wallet poll
// ---------------------------------------------------------------------------

/**
 * Poll one wallet for new inbound payments.
 *
 * Drains all Horizon pages (multi-page) within this single poll cycle and
 * persists each inbound payment atomically (wallet cursor + outbox upsert)
 * before attempting delivery. Duplicate Horizon records (same
 * stellarPaymentId) are idempotent across restarts and replicas via the
 * unique outbox key.
 *
 * @param {object} wallet   - Prisma Wallet row (needs id, publicKey, phoneNumber,
 *   paymentCursor; optionally user.locale)
 * @param {object} deps     - { horizon, prismaClient, notify, fetchRate }
 *   fetchRate(currency) resolves units of `currency` per 1 USDC, or null.
 */
const pollWallet = async (wallet, deps) => {
  const { horizon, prismaClient, notify, fetchRate } = deps;
  const { id, userId, publicKey, phoneNumber, paymentCursor } = wallet;

  const isFirstPoll = paymentCursor == null;

  // Rule 6: first poll — initialise cursor to latest without notifying.
  if (isFirstPoll) {
    const latest = await fetchLatestCursor(horizon, publicKey);
    if (latest != null) {
      await prismaClient.wallet.update({
        where: { id },
        data: { paymentCursor: latest },
      });
    }
    return;
  }

  // Fiat rates are fetched lazily, at most once per display currency per poll
  // cycle (best-effort; null is fine and simply omits the hint).
  const rateCache = new Map();
  const rateFor = async (currency) => {
    if (!currency || typeof fetchRate !== 'function') return null;
    if (!rateCache.has(currency)) {
      let rate = null;
      try {
        rate = await fetchRate(currency);
      } catch (rateErr) {
        logger.warn(`Deposit poller: ${currency} rate fetch failed for ${publicKey}: ${rateErr.message}`);
      }
      rateCache.set(currency, rate);
    }
    return rateCache.get(currency);
  };

  let cursor = paymentCursor;

  // Drain pages until Horizon returns <200 records or empty.
  while (true) {
    const { records, nextCursor } = await fetchPaymentsPage(horizon, publicKey, cursor);

    if (!records || records.length === 0) {
      if (nextCursor !== cursor && nextCursor != null) {
        await persistCursorIfAhead(prismaClient, id, nextCursor);
      }
      break;
    }

    // Filter to inbound payment_type records only (exclude create_account, etc.)
    // and exclude outbound (where the source account is this wallet).
    const inbound = records.filter(
      (r) => ['payment', 'path_payment_strict_receive', 'path_payment_strict_send'].includes(r.type) && r.to === publicKey,
    );

    if (inbound.length === 0) {
      // No new inbound payments on this page; advance cursor if records moved it.
      if (nextCursor !== cursor) {
        await persistCursorIfAhead(prismaClient, id, nextCursor);
        cursor = nextCursor;
        if (records.length < 200) break;
        // Continue to drain next page
        continue;
      }
      break;
    }

    for (const record of inbound) {
      const amount = record.amount;
      // Canonical identity — network + code + issuer, never code alone.
      // Anyone can issue a token called "USDC"; only an issuer matching this
      // service's configuration is ever labeled, valued, or notified as the
      // trusted asset (#285).
      const identity = assetIdentity.describeAsset({
        network: config.stellar.network,
        assetType: record.asset_type,
        code: record.asset_code,
        issuer: record.asset_issuer,
      });
      const asset = identity.code;

      if (!identity.trusted) {
        logger.warn(
          `Deposit poller: untrusted asset ${identity.assetId} received by wallet ${publicKey}; `
          + 'notifying without pricing or trusted labeling.',
        );
      }

      const newCursor = record.paging_token;
      // Key by stable Stellar identity for idempotency across restarts/replicas.
      // Prefer paging_token (Horizon's canonical paging key) then id.
      const stellarPaymentId = String(record.paging_token || record.id || record.transaction_hash);

      let shouldNotify = true;

      // ── Credit the user this money actually belongs to (#958) ──────────
      //
      // A muxed deposit arrives on the shared base account, so `to` matches
      // this wallet and the filter above lets it through — but the money
      // belongs to the sub-account's owner, who is usually NOT this wallet's
      // owner. Resolve ownership and credit it exactly once (the UNIQUE
      // DepositCredit.stellarPaymentId is what makes a replayed cursor or a
      // second replica harmless).
      //
      // Crediting is best-effort with respect to the loop: a failure here is
      // logged and the notification/cursor work still proceeds, because rule 4
      // of this file is that one failing wallet never stalls the sweep.
      let creditedUserId = userId || null;
      if (prismaClient.depositCredit) {
        try {
          const credit = await muxedAccounts.creditDeposit({
            record,
            wallet: {
              id, userId, publicKey, phoneNumber, network: wallet.network,
            },
            prismaClient,
            network: config.stellar.network,
          });

          if (credit.credited) {
            creditedUserId = credit.userId;
          } else if (credit.duplicate) {
            // Already credited on an earlier sweep: do not alert again.
            shouldNotify = false;
          } else {
            // Not credited (unknown sub-account, untrusted asset, wrong
            // destination...). The reason is already logged by creditDeposit.
            logger.warn(
              `Deposit poller: payment ${stellarPaymentId} not credited `
              + `(${credit.reason}) for wallet ${publicKey}.`,
            );
            if (credit.reason === muxedAccounts.DECLINE_REASONS.UNKNOWN_SUB_ACCOUNT) {
              // Nobody owns this yet — alerting the base wallet's owner would
              // tell the wrong person they were paid.
              shouldNotify = false;
            }
          }
        } catch (creditErr) {
          logger.error(
            `Deposit poller: crediting failed for payment ${stellarPaymentId} `
            + `on wallet ${publicKey}: ${creditErr.message}`,
          );
        }
      }

      // Send the alert to the resolved owner, not blindly to the base wallet.
      const notifyTarget = await muxedAccounts.resolveNotificationTarget({
        userId: creditedUserId,
        wallet: { userId, phoneNumber },
        prismaClient,
      });

      // Written for the person being notified: their locale, and a value hint
      // in their own display currency (from their phone's country).
      const locale = await resolveRecipientLocale({ prismaClient, userId: creditedUserId, wallet });
      const displayCurrency = getRecipientDisplayCurrency(notifyTarget || phoneNumber);
      // Policy: pricing only ever applies to an asset this service trusts —
      // an unrecognised issuer never gets a fiat value attached.
      const effectiveFiatRate = identity.trusted ? await rateFor(displayCurrency) : null;
      const message = formatDepositMessage(amount, asset, effectiveFiatRate, identity.trusted, {
        locale,
        currency: displayCurrency,
      });

      // Atomically write cursor AND outbox intent BEFORE sending.
      if (prismaClient.depositOutboxRecord) {
        const outboxTrace = injectTraceContext({});
        await prismaClient.$transaction(async (tx) => {
          await persistCursorIfAhead(tx, id, newCursor);
          await tx.depositOutboxRecord.upsert({
            where: { stellarPaymentId },
            create: {
              stellarPaymentId,
              walletId: id,
              userId: creditedUserId,
              phoneNumber: notifyTarget || phoneNumber,
              amount: String(amount),
              asset,
              assetIssuer: identity.issuer,
              network: identity.network,
              trusted: identity.trusted,
              fiatRate: effectiveFiatRate != null ? Number(effectiveFiatRate) : null,
              message,
              status: 'pending',
              ...(outboxTrace.traceparent ? { traceparent: outboxTrace.traceparent } : {}),
              ...(outboxTrace.tracestate ? { tracestate: outboxTrace.tracestate } : {}),
            },
            update: {},
          });
        });

        // Idempotency: if record already existed as delivered, skip duplicate notify.
        try {
          const existing = await prismaClient.depositOutboxRecord.findUnique({
            where: { stellarPaymentId },
          });
          if (existing && existing.status === 'delivered') {
            shouldNotify = false;
          }
        } catch (_) {
          // if lookup fails, still try notify; worst case duplicate is constrained by status check in worker
        }
      } else {
        await persistCursorIfAhead(prismaClient, id, newCursor);
      }

      if (notify && shouldNotify) {
        const notificationType = identity.trusted ? 'deposit_received' : 'unverified_asset_received';
        try {
          const res = await notify(notifyTarget || phoneNumber, message, {
            notification: {
              userId: creditedUserId,
              type: notificationType,
              referenceType: 'wallet',
              referenceId: id,
              idempotencyKey: `whatsapp:deposit:${stellarPaymentId}:${notificationType}`,
            },
          });

          if (prismaClient.depositOutboxRecord) {
            const providerMsgId = res && typeof res === 'object' ? (res.messageId || res.id || null) : null;
            await prismaClient.depositOutboxRecord.updateMany({
              where: { stellarPaymentId },
              data: {
                status: 'delivered',
                deliveredAt: new Date(),
                providerMessageId: providerMsgId,
              },
            });
          }
        } catch (err) {
          logger.warn(`Outbox alert delivery deferred for payment ${stellarPaymentId}: ${err.message}`);
          if (prismaClient.depositOutboxRecord) {
            await prismaClient.depositOutboxRecord.updateMany({
              where: { stellarPaymentId, status: 'pending' },
              data: {
                attempts: { increment: 1 },
                lastError: err.message,
              },
            });
          }
        }
      }
    }

    // Advance cursor to nextCursor if it is beyond last inbound's paging_token
    // (e.g. trailing outbound records after last inbound on this page).
    if (nextCursor !== cursor) {
      await persistCursorIfAhead(prismaClient, id, nextCursor);
      cursor = nextCursor;
    }

    if (records.length < 200) break;
    // otherwise continue draining next page
  }
};

/**
 * Process pending deposit outbox records with idempotent retries and dead-letter queue bounds.
 */
const processDepositOutbox = async ({ prismaClient = prisma, notify = sendTextMessage, maxAttempts = 5 } = {}) => {
  if (!prismaClient?.depositOutboxRecord) return { processed: 0, delivered: 0, failed: 0, deadLetters: 0 };
  const pendingRecords = await prismaClient.depositOutboxRecord.findMany({
    where: {
      status: 'pending',
      attempts: { lt: maxAttempts },
    },
    take: 50,
  });

  let delivered = 0;
  let failed = 0;
  let deadLetters = 0;

  for (const record of pendingRecords) {
    const nextAttempts = record.attempts + 1;
    const notificationType = record.trusted === false ? 'unverified_asset_received' : 'deposit_received';
    try {
      const res = await withOutboxTrace(record, 'outbox.deliver deposit', () => notify(record.phoneNumber, record.message, {
        notification: {
          userId: record.userId || null,
          type: notificationType,
          referenceType: 'wallet',
          referenceId: record.walletId,
          idempotencyKey: `whatsapp:deposit:${record.stellarPaymentId}:${notificationType}`,
        },
      }));
      const providerMsgId = res && typeof res === 'object' ? (res.messageId || res.id || null) : null;
      await prismaClient.depositOutboxRecord.update({
        where: { id: record.id },
        data: {
          status: 'delivered',
          deliveredAt: new Date(),
          providerMessageId: providerMsgId,
          attempts: nextAttempts,
        },
      });
      delivered += 1;
    } catch (err) {
      failed += 1;
      const isDead = nextAttempts >= maxAttempts;
      if (isDead) deadLetters += 1;
      await prismaClient.depositOutboxRecord.update({
        where: { id: record.id },
        data: {
          attempts: nextAttempts,
          lastError: err.message,
          status: isDead ? 'dead_letter' : 'pending',
        },
      });
    }
  }

  return { processed: pendingRecords.length, delivered, failed, deadLetters };
};

/**
 * Replay a failed or dead-letter outbox record by setting its status back to pending.
 */
const replayFailedDepositOutboxRecord = async ({ outboxId, prismaClient = prisma }) => {
  return prismaClient.depositOutboxRecord.update({
    where: { id: outboxId },
    data: { status: 'pending', attempts: 0, lastError: null },
  });
};

/**
 * Replay all dead-letter outbox records.
 */
const replayAllDeadLetters = async ({ prismaClient = prisma }) => {
  return prismaClient.depositOutboxRecord.updateMany({
    where: { status: 'dead_letter' },
    data: { status: 'pending', attempts: 0, lastError: null },
  });
};

/**
 * List deposit outbox records for operator inspection / replay UI.
 * Supports filtering by status and wallet. Returns newest first.
 */
const listDepositOutboxRecords = async ({ prismaClient = prisma, status = null, walletId = null, take = 50, skip = 0 } = {}) => {
  if (!prismaClient?.depositOutboxRecord) return [];
  const where = {};
  if (status) where.status = status;
  if (walletId) where.walletId = walletId;
  return prismaClient.depositOutboxRecord.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take,
    skip,
  });
};

/**
 * List undelivered (pending + failed + dead_letter) outbox records.
 * Convenience for operator dashboards and reconciliation scripts.
 */
const listUndeliveredDepositOutboxRecords = async ({ prismaClient = prisma, walletId = null, take = 50, skip = 0 } = {}) => {
  if (!prismaClient?.depositOutboxRecord) return [];
  const where = {
    status: { in: ['pending', 'failed', 'dead_letter'] },
  };
  if (walletId) where.walletId = walletId;
  return prismaClient.depositOutboxRecord.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take,
    skip,
  });
};

/**
 * Reconcile stuck pending records (older than threshold) for operators.
 * Returns the list of stuck records without mutating; callers can then call
 * replay helpers. This is intentionally read-only to avoid accidental bulk sends.
 */
const findStuckDepositOutboxRecords = async ({ prismaClient = prisma, olderThanMs = 30 * 60 * 1000, take = 50 } = {}) => {
  if (!prismaClient?.depositOutboxRecord) return [];
  const cutoff = new Date(Date.now() - olderThanMs);
  return prismaClient.depositOutboxRecord.findMany({
    where: {
      status: 'pending',
      updatedAt: { lt: cutoff },
    },
    orderBy: { updatedAt: 'asc' },
    take,
  });
};

/**
 * Retention cleanup rule: delete delivered outbox records older than N days.
 */
const cleanupDeliveredOutboxRecords = async ({ olderThanDays = 30, prismaClient = prisma } = {}) => {
  if (!prismaClient?.depositOutboxRecord) return { count: 0 };
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
  return prismaClient.depositOutboxRecord.deleteMany({
    where: {
      status: 'delivered',
      deliveredAt: { lt: cutoff },
    },
  });
};

// ---------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------

/**
 * Run one full sweep across all Stellar wallets.
 * Errors from individual wallets are logged and skipped — never allowed to
 * throw and stall the loop (rule 4).
 *
 * @param {object} deps - { horizon, prismaClient, notify, fetchRate }
 */
const runDepositSweep = async (deps) => {
  const { prismaClient } = deps;

  let wallets;
  try {
    // Scoped to this process's network (#283): polling a testnet wallet
    // against mainnet Horizon (or the reverse) reads the wrong ledger and can
    // credit a deposit that never happened on the network the user is on.
    wallets = await prismaClient.wallet.findMany({
      where: { chain: 'stellar', publicKey: { not: null }, network: config.stellar.network },
      select: {
        id: true, userId: true, publicKey: true, phoneNumber: true, paymentCursor: true, network: true,
        user: { select: { locale: true } },
      },
    });
  } catch (err) {
    logger.error(`Deposit poller: failed to load wallets: ${err.message}`);
    return false;
  }

  // Process wallets sequentially to stay within Horizon rate limits.
  // Parallelising across hundreds of wallets would exhaust the per-IP quota.
  for (const wallet of wallets) {
    try {
      await pollWallet(wallet, deps);
    } catch (err) {
      // Rule 4: log and move on — never let one wallet stall the loop.
      logger.error(
        `Deposit poller: error polling wallet ${wallet.publicKey}: ${err.message}`,
      );
    }
  }

  // Also process pending outbox records
  try {
    await processDepositOutbox(deps);
  } catch (err) {
    logger.error(`Deposit poller: outbox worker error: ${err.message}`);
    return false;
  }
  return true;
};

// ---------------------------------------------------------------------------
// Public: start / stop
// ---------------------------------------------------------------------------

const DEFAULT_INTERVAL_MS = 30_000; // 30 s

/**
 * Start the deposit poller.  Returns a stop function.
 *
 * @param {object} [options]
 * @param {number}   [options.intervalMs]   - Poll interval in ms (default 30 s)
 * @param {object}   [options.horizon]      - Horizon.Server instance (default: config)
 * @param {object}   [options.prismaClient] - Prisma client (default: shared singleton)
 * @param {Function} [options.notify]       - (phoneNumber, text) → Promise (default: whatsapp.service)
 * @param {Function} [options.fetchRate]    - (currency) → Promise<number|null>: units of the
 *   customer's display currency per 1 USDC (default: getExchangeRate USDC→currency)
 * @returns {{ stop: Function }}
 */
const startDepositPoller = ({
  intervalMs = DEFAULT_INTERVAL_MS,
  horizon = horizonServer,
  prismaClient = prisma,
  notify = sendTextMessage,
  fetchRate = (currency) => getExchangeRate({ sourceCurrency: 'USDC', targetCurrency: currency }),
} = {}) => {
  const deps = { horizon, prismaClient, notify, fetchRate };
  let lastSuccessfulSweepAt = 0;
  setGauge('sendam_deposit_sweep_last_success_timestamp_seconds', () => lastSuccessfulSweepAt / 1000);
  setGauge('sendam_deposit_sweep_age_seconds', () => (
    lastSuccessfulSweepAt ? Math.max(0, (Date.now() - lastSuccessfulSweepAt) / 1000) : -1
  ));

  const sweep = async () => {
    if (await runDepositSweep(deps)) lastSuccessfulSweepAt = Date.now();
  };

  logger.info(`Deposit poller started (interval: ${intervalMs}ms)`);

  // Run immediately on start, then on each interval tick.
  sweep().catch((err) => {
    logger.error(`Deposit poller: initial sweep error: ${err.message}`);
  });

  const timer = setInterval(() => {
    sweep().catch((err) => {
      logger.error(`Deposit poller: sweep error: ${err.message}`);
    });
  }, intervalMs);

  // Unref so the timer doesn't prevent the process from exiting on SIGTERM.
  if (timer.unref) timer.unref();

  const stop = () => {
    clearInterval(timer);
    logger.info('Deposit poller stopped.');
  };

  return { stop };
};

module.exports = {
  isCursorAhead,
  persistCursorIfAhead,
  startDepositPoller,
  // Exported for unit tests and outbox management
  formatDepositMessage,
  resolveRecipientLocale,
  pollWallet,
  runDepositSweep,
  processDepositOutbox,
  replayFailedDepositOutboxRecord,
  replayAllDeadLetters,
  cleanupDeliveredOutboxRecords,
  listDepositOutboxRecords,
  listUndeliveredDepositOutboxRecords,
  findStuckDepositOutboxRecords,
};

