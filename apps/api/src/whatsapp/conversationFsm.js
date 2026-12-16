'use strict';

/**
 * Conversational Finite State Machine (FSM) with Redis Session Persistence
 *
 * Implements a state machine for multi-step conversational flows:
 *   - States: IDLE, AWAITING_AMOUNT, AWAITING_CONFIRMATION, AWAITING_PIN
 *   - Persists state and session context in Redis with a configurable
 *     inactivity TTL (FSM_INACTIVITY_TTL_MINUTES, default 15 minutes)
 *   - Preserves state across server restarts
 *   - Handles inactivity timeouts cleanly with informative resume prompts
 *   - Accepts global escape commands (cancel, menu, balance, help) from every state
 *   - Drops partial draft payloads (amount, quote, confirmation flags) on timeout
 *     or escape so a stale draft can never be resumed or parsed as the next input
 *
 * Issues: #975, #1122
 */

const { canonicalizePhoneNumber } = require('../utils/validators');
const { getRedisConnection } = require('../config/redis');
const config = require('../config/env');
const logger = require('../utils/logger');

// ── Constants & States ────────────────────────────────────────────────────────

const STATES = Object.freeze({
  IDLE: 'IDLE',
  AWAITING_AMOUNT: 'AWAITING_AMOUNT',
  AWAITING_CONFIRMATION: 'AWAITING_CONFIRMATION',
  AWAITING_PIN: 'AWAITING_PIN',
});

const DEFAULT_INACTIVITY_TTL_MINUTES = 15;

/**
 * Coerces the configured inactivity TTL into a positive number of minutes.
 * A missing, non-numeric or non-positive value falls back to the 15-minute default
 * instead of producing a session that expires immediately or never.
 */
const resolveInactivityTtlMinutes = (value) => {
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_INACTIVITY_TTL_MINUTES;
  return minutes;
};

const FSM_INACTIVITY_TTL_MINUTES = resolveInactivityTtlMinutes(
  config.whatsapp && config.whatsapp.fsmInactivityTtlMinutes !== undefined
    ? config.whatsapp.fsmInactivityTtlMinutes
    : process.env.FSM_INACTIVITY_TTL_MINUTES
);

const SESSION_TTL_SECONDS = Math.round(FSM_INACTIVITY_TTL_MINUTES * 60);
const EXPIRED_ARCHIVE_TTL_SECONDS = 30 * 60; // 30 minutes archive for resume prompt

// Global escape commands. They end whatever multi-step flow is in progress from any
// state so the message is answered as a command instead of being read as flow input
// (e.g. "balance" arriving in AWAITING_AMOUNT must not become a recipient name).
const ESCAPE_COMMANDS = Object.freeze(['menu', 'balance', 'help']);
const CANCEL_KEYWORDS = Object.freeze(['cancel', 'no', 'stop', 'annuler']);

// Context keys that only exist while a draft send is in progress. They are removed
// when the draft is abandoned (timeout or escape) so nothing stale can be resumed.
const DRAFT_CONTEXT_KEYS = Object.freeze([
  'amount',
  'asset',
  'quoteId',
  'quoteFee',
  'quoteExpiresAt',
  'confirmedAt',
  'pin',
]);

const KEY_PREFIX = 'whatsapp:fsm:session:';
const EXPIRED_KEY_PREFIX = 'whatsapp:fsm:expired:';

// In-memory fallback store when Redis is unavailable or in memory-only test environments
const memorySessionStore = new Map();
const memoryExpiredStore = new Map();

// ── Helpers ───────────────────────────────────────────────────────────────────

const getSessionKey = (phoneNumber) => `${KEY_PREFIX}${canonicalizePhoneNumber(phoneNumber)}`;
const getExpiredKey = (phoneNumber) => `${EXPIRED_KEY_PREFIX}${canonicalizePhoneNumber(phoneNumber)}`;

const isEscapeCommand = (text) => ESCAPE_COMMANDS.includes(String(text || '').trim().toLowerCase());
const isCancelKeyword = (text) => CANCEL_KEYWORDS.includes(String(text || '').trim().toLowerCase());

/**
 * Removes every draft-only field from a session context.
 * What survives is presentation context (who the send was for), never a value the
 * next message could be validated against: no amount, quote, or confirmation flag.
 */
const clearDraftPayload = (context = {}) => {
  const cleaned = { ...context };
  for (const key of DRAFT_CONTEXT_KEYS) delete cleaned[key];
  return cleaned;
};

/**
 * Builds the archived record for a session that expired from inactivity.
 * The archived copy keeps only a display summary for the resume prompt; the draft
 * itself is dropped, so a resumed session always starts from a fresh amount.
 */
const buildExpiredArchive = (session, nowMs = Date.now()) => {
  const context = session && session.context ? session.context : {};
  return {
    ...session,
    state: STATES.IDLE,
    previousState: (session && session.state) || STATES.IDLE,
    context: clearDraftPayload(context),
    draftSummary: {
      amount: context.amount || null,
      asset: context.asset || null,
    },
    draftCleared: true,
    draftClearedAt: new Date(nowMs).toISOString(),
  };
};

const getActiveRedis = (injectedRedis) => {
  if (injectedRedis) return injectedRedis;
  try {
    const redis = getRedisConnection(config);
    if (redis && (redis.status === 'ready' || redis.status === 'connect')) {
      return redis;
    }
    return redis || null;
  } catch {
    return null;
  }
};

/**
 * Resets the in-memory fallback stores (useful for test isolation).
 */
const _resetMemoryStores = () => {
  memorySessionStore.clear();
  memoryExpiredStore.clear();
};

/**
 * Valid transitions between states.
 */
const ALLOWED_TRANSITIONS = {
  [STATES.IDLE]: [STATES.IDLE, STATES.AWAITING_AMOUNT, STATES.AWAITING_CONFIRMATION],
  [STATES.AWAITING_AMOUNT]: [STATES.AWAITING_CONFIRMATION, STATES.IDLE],
  [STATES.AWAITING_CONFIRMATION]: [STATES.AWAITING_PIN, STATES.AWAITING_AMOUNT, STATES.IDLE],
  [STATES.AWAITING_PIN]: [STATES.IDLE, STATES.AWAITING_CONFIRMATION],
};

const isValidTransition = (fromState, toState) => {
  if (toState === STATES.IDLE) return true; // Can always cancel / reset to IDLE
  const allowed = ALLOWED_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.includes(toState));
};

// ── Session Storage & Retrieval ───────────────────────────────────────────────

/**
 * Saves a session to Redis with the configured 10-minute TTL.
 */
const saveSession = async (phoneNumber, sessionData, { redis: injectedRedis, ttlSeconds = SESSION_TTL_SECONDS } = {}) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const key = getSessionKey(canonicalPhone);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  const record = {
    phoneNumber: canonicalPhone,
    state: sessionData.state || STATES.IDLE,
    context: sessionData.context || {},
    updatedAt: now.toISOString(),
    expiresAt,
    previousState: sessionData.previousState || null,
  };

  const serialized = JSON.stringify(record);
  const redis = getActiveRedis(injectedRedis);

  if (redis && typeof redis.set === 'function') {
    try {
      await redis.set(key, serialized, 'EX', ttlSeconds);
      return record;
    } catch (err) {
      logger.warn('fsm_redis_save_failed_fallback_memory', { key, error: err.message });
    }
  }

  // Fallback to in-memory store
  memorySessionStore.set(key, { data: record, expiresAtMs: now.getTime() + ttlSeconds * 1000 });
  return record;
};

/**
 * Retrieves the active session for a phone number.
 * Checks for expiration and archives expired sessions for informative resume prompts.
 */
const getSession = async (phoneNumber, { redis: injectedRedis, now = Date.now() } = {}) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const key = getSessionKey(canonicalPhone);
  const redis = getActiveRedis(injectedRedis);

  let raw = null;

  if (redis && typeof redis.get === 'function') {
    try {
      raw = await redis.get(key);
    } catch (err) {
      logger.warn('fsm_redis_get_failed_fallback_memory', { key, error: err.message });
    }
  }

  if (!raw && memorySessionStore.has(key)) {
    const mem = memorySessionStore.get(key);
    if (mem.expiresAtMs < now) {
      memorySessionStore.delete(key);
      // Archive the expired session without its draft payload
      const archived = buildExpiredArchive(mem.data, now);
      memoryExpiredStore.set(getExpiredKey(canonicalPhone), {
        data: archived,
        expiresAtMs: now + EXPIRED_ARCHIVE_TTL_SECONDS * 1000,
      });
      return {
        phoneNumber: canonicalPhone,
        state: STATES.IDLE,
        context: {},
        expired: true,
        previousSession: archived,
      };
    }
    return mem.data;
  }

  if (!raw) {
    // Check if there is an archived expired session
    const expiredRecord = await getExpiredSession(canonicalPhone, { redis });
    if (expiredRecord) {
      return {
        phoneNumber: canonicalPhone,
        state: STATES.IDLE,
        context: {},
        expired: true,
        previousSession: expiredRecord,
      };
    }

    return {
      phoneNumber: canonicalPhone,
      state: STATES.IDLE,
      context: {},
      expired: false,
      previousSession: null,
    };
  }

  try {
    const session = JSON.parse(raw);
    const expireTime = new Date(session.expiresAt).getTime();

    if (expireTime < now) {
      // Session has expired: drop the draft and keep only a display summary
      const archived = buildExpiredArchive(session, now);
      await clearSession(canonicalPhone, { redis, archiveExpired: true, expiredSession: archived });
      return {
        phoneNumber: canonicalPhone,
        state: STATES.IDLE,
        context: {},
        expired: true,
        previousSession: archived,
      };
    }

    return session;
  } catch (err) {
    logger.error('fsm_parse_session_failed', { key, error: err.message });
    return {
      phoneNumber: canonicalPhone,
      state: STATES.IDLE,
      context: {},
      expired: false,
      previousSession: null,
    };
  }
};

/**
 * Archives an expired session so the user can be offered a resume prompt.
 */
const archiveExpiredSession = async (phoneNumber, sessionData, { redis: injectedRedis } = {}) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const key = getExpiredKey(canonicalPhone);
  const redis = getActiveRedis(injectedRedis);
  const serialized = JSON.stringify(sessionData);

  if (redis && typeof redis.set === 'function') {
    try {
      await redis.set(key, serialized, 'EX', EXPIRED_ARCHIVE_TTL_SECONDS);
      return;
    } catch (err) {
      logger.warn('fsm_redis_archive_expired_failed', { key, error: err.message });
    }
  }

  memoryExpiredStore.set(key, {
    data: sessionData,
    expiresAtMs: Date.now() + EXPIRED_ARCHIVE_TTL_SECONDS * 1000,
  });
};

/**
 * Retrieves an archived expired session if available.
 */
const getExpiredSession = async (phoneNumber, { redis: injectedRedis } = {}) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const key = getExpiredKey(canonicalPhone);
  const redis = getActiveRedis(injectedRedis);

  if (redis && typeof redis.get === 'function') {
    try {
      const raw = await redis.get(key);
      if (raw) return JSON.parse(raw);
    } catch (err) {
      logger.warn('fsm_redis_get_expired_failed', { key, error: err.message });
    }
  }

  const mem = memoryExpiredStore.get(key);
  if (mem) {
    if (mem.expiresAtMs > Date.now()) return mem.data;
    memoryExpiredStore.delete(key);
  }

  return null;
};

/**
 * Clears an active session from Redis.
 */
const clearSession = async (
  phoneNumber,
  { redis: injectedRedis, archiveExpired = false, expiredSession = null } = {}
) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const key = getSessionKey(canonicalPhone);
  const redis = getActiveRedis(injectedRedis);

  if (archiveExpired && expiredSession) {
    await archiveExpiredSession(canonicalPhone, expiredSession, { redis });
  }

  if (redis && typeof redis.del === 'function') {
    try {
      await redis.del(key);
    } catch (err) {
      logger.warn('fsm_redis_clear_failed', { key, error: err.message });
    }
  }

  memorySessionStore.delete(key);
};

/**
 * Clears any archived expired session.
 */
const clearExpiredArchive = async (phoneNumber, { redis: injectedRedis } = {}) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const key = getExpiredKey(canonicalPhone);
  const redis = getActiveRedis(injectedRedis);

  if (redis && typeof redis.del === 'function') {
    try {
      await redis.del(key);
    } catch {
      // ignore
    }
  }

  memoryExpiredStore.delete(key);
};

// ── State Transitions ─────────────────────────────────────────────────────────

/**
 * Executes a validated state transition and persists the updated session context to Redis.
 */
const transition = async (
  phoneNumber,
  toState,
  contextUpdates = {},
  { redis, force = false } = {}
) => {
  const currentSession = await getSession(phoneNumber, { redis });
  const fromState = currentSession.state || STATES.IDLE;

  if (!force && !isValidTransition(fromState, toState)) {
    throw new Error(`Invalid FSM transition from ${fromState} to ${toState}`);
  }

  if (toState === STATES.IDLE) {
    await clearSession(phoneNumber, { redis });
    return {
      phoneNumber: canonicalizePhoneNumber(phoneNumber),
      state: STATES.IDLE,
      context: {},
      previousState: fromState,
    };
  }

  const mergedContext = {
    ...currentSession.context,
    ...contextUpdates,
  };

  const updatedSession = {
    state: toState,
    context: mergedContext,
    previousState: fromState,
  };

  return await saveSession(phoneNumber, updatedSession, { redis });
};

// ── Prompts & Inactivity Handling ─────────────────────────────────────────────

/**
 * Generates an informative prompt offering to resume an expired session.
 */
const getResumePrompt = (expiredSession, locale = 'en') => {
  const ctx = expiredSession?.context || {};
  const summary = expiredSession?.draftSummary || {};
  const recipient = ctx.recipient || ctx.alias || 'the recipient';
  const amountValue = summary.amount || ctx.amount;
  const amount = amountValue ? `${amountValue} ${summary.asset || ctx.asset || 'XLM'}` : 'your transaction';

  if (locale === 'fr') {
    return `Votre session précédente pour envoyer ${amount} à ${recipient} a expiré en raison d'inactivité. Répondez OUI pour reprendre où vous vous êtes arrêté, ou NON pour annuler.`;
  }
  if (locale === 'es') {
    return `Su sesión anterior para enviar ${amount} a ${recipient} expiró por inactividad. Responda SÍ para reanudar donde lo dejó, o NO para cancelar.`;
  }

  return `Your previous session to send ${amount} to ${recipient} timed out due to inactivity. Reply YES to resume where you left off, or CANCEL to start fresh.`;
};

/**
 * Resumes an expired session.
 * The abandoned draft is deliberately not restored: the session restarts at the
 * amount step with the recipient kept, so an expired quote or a stale confirmation
 * can never be replayed. Resets the inactivity TTL.
 */
const resumeSession = async (phoneNumber, { redis } = {}) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const expired = await getExpiredSession(canonicalPhone, { redis });
  if (!expired) return null;

  const context = clearDraftPayload(expired.context || {});
  const recipient = context.recipient || context.alias;
  const restoredState = recipient ? STATES.AWAITING_AMOUNT : STATES.IDLE;

  await clearExpiredArchive(canonicalPhone, { redis });

  if (restoredState === STATES.IDLE) return null;

  return await saveSession(
    canonicalPhone,
    {
      state: restoredState,
      context,
      previousState: STATES.IDLE,
    },
    { redis }
  );
};

// ── Conversational Flow Driver ────────────────────────────────────────────────

/**
 * Processes a message against the conversational FSM.
 * Handles:
 *   - Inactivity detection and resume prompt
 *   - Resume confirmation
 *   - Cancellation
 *   - Step-by-step state progression
 */
const handleFsmMessage = async (
  phoneNumber,
  text,
  {
    notify,
    redis,
    user,
    locale = 'en',
    onComplete,
    onCancel,
    onRequestQuote,
  } = {}
) => {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const session = await getSession(phoneNumber, { redis });

  // 1. Check for expired session needing a resume prompt
  if (session.expired && session.previousSession) {
    if (['yes', 'oui', 'si', 'resume', 'y'].includes(lower)) {
      const resumed = await resumeSession(phoneNumber, { redis });
      if (resumed) {
        const ctx = resumed.context || {};
        // The draft was cleared on timeout, so a resumed send always restarts at the
        // amount step instead of resurrecting an expired quote or confirmation.
        if (resumed.state === STATES.AWAITING_AMOUNT) {
          await notify(phoneNumber, `Resumed. How much would you like to send to ${ctx.recipient || ctx.alias || 'the recipient'}?`);
          return { handled: true, state: resumed.state, session: resumed };
        }
        await notify(phoneNumber, 'Resumed. What would you like to do?');
        return { handled: true, state: resumed.state, session: resumed };
      }
      await clearExpiredArchive(phoneNumber, { redis });
      await notify(phoneNumber, 'That session is no longer available. How can I help you today?');
      return { handled: true, state: STATES.IDLE, session: null };
    } else if (['no', 'non', 'cancel', 'menu', 'balance', 'help', 'annuler', 'n'].includes(lower)) {
      await clearExpiredArchive(phoneNumber, { redis });
      if (isEscapeCommand(lower)) {
        // Answer the command itself instead of swallowing it as a resume answer.
        return { handled: false, state: STATES.IDLE, escaped: true, keyword: lower, session: null };
      }
      await notify(phoneNumber, 'Cancelled. How can I help you today?');
      return { handled: true, state: STATES.IDLE, session: null };
    } else {
      // Informative resume prompt
      await notify(phoneNumber, getResumePrompt(session.previousSession, locale));
      return { handled: true, state: STATES.IDLE, promptType: 'resume_inquiry', session };
    }
  }

  // 2. Global escape commands and cancellation, accepted from every state (#1122)
  if (session.state !== STATES.IDLE) {
    if (isEscapeCommand(lower)) {
      // Clear the draft first so the command is answered from a clean slate and no
      // partial payload survives the escape.
      await clearSession(phoneNumber, { redis });
      await clearExpiredArchive(phoneNumber, { redis });
      return { handled: false, state: STATES.IDLE, escaped: true, keyword: lower, session: null };
    }

    if (isCancelKeyword(lower)) {
      await clearSession(phoneNumber, { redis });
      await clearExpiredArchive(phoneNumber, { redis });
      if (typeof onCancel === 'function') {
        await onCancel(session);
      }
      await notify(phoneNumber, 'Transaction cancelled. How else can I help you?');
      return { handled: true, state: STATES.IDLE, session: null };
    }
  }

  // 3. State-specific processing
  switch (session.state) {
    case STATES.AWAITING_AMOUNT: {
      const amountMatch = trimmed.match(/^([\d.]+)\s*([a-zA-Z]{2,5})?$/);
      if (!amountMatch) {
        await notify(phoneNumber, 'Please enter a valid amount (e.g., 50 or 50 XLM) or reply cancel.');
        return { handled: true, state: STATES.AWAITING_AMOUNT, session };
      }

      const amount = amountMatch[1];
      const asset = amountMatch[2] ? amountMatch[2].toUpperCase() : (session.context.asset || 'XLM');

      let quote = null;
      if (typeof onRequestQuote === 'function') {
        quote = await onRequestQuote({ amount, asset, context: session.context });
      }

      const nextSession = await transition(
        phoneNumber,
        STATES.AWAITING_CONFIRMATION,
        {
          amount,
          asset,
          quoteId: quote?.id,
          quoteFee: quote?.fee,
          quoteExpiresAt: quote?.expiresAt,
        },
        { redis }
      );

      const recipient = nextSession.context.recipient || nextSession.context.alias || 'recipient';
      const feeLine = quote?.fee ? `\nFee: ${quote.fee} ${asset}` : '';
      await notify(
        phoneNumber,
        `Please confirm: Send ${amount} ${asset} to ${recipient}.${feeLine}\nReply YES to confirm or NO to cancel.`
      );
      return { handled: true, state: STATES.AWAITING_CONFIRMATION, session: nextSession };
    }

    case STATES.AWAITING_CONFIRMATION: {
      if (['yes', 'oui', 'si', 'confirm', 'y'].includes(lower)) {
        const nextSession = await transition(
          phoneNumber,
          STATES.AWAITING_PIN,
          { confirmedAt: new Date().toISOString() },
          { redis }
        );
        await notify(phoneNumber, 'Please enter your 4-digit PIN to authorize this transfer:');
        return { handled: true, state: STATES.AWAITING_PIN, session: nextSession };
      }
      await notify(phoneNumber, 'Please reply YES to authorize the transfer or NO to cancel.');
      return { handled: true, state: STATES.AWAITING_CONFIRMATION, session };
    }

    case STATES.AWAITING_PIN: {
      if (/^\d{4,6}$/.test(trimmed)) {
        if (typeof onComplete === 'function') {
          const result = await onComplete({
            pin: trimmed,
            session,
            user,
          });
          if (result && result.error) {
            await notify(phoneNumber, result.error);
            return { handled: true, state: STATES.AWAITING_PIN, session, error: result.error };
          }
        }
        await clearSession(phoneNumber, { redis });
        return { handled: true, state: STATES.IDLE, session: null, completed: true };
      }
      await notify(phoneNumber, 'Please enter a valid PIN (4 to 6 digits) or reply cancel.');
      return { handled: true, state: STATES.AWAITING_PIN, session };
    }

    case STATES.IDLE:
    default:
      return { handled: false, state: STATES.IDLE, session };
  }
};

module.exports = {
  STATES,
  SESSION_TTL_SECONDS,
  FSM_INACTIVITY_TTL_MINUTES,
  ESCAPE_COMMANDS,
  CANCEL_KEYWORDS,
  isEscapeCommand,
  clearDraftPayload,
  saveSession,
  getSession,
  clearSession,
  transition,
  resumeSession,
  getResumePrompt,
  handleFsmMessage,
  _resetMemoryStores,
};
