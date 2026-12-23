const config = require('../config/env');
const logger = require('../utils/logger');
const { t } = require('../i18n/messages');
const { formatAmountByLocale } = require('../i18n/formatters');
const { postMeta, sendMetaMessage } = require('../services/whatsappMedia');

const VOICES = {
  en: 'aura-2-thalia-en',
  fr: 'aura-2-agathe-fr',
  es: 'aura-2-celeste-es',
};
const AUDIO_TYPE = 'audio/ogg; codecs=opus';

// "voice receipts on", or the way someone would say it in a voice note:
// "Turn on voice receipts." Returns true, false, or null when it is neither.
const parseVoiceReceiptCommand = (text) => {
  const match = String(text || '').trim().match(
    /^(?:voice receipts?\s+(on|off)|(?:turn|switch)\s+(on|off)\s+voice receipts?)[.!]?$/i
  );
  if (!match) return null;
  return (match[1] || match[2]).toLowerCase() === 'on';
};

// This text leaves SendAm for the speech provider and may be played aloud, so
// it carries the amount and asset code only: no names, phone numbers,
// addresses, memos, or transaction ids.
const buildVoiceReceiptSummary = (transaction, locale = 'en') => {
  // An asset may be stored as CODE:ISSUER; the issuer is a public key.
  const asset = String(transaction.asset || '').split(':')[0];
  if (!/^[a-z0-9]{1,12}$/i.test(asset) || !(Number(transaction.amount) > 0)) {
    throw new Error('Transaction cannot be summarized for speech');
  }
  const amount = formatAmountByLocale(String(transaction.amount), asset, locale).replace(/\s/g, ' ');
  return t('voice_receipt_summary', { amount }, locale);
};

/**
 * Sends a spoken receipt to users who opted in. The text receipt is always sent
 * separately, so this never rejects: any failure leaves the user with text only.
 *
 * @returns {Promise<boolean>} whether a voice note was sent
 */
const sendVoiceReceipt = async ({ phoneNumber, transaction, voiceReceiptsEnabled, locale = 'en', ledgerConfirmed,
  fetchImpl = fetch, upload = postMeta, send = sendMetaMessage, signal = AbortSignal.timeout(4800) }) => {
  const apiKey = process.env.DEEPGRAM_TTS_API_KEY;
  if (voiceReceiptsEnabled !== true || !apiKey || config.messageTransport !== 'meta') return false;
  if (transaction.status !== 'success' && !(ledgerConfirmed && transaction.status === 'pending')) return false;

  try {
    const voice = VOICES[locale] || VOICES.en;
    const response = await fetchImpl(`https://api.deepgram.com/v1/speak?model=${voice}&encoding=opus&container=ogg`, {
      method: 'POST',
      headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: buildVoiceReceiptSummary(transaction, locale) }),
      signal,
    });
    if (!response.ok) throw new Error(`Receipt speech synthesis returned ${response.status}`);

    const media = new FormData();
    media.set('messaging_product', 'whatsapp');
    media.set('type', AUDIO_TYPE);
    media.set('file', new Blob([await response.arrayBuffer()], { type: AUDIO_TYPE }), 'receipt.ogg');
    const { id } = await upload('media', media, signal);
    if (!id) throw new Error('WhatsApp did not return a receipt media ID');
    await send(phoneNumber, 'audio', { id, voice: true }, signal);
    return true;
  } catch (error) {
    // Name only: fetch puts a malformed Authorization header in its message.
    logger.warn('whatsapp_voice_receipt_failed', { transactionId: transaction.id, error: error?.name });
    return false;
  }
};

module.exports = { buildVoiceReceiptSummary, parseVoiceReceiptCommand, sendVoiceReceipt };
