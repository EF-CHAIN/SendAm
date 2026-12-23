// Durable inbox for provider webhook callbacks (#287).
//
// The webhook previously caught errors from status recording, logged them, and
// still returned 200. Meta treats that as "delivered", so a transient database
// failure permanently destroyed sent/delivered/read/failed evidence — the
// provider will never send it again.
//
// Here each batch item is persisted before the request is acknowledged, and
// processed afterwards with retry, dead-lettering, and replay. Acknowledgement
// then means "we have it durably", not "we managed to process it".

const logger = require('../utils/logger');

const STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  PROCESSED: 'processed',
  FAILED: 'failed',
  DEAD_LETTER: 'dead_letter',
});

/** Attempts before an event stops being retried and is dead-lettered. */
const MAX_ATTEMPTS = 8;

/** Exponential backoff, capped so a long outage does not stall the queue. */
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 15 * 60 * 1000;

/** Default replay window (5 minutes) and future clock-skew allowance (60 seconds). */
const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000;
const FUTURE_SKEW_TOLERANCE_MS = 60 * 1000;

/** Lease duration before an in-flight PROCESSING row is treated as stuck and reclaimable. */
const STALE_CLAIM_TIMEOUT_MS = 2 * 60 * 1000;

const backoffMs = (attempts) =>
  Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_CAP_MS);

/**
 * Parse a webhook timestamp (Unix seconds, Unix milliseconds, Date, or ISO string)
 * and verify it falls inside the replay protection window.
 */
const parseEventTimestampMs = (raw) => {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw.getTime();
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? (n < 1e12 ? n * 1000 : n) : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
};

const isWithinReplayWindow = (
  eventTimestamp,
  { now = new Date(), replayWindowMs = DEFAULT_REPLAY_WINDOW_MS } = {},
) => {
  const tsMs = parseEventTimestampMs(eventTimestamp);
  if (tsMs === null) return false;
  const nowMs = now.getTime();
  return tsMs >= nowMs - replayWindowMs && tsMs <= nowMs + FUTURE_SKEW_TOLERANCE_MS;
};

/**
 * Identity for one status callback item.
 *
 * Meta may redeliver an entire batch when any part of it is not acknowledged,
 * so identity has to be per item, not per request — otherwise a redelivery
 * either duplicates every item or is dropped wholesale. `(id, status,
 * timestamp)` is the same triple the existing status de-duplication uses.
 */
const statusEventKey = (statusEntry) =>
  `status:${statusEntry?.id}:${statusEntry?.status}:${statusEntry?.timestamp}`;

/**
 * Persist one callback item. Idempotent: a redelivered item resolves to the
 * row already stored rather than creating a second one or failing the request.
 *
 * Throws if the write genuinely cannot be made durable — the caller must then
 * refuse to acknowledge, so the provider retries.
 */
const recordInboundEvent = async (db, { eventType, eventKey, payload, provider = 'meta' }) => {
  try {
    const row = await db.webhookInboxEvent.create({
      data: { provider, eventType, eventKey, payload },
    });
    return { row, created: true };
  } catch (error) {
    if (error?.code === 'P2002') {
      const existing = await db.webhookInboxEvent.findUnique({
        where: { provider_eventKey: { provider, eventKey } },
      });
      // `created` distinguishes a genuinely new item from a redelivery. It
      // cannot be inferred from the row's state: a redelivered item that has
      // not been drained yet still looks exactly like a fresh one.
      if (existing) return { row: existing, created: false };
    }
    throw error;
  }
};

/**
 * Persist every status item in a webhook batch.
 *
 * Returns `{ stored, duplicates, failed }`. `failed` being non-empty is what
 * tells the controller it must not acknowledge: some evidence is not durable
 * yet, and only the provider can give it to us again.
 */
const ingestStatusBatch = async (db, statusEntries, { provider = 'meta' } = {}) => {
  const stored = [];
  const duplicates = [];
  const failed = [];

  for (const statusEntry of statusEntries) {
    const eventKey = statusEventKey(statusEntry);
    try {
      const { row, created } = await recordInboundEvent(db, {
        provider,
        eventType: 'status',
        eventKey,
        payload: statusEntry,
      });
      if (created) stored.push(row);
      else duplicates.push(row);
    } catch (error) {
      logger.error('webhook_inbox_persist_failed', { message: error.message, eventKey });
      failed.push({ eventKey, error: error.message });
    }
  }

  return { stored, duplicates, failed };
};

/**
 * Claim one pending event for processing.
 *
 * The status guard makes the claim atomic, so two workers draining the inbox
 * cannot process the same callback twice.
 */
const claimEvent = async (db, eventId, { now = new Date() } = {}) => {
  const claimed = await db.webhookInboxEvent.updateMany({
    where: { id: eventId, status: { in: [STATUS.PENDING, STATUS.FAILED] }, nextAttemptAt: { lte: now } },
    data: { status: STATUS.PROCESSING, claimedAt: now, attempts: { increment: 1 } },
  });
  return claimed.count === 1;
};

const markProcessed = async (db, eventId) =>
  db.webhookInboxEvent.update({
    where: { id: eventId },
    data: { status: STATUS.PROCESSED, processedAt: new Date(), lastError: null },
  });

/**
 * Record a processing failure and schedule the next attempt, or dead-letter
 * the event once it has exhausted its retries. Dead-lettered events are kept
 * and replayable — never discarded.
 */
const markFailed = async (db, eventId, error, { attempts, now = new Date() } = {}) => {
  const attemptCount = Number.isInteger(attempts) ? attempts : MAX_ATTEMPTS;
  const exhausted = attemptCount >= MAX_ATTEMPTS;

  return db.webhookInboxEvent.update({
    where: { id: eventId },
    data: {
      status: exhausted ? STATUS.DEAD_LETTER : STATUS.FAILED,
      lastError: String(error?.message || error || 'processing failed').slice(0, 500),
      nextAttemptAt: exhausted ? now : new Date(now.getTime() + backoffMs(attemptCount)),
    },
  });
};

/**
 * Drain due events through `handler`.
 *
 * Each event is isolated: one failure retries only itself and never blocks the
 * rest of the queue.
 */
const drainInbox = async (db, handler, { limit = 50, now = new Date() } = {}) => {
  const due = await db.webhookInboxEvent.findMany({
    where: { status: { in: [STATUS.PENDING, STATUS.FAILED] }, nextAttemptAt: { lte: now } },
    orderBy: { receivedAt: 'asc' },
    take: limit,
  });

  const result = { processed: 0, failed: 0, skipped: 0 };

  for (const event of due) {
    if (!(await claimEvent(db, event.id, { now }))) {
      result.skipped += 1;
      continue;
    }
    try {
      await handler(event);
      await markProcessed(db, event.id);
      result.processed += 1;
    } catch (error) {
      await markFailed(db, event.id, error, { attempts: event.attempts + 1, now });
      result.failed += 1;
      logger.error('webhook_inbox_process_failed', { message: error.message, eventId: event.id });
    }
  }

  return result;
};

/**
 * Return a dead-lettered or failed event to the queue for another attempt,
 * once an operator has addressed whatever was blocking it.
 */
const replayEvent = async (db, eventId, { now = new Date() } = {}) => {
  const replayed = await db.webhookInboxEvent.updateMany({
    where: { id: eventId, status: { in: [STATUS.DEAD_LETTER, STATUS.FAILED, STATUS.PROCESSING] } },
    data: { status: STATUS.PENDING, attempts: 0, nextAttemptAt: now, lastError: null, claimedAt: null },
  });
  return replayed.count === 1;
};

/**
 * Backlog metrics: how much is waiting, how much has been given up on, and how
 * old the oldest unprocessed event is. Age matters more than depth — a small
 * queue that is not moving is the real failure.
 */
const inboxStats = async (db, { now = new Date() } = {}) => {
  const [pending, failed, deadLettered, oldest] = await Promise.all([
    db.webhookInboxEvent.count({ where: { status: STATUS.PENDING } }),
    db.webhookInboxEvent.count({ where: { status: STATUS.FAILED } }),
    db.webhookInboxEvent.count({ where: { status: STATUS.DEAD_LETTER } }),
    db.webhookInboxEvent.findFirst({
      where: { status: { in: [STATUS.PENDING, STATUS.FAILED] } },
      orderBy: { receivedAt: 'asc' },
      select: { receivedAt: true },
    }),
  ]);

  return {
    pending,
    failed,
    deadLettered,
    backlog: pending + failed,
    oldestPendingAgeMs: oldest ? now.getTime() - new Date(oldest.receivedAt).getTime() : 0,
  };
};

/**
 * Atomically claim an inbound webhook event for immediate processing using
 * Postgres `INSERT ... ON CONFLICT DO NOTHING RETURNING *` when `$queryRaw`
 * is available, falling back to transactional/unique-guarded Prisma calls.
 *
 * Also enforces replay-window freshness when `eventTimestamp` is supplied and
 * safely reclaims stuck `processing` rows whose claim lease has expired.
 */
const claimInboundEventAtomic = async (
  db,
  {
    provider = 'meta',
    eventType = 'webhook',
    eventKey,
    payload,
    eventTimestamp = null,
    now = new Date(),
    replayWindowMs = DEFAULT_REPLAY_WINDOW_MS,
    staleClaimTimeoutMs = STALE_CLAIM_TIMEOUT_MS,
  },
) => {
  if (eventTimestamp !== null && eventTimestamp !== undefined) {
    if (!isWithinReplayWindow(eventTimestamp, { now, replayWindowMs })) {
      logger.warn('webhook_inbox_replay_window_rejected', { provider, eventKey, eventTimestamp });
      return { claimed: false, duplicate: false, staleReplay: true, reclaimed: false, row: null };
    }
  }

  // Prefer atomic Postgres INSERT ... ON CONFLICT DO NOTHING RETURNING *
  if (typeof db.$queryRaw === 'function') {
    const inserted = await db.$queryRaw`
      INSERT INTO "WebhookInboxEvent" ("provider", "eventType", "eventKey", "payload", "status", "attempts", "claimedAt", "receivedAt", "nextAttemptAt")
      VALUES (${provider}, ${eventType}, ${eventKey}, ${JSON.stringify(payload)}::jsonb, ${STATUS.PROCESSING}, 1, ${now}, ${now}, ${now})
      ON CONFLICT ("provider", "eventKey") DO NOTHING
      RETURNING *
    `;
    if (Array.isArray(inserted) && inserted.length === 1) {
      return { claimed: true, duplicate: false, staleReplay: false, reclaimed: false, row: inserted[0] };
    }
  } else {
    try {
      const row = await db.webhookInboxEvent.create({
        data: {
          provider,
          eventType,
          eventKey,
          payload,
          status: STATUS.PROCESSING,
          attempts: 1,
          claimedAt: now,
          receivedAt: now,
          nextAttemptAt: now,
        },
      });
      return { claimed: true, duplicate: false, staleReplay: false, reclaimed: false, row };
    } catch (error) {
      if (error?.code !== 'P2002') throw error;
    }
  }

  // Duplicate arrival: inspect existing row and atomically reclaim ONLY if stuck past lease timeout.
  const existing = await db.webhookInboxEvent.findUnique({
    where: { provider_eventKey: { provider, eventKey } },
  });
  if (!existing) {
    return { claimed: false, duplicate: true, staleReplay: false, reclaimed: false, row: null };
  }

  const staleCutoff = new Date(now.getTime() - staleClaimTimeoutMs);
  if (
    existing.status === STATUS.PROCESSING
    && existing.claimedAt
    && new Date(existing.claimedAt).getTime() <= staleCutoff.getTime()
    && (existing.attempts || 0) < MAX_ATTEMPTS
  ) {
    const reclaimed = await db.webhookInboxEvent.updateMany({
      where: {
        id: existing.id,
        status: STATUS.PROCESSING,
        claimedAt: { lte: staleCutoff },
      },
      data: {
        claimedAt: now,
        attempts: { increment: 1 },
      },
    });
    if (reclaimed.count === 1) {
      const refreshed = await db.webhookInboxEvent.findUnique({ where: { id: existing.id } });
      return { claimed: true, duplicate: false, staleReplay: false, reclaimed: true, row: refreshed || existing };
    }
  }

  return { claimed: false, duplicate: true, staleReplay: false, reclaimed: false, row: existing };
};

/**
 * Guarantee exactly-once downstream processing under simultaneous duplicate
 * webhook deliveries with automatic status transition (`processing -> processed | failed`).
 */
const processWebhookOnce = async (db, eventInput, handler) => {
  const now = eventInput.now || new Date();
  const claim = await claimInboundEventAtomic(db, { ...eventInput, now });
  if (!claim.claimed) {
    return {
      processed: false,
      duplicate: claim.duplicate,
      staleReplay: claim.staleReplay,
      row: claim.row,
    };
  }

  try {
    const output = await handler(claim.row);
    const updated = await markProcessed(db, claim.row.id);
    return {
      processed: true,
      duplicate: false,
      staleReplay: false,
      reclaimed: claim.reclaimed,
      row: updated,
      output,
    };
  } catch (error) {
    const attempts = claim.row.attempts || 1;
    const failedRow = await markFailed(db, claim.row.id, error, { attempts, now });
    logger.error('webhook_inbox_atomic_process_failed', {
      eventId: claim.row.id,
      eventKey: claim.row.eventKey,
      message: error.message,
    });
    throw Object.assign(error, { inboxRow: failedRow });
  }
};

/**
 * Recover rows stuck in `processing` past `staleClaimTimeoutMs` (e.g. pod OOM/crash)
 * back into `failed` so `drainInbox` can safely retry them.
 */
const recoverStuckEvents = async (
  db,
  { now = new Date(), staleClaimTimeoutMs = STALE_CLAIM_TIMEOUT_MS } = {},
) => {
  const cutoff = new Date(now.getTime() - staleClaimTimeoutMs);
  const res = await db.webhookInboxEvent.updateMany({
    where: {
      status: STATUS.PROCESSING,
      claimedAt: { lte: cutoff },
    },
    data: {
      status: STATUS.FAILED,
      nextAttemptAt: now,
      lastError: 'recovered_from_stale_processing_claim',
    },
  });
  return { recovered: res.count };
};

module.exports = {
  STATUS,
  MAX_ATTEMPTS,
  DEFAULT_REPLAY_WINDOW_MS,
  STALE_CLAIM_TIMEOUT_MS,
  backoffMs,
  parseEventTimestampMs,
  isWithinReplayWindow,
  statusEventKey,
  recordInboundEvent,
  ingestStatusBatch,
  claimEvent,
  claimInboundEventAtomic,
  processWebhookOnce,
  recoverStuckEvents,
  markProcessed,
  markFailed,
  drainInbox,
  replayEvent,
  inboxStats,
};
