// Shared reply words for the WhatsApp payment steps (#1268), so the PIN step,
// the high-risk confirmation, disambiguation and the FSM accept the same words
// in every supported language. Matching ignores case, surrounding spaces and
// accents, so "Sí", "SI" and "si" are the same reply.

const CANCEL_WORDS = Object.freeze(['no', 'non', 'annuler', 'cancelar', 'cancel', 'cancel_payment']);
const CONFIRM_WORDS = Object.freeze(['yes', 'oui', 'si', 'sí', 'confirm_payment']);

const normalizeReply = (text) => String(text ?? '')
  .trim()
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '');

const CANCEL_SET = new Set(CANCEL_WORDS.map(normalizeReply));
const CONFIRM_SET = new Set(CONFIRM_WORDS.map(normalizeReply));

const matches = (set, text, extra) => {
  const reply = normalizeReply(text);
  return set.has(reply) || extra.some((word) => normalizeReply(word) === reply);
};

/** True for a localized cancel word; `extra` adds step-specific words (e.g. 'stop'). */
const isCancelReply = (text, extra = []) => matches(CANCEL_SET, text, extra);

/** True for a localized confirm word; `extra` adds step-specific words (e.g. 'confirm'). */
const isConfirmReply = (text, extra = []) => matches(CONFIRM_SET, text, extra);

/** A PIN reply is 4-6 digits once trimmed; anything else must never count as an attempt. */
const looksLikePin = (text) => /^\d{4,6}$/.test(String(text ?? '').trim());

module.exports = {
  CANCEL_WORDS,
  CONFIRM_WORDS,
  normalizeReply,
  isCancelReply,
  isConfirmReply,
  looksLikePin,
};
