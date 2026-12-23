const { sendMetaMessage } = require('../services/whatsappMedia');
const config = require('../config/env');
const logger = require('../utils/logger');
const { t } = require('../i18n/messages');
const { rankContactCandidates } = require('../services/contactMatcher');
const { isCancelReply } = require('./replyWords');

const KNOWN_CURRENCIES = [
  'usd', 'dollar', 'dollars', 'bucks', 'buck',
  'ngn', 'naira', 'kobo',
  'ghs', 'cedi', 'cedis', 'pesewa', 'pesewas',
  'kes', 'shilling', 'shillings', 'shilingi', 'bob',
  'xlm', 'usdc',
  'eur', 'euro', 'euros',
  'gbp', 'pound', 'pounds', 'quid',
];

const DISAMBIGUATION_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Checks if input is an ambiguous payment intent lacking explicit currency.
 * e.g. "Send 50", "pay 50 to Kofi", "transfer 100 to Emeka"
 */
function detectAmbiguousIntent(text) {
  if (!text || typeof text !== 'string') return null;
  const normalized = text.trim();

  // Check if text starts with send/pay/transfer/dash
  const sendMatch = normalized.match(/^(?:send|pay|transfer|dash)\s+([\d.]+)(?:\s+(?:to\s+)?(.+))?$/i);
  if (!sendMatch) return null;

  const rawAmount = sendMatch[1];
  const rest = sendMatch[2] ? sendMatch[2].trim() : '';

  // Check if any word in rest is an explicit currency
  const words = rest.toLowerCase().split(/\s+/).filter(Boolean);
  const firstWord = words[0];

  if (firstWord && KNOWN_CURRENCIES.includes(firstWord)) {
    // Explicit currency is present, not ambiguous
    return null;
  }

  // Check if any other word in rest is an explicit currency
  const hasCurrency = words.some((w) => KNOWN_CURRENCIES.includes(w));
  if (hasCurrency) {
    return null;
  }

  const recipient = rest || null;

  return {
    isAmbiguous: true,
    amount: rawAmount,
    recipient,
  };
}

/**
 * Builds corridor disambiguation options for an ambiguous amount.
 * Example for 50: [50 USD ($)], [50,000 NGN (₦)], [50 GHS (₵)]
 */
function buildDisambiguationOptions(amount) {
  const num = parseFloat(amount) || 50;
  // Colloquial NGN representation: 50 -> 50,000 NGN (or 1k multiplier for USD equivalent parity)
  const ngnAmount = num < 500 ? num * 1000 : num;

  return [
    {
      index: 1,
      id: 'USD',
      currency: 'USD',
      amount: String(num),
      label: `${num} USD ($)`,
    },
    {
      index: 2,
      id: 'NGN',
      currency: 'NGN',
      amount: String(ngnAmount),
      label: `${ngnAmount.toLocaleString()} NGN (₦)`,
    },
    {
      index: 3,
      id: 'GHS',
      currency: 'GHS',
      amount: String(num),
      label: `${num} GHS (₵)`,
    },
  ];
}

/**
 * Formats user-facing text prompt for disambiguation.
 */
function formatDisambiguationPrompt(amount, options, locale = 'en') {
  const choices = options
    .map((opt) => `${opt.index}. [${opt.label}]`)
    .join('\n');

  return t('disambiguation_prompt', {
    question: t('disambiguation_question', { amount }, locale),
    choices,
  }, locale);
}

/**
 * Sends disambiguation clarification dialog to the user and sets state.
 */
async function sendDisambiguationPrompt({
  phoneNumber,
  user,
  ambiguousIntent,
  notify,
  db,
  isMetaNotifier,
}) {
  const locale = user.locale || 'en';
  const options = buildDisambiguationOptions(ambiguousIntent.amount);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + DISAMBIGUATION_TTL_MS);

  const pendingSend = {
    version: 1,
    step: 'AWAITING_DISAMBIGUATION',
    ambiguousAmount: String(ambiguousIntent.amount),
    recipient: ambiguousIntent.recipient,
    options,
    requestedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  await db.user.update({
    where: { id: user.id },
    data: { pendingSend },
  });

  const promptText = formatDisambiguationPrompt(ambiguousIntent.amount, options, locale);
  const interactive = {
    type: 'button',
    body: { text: t('disambiguation_question', { amount: ambiguousIntent.amount }, locale) },
    action: {
      buttons: options.map((opt) => ({
        type: 'reply',
        reply: {
          id: `disambiguate:${opt.id}`,
          title: opt.label.slice(0, 20),
        },
      })),
    },
  };

  // Try WhatsApp interactive quick buttons if Meta transport is active and using the Meta notifier
  const useMetaInteractive = isMetaNotifier === undefined
    ? config.messageTransport === 'meta'
    : Boolean(isMetaNotifier && config.messageTransport === 'meta');
  if (useMetaInteractive) {
    try {
      await sendMetaMessage(
        phoneNumber,
        'interactive',
        interactive,
        AbortSignal.timeout(3000)
      );
      return;
    } catch (_err) {
      logger.warn('whatsapp_interactive_disambiguation_failed');
      await notify(phoneNumber, promptText);
      return;
    }
  }

  // Fallback to text menu while exposing the structured interactive payload to non-Meta callers (e.g. sim)
  await notify(phoneNumber, promptText, { interactive });
}

/**
 * Handles user reply when state is AWAITING_DISAMBIGUATION.
 */
async function handleDisambiguationReply({
  phoneNumber,
  user,
  text,
  notify,
  db,
  requestConfirmation,
}) {
  const pending = user.pendingSend;
  if (!pending || pending.step !== 'AWAITING_DISAMBIGUATION') return false;

  const locale = user.locale || 'en';
  const lowered = String(text || '').trim().toLowerCase();

  if (isCancelReply(text)) {
    await db.user.update({
      where: { id: user.id },
      data: { pendingSend: null },
    });
    await notify(phoneNumber, t('payment_cancelled', {}, locale));
    return true;
  }

  const options = pending.options || buildDisambiguationOptions(pending.ambiguousAmount);

  let selected = null;

  // Check numeric index: "1", "2", "3"
  const idx = parseInt(lowered, 10);
  if (!isNaN(idx) && idx >= 1 && idx <= options.length) {
    selected = options[idx - 1];
  } else if (lowered.startsWith('disambiguate:')) {
    const cur = lowered.split(':')[1]?.toUpperCase();
    selected = options.find((o) => o.currency === cur);
  } else {
    // Check currency code in reply: "usd", "ngn", "ghs"
    selected = options.find(
      (o) => lowered.includes(o.currency.toLowerCase()) || lowered.includes(o.label.toLowerCase())
    );
  }

  if (!selected) {
    await notify(phoneNumber, t('disambiguation_invalid', {}, locale));
    return true;
  }

  // Resolved intent
  const resolvedIntent = {
    amount: selected.amount,
    asset: selected.currency,
    recipient: pending.recipient,
  };

  // Clear disambiguation state
  await db.user.update({
    where: { id: user.id },
    data: { pendingSend: null },
  });

  if (resolvedIntent.recipient) {
    // Proceed to create quote and confirmation with unambiguous currency
    await requestConfirmation({
      phoneNumber,
      user,
      intent: resolvedIntent,
      notify,
      db,
    });
  } else {
    // Recipient was not provided, ask for recipient
    await db.user.update({
      where: { id: user.id },
      data: {
        pendingSend: {
          version: 1,
          step: 'AWAITING_RECIPIENT',
          amount: resolvedIntent.amount,
          asset: resolvedIntent.asset,
          requestedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + DISAMBIGUATION_TTL_MS).toISOString(),
        },
      },
    });

    await notify(phoneNumber, t('disambiguation_recipient', { label: selected.label }, locale));
  }

  return true;
}

/**
 * Masks a phone number or target identifier for safe display in contact
 * disambiguation lists, showing only the last 4 digits (e.g. `***5678`).
 */
function maskPhoneNumber(value) {
  const raw = String(value || '').trim();
  if (!raw) return '***';

  // Stellar public key (56-char G...): show short prefix/suffix
  if (/^G[A-Z2-7]{55}$/.test(raw)) {
    return `${raw.slice(0, 4)}...${raw.slice(-4)}`;
  }

  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 4) {
    return `***${digits.slice(-4)}`;
  }
  return '***';
}

/**
 * Builds numbered, masked disambiguation options from ranked contact candidates.
 */
function buildContactDisambiguationOptions(candidates = []) {
  return candidates.map((candidate, idx) => {
    const maskedPhone = maskPhoneNumber(candidate.phone || candidate.phoneNumber || candidate.target);
    return {
      index: idx + 1,
      id: `contact:${idx + 1}`,
      label: candidate.label,
      maskedPhone,
      displayLabel: `${candidate.label} (${maskedPhone})`,
      target: candidate.target,
      transferCount: candidate.transferCount || 0,
      lastTransferAt: candidate.lastTransferAt || null,
      exactMatch: Boolean(candidate.exactMatch),
      score: candidate.score,
    };
  });
}

/**
 * Formats a user-facing contact disambiguation prompt with masked phone numbers.
 */
function formatContactDisambiguationPrompt(query, options = []) {
  const lines = [
    `Multiple contacts match "${query}". Reply with the number to select:`,
    ...options.map((opt) => `${opt.index}. ${opt.displayLabel}`),
    'Reply "cancel" to abort.',
  ];
  return lines.join('\n');
}

/**
 * Ranks fuzzy/nickname contact matches and decides whether to auto-select or
 * prompt the user. Never auto-selects when multiple contacts tie closely.
 *
 * @param {string} query - Recipient name or nickname entered by user
 * @param {Array<object>} contacts - Saved contacts with optional `nickname(s)`, `phone`, `transferCount`, `lastTransferAt`
 * @param {object} [options]
 * @param {number} [options.tieThreshold=0.05]
 * @param {number} [options.minScore=0.85]
 * @returns {{ status: 'no_match'|'selected'|'ambiguous', selected: object|null, candidates: Array<object>, options: Array<object>, prompt?: string }}
 */
function resolveContactDisambiguation(query, contacts = [], options = {}) {
  const tieThreshold = options.tieThreshold ?? 0.05;
  const candidates = rankContactCandidates(query, contacts, options);

  if (candidates.length === 0) {
    return { status: 'no_match', selected: null, candidates: [], options: [] };
  }

  const formattedOptions = buildContactDisambiguationOptions(candidates);

  if (candidates.length === 1) {
    return {
      status: 'selected',
      selected: candidates[0],
      candidates,
      options: formattedOptions,
    };
  }

  // Only auto-select when candidate[0] is a unique exact match AND clearly
  // beats candidate[1] beyond the close-tie threshold.
  const [first, second] = candidates;
  const clearlyUniqueExact = first.exactMatch
    && !second.exactMatch
    && (first.score - second.score) > tieThreshold;

  if (clearlyUniqueExact) {
    return {
      status: 'selected',
      selected: first,
      candidates,
      options: formattedOptions,
    };
  }

  return {
    status: 'ambiguous',
    selected: null,
    candidates,
    options: formattedOptions,
    prompt: formatContactDisambiguationPrompt(query, formattedOptions),
  };
}

module.exports = {
  detectAmbiguousIntent,
  buildDisambiguationOptions,
  formatDisambiguationPrompt,
  sendDisambiguationPrompt,
  handleDisambiguationReply,
  maskPhoneNumber,
  buildContactDisambiguationOptions,
  formatContactDisambiguationPrompt,
  resolveContactDisambiguation,
};
