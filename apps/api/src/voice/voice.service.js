const axios = require('axios');
const config = require('../config/env');
const { sendTextMessage } = require('../services/whatsapp.service');
const { processMessage } = require('../whatsapp/assistant.service');
const prisma = require('../common/prisma');
const { canonicalizePhoneNumber } = require('../utils/validators');
const { ProviderSkippedError } = require('../compliance/providerErrors');
const { outboundHeaders } = require('../observability/context');
const { t } = require('../i18n/messages');
const { looksLikePin } = require('../whatsapp/replyWords');
const { verifyVoiceCommand, enrollVoiceProfile } = require('./speakerVerification');
const {
  DEFAULT_MIN_CONFIDENCE,
  transcribeVoiceWithFallback,
  transcribeWithWhisper,
} = require('./whisperFallback.service');

const LOW_CONFIDENCE_RETRY_PROMPT = (
  "I couldn't clearly understand your voice note because of background noise or low audio clarity. "
  + 'Please record your message again in a quieter space or type it out so we do not misread the amount.'
);

/**
 * Extracts amount, optional currency/asset, and recipient from a voice payment
 * transcript for explicit confirmation readback before PIN entry.
 */
const extractPaymentSummary = (transcript) => {
  const cleaned = String(transcript || '').trim();
  if (!cleaned) return null;

  const match = cleaned.match(
    /^(?:please\s+)?(?:send|pay|transfer|dash)\s+([\d,]+(?:\.\d+)?)\s*(?:([a-zA-Z]{2,10})\s+)?(?:to\s+)?(.+?)[.!?]*$/i
  );
  if (!match) return null;

  const amount = match[1].replace(/,/g, '');
  const asset = match[2] ? match[2].toUpperCase() : null;
  const recipient = match[3] ? match[3].trim() : null;
  if (!amount || !recipient) return null;

  return { amount, asset, recipient };
};

/**
 * Formats an explicit confirmation readback echoing the heard transcript and
 * parsed amount + recipient so the user can verify before entering their PIN.
 */
const formatTranscriptReadback = (transcript, parsed = extractPaymentSummary(transcript)) => {
  const cleaned = String(transcript || '').trim();
  if (parsed) {
    const amountDisplay = parsed.asset ? `${parsed.amount} ${parsed.asset}` : parsed.amount;
    return (
      `I heard: "${cleaned}"\n`
      + `Amount: ${amountDisplay}\n`
      + `Recipient: ${parsed.recipient}\n`
      + 'Please confirm these details with your PIN before sending, or reply "cancel" to abort.'
    );
  }
  return `I heard: "${cleaned}". Please confirm before proceeding, or reply "cancel" to abort.`;
};

/**
 * Guards voice transcription results against low-confidence / empty output.
 * Returns a polite retry prompt when confidence falls below `minConfidence`,
 * or an explicit confirmation readback when accepted.
 */
const evaluateTranscriptGuard = (
  { transcript = '', confidence = null, belowThreshold = false } = {},
  { minConfidence = config.voice?.minTranscriptConfidence ?? DEFAULT_MIN_CONFIDENCE } = {}
) => {
  const cleaned = String(transcript || '').trim();
  const numericConf = confidence !== null && confidence !== undefined ? Number(confidence) : null;
  const failsConfidence = belowThreshold
    || !cleaned
    || (numericConf !== null && Number.isFinite(numericConf) && numericConf < minConfidence);

  if (failsConfidence) {
    return {
      accepted: false,
      reason: !cleaned ? 'empty_transcript' : 'low_confidence',
      confidence: numericConf,
      minConfidence,
      retryPrompt: LOW_CONFIDENCE_RETRY_PROMPT,
    };
  }

  const parsed = extractPaymentSummary(cleaned);
  return {
    accepted: true,
    transcript: cleaned,
    confidence: numericConf,
    minConfidence,
    parsed,
    readback: formatTranscriptReadback(cleaned, parsed),
  };
};

const transcribeWithDeepgram = async (audioBuffer) => {
  if (!config.voice.deepgramApiKey) {
    throw new Error('Deepgram is not configured. Set DEEPGRAM_API_KEY.');
  }

  const response = await axios.post(
    'https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true',
    audioBuffer,
    {
      headers: {
        Authorization: `Token ${config.voice.deepgramApiKey}`,
        'Content-Type': 'audio/ogg',
        ...outboundHeaders(),
      },
      timeout: 60000,
    }
  );

  const alt = response.data?.results?.channels?.[0]?.alternatives?.[0];
  return {
    transcript: alt?.transcript || '',
    confidence: alt?.confidence ?? null,
  };
};

const downloadWhatsAppMedia = async (mediaId) => {
  if (!config.whatsapp.token) {
    throw new Error('WhatsApp token is not configured.');
  }

  const metadata = await axios.get(`https://graph.facebook.com/v20.0/${mediaId}`, {
    headers: { Authorization: `Bearer ${config.whatsapp.token}`, ...outboundHeaders() },
    timeout: 30000,
  });

  const media = await axios.get(metadata.data.url, {
    headers: { Authorization: `Bearer ${config.whatsapp.token}`, ...outboundHeaders() },
    responseType: 'arraybuffer',
    timeout: 60000,
  });

  return Buffer.from(media.data);
};

// speakerVerification failure reasons; anything else gets voice_failed_other.
const VERIFICATION_FAILURE_KEYS = {
  anti_spoofing_failed: 'voice_failed_spoofing',
  below_threshold: 'voice_failed_mismatch',
  embedding_mismatch: 'voice_failed_profile',
};

const REDACTED_PIN_TRANSCRIPT = '[redacted: PIN-like]';
/**
 * Everything that happens to a voice note once it has a transcript: the
 * confidence guard, the VoiceCommand update, the readback and the hand-off to
 * the assistant pipeline. Shared by the WhatsApp path (after download, speaker
 * verification and transcription) and the chat simulator (#1281), which
 * supplies the transcript directly.
 *
 * `transcription` is `{ transcript, confidence, belowThreshold }` as returned
 * by `transcribeVoiceWithFallback`; a bare `transcript` string is accepted too.
 * `notify(phoneNumber, text)` sends a reply. `pipelineOptions` is passed to
 * `processMessage` as its options argument when given (the simulator passes
 * its own `notify` so replies come back inline).
 *
 * Returns `{ status, transcript, reason }` where status is `transcribed` or
 * `low_confidence`.
 */
const processVoiceTranscript = async ({
  phoneNumber,
  whatsappName,
  transcript,
  transcription,
  voiceCommandId,
  notify,
  pipelineOptions,
  minConfidence = config.voice?.minTranscriptConfidence ?? DEFAULT_MIN_CONFIDENCE,
  deps = {},
}) => {
  const db = deps.prisma || prisma;
  const pipeline = deps.processMessage || processMessage;
  const heard = transcription || { transcript };

  const guard = evaluateTranscriptGuard(heard, { minConfidence });
  if (!guard.accepted) {
    await db.voiceCommand.update({
      where: { id: voiceCommandId },
      data: {
        transcript: heard.transcript || null,
        status: 'low_confidence',
        error: `Transcription rejected (${guard.reason}; confidence=${guard.confidence ?? 'unknown'}, min=${minConfidence})`,
      },
    });
    await notify(phoneNumber, guard.retryPrompt);
    return { status: 'low_confidence', transcript: heard.transcript || '', reason: guard.reason };
  }

  await db.voiceCommand.update({
    where: { id: voiceCommandId },
    data: { transcript: guard.transcript, status: 'transcribed' },
  });

  // Always echo exact heard amount + recipient for explicit PIN confirmation
  await notify(phoneNumber, guard.readback);

  if (pipelineOptions) {
    await pipeline(phoneNumber, whatsappName, guard.transcript, pipelineOptions);
  } else {
    await pipeline(phoneNumber, whatsappName, guard.transcript);
  }
  return { status: 'transcribed', transcript: guard.transcript, reason: null };
};

// Steps the simulator skips: it has no audio to download or verify.
const SIM_SKIPPED_STEPS = Object.freeze(['media_download', 'speaker_verification']);

/**
 * Chat-simulator entry point (#1281): records a VoiceCommand with
 * `metadata.source = 'sim'`, skips media download and speaker verification,
 * then runs the transcript through `processVoiceTranscript`.
 */
const processSimVoiceNote = async ({ phoneNumber, whatsappName, transcript, notify, pipelineOptions, deps = {} }) => {
  const db = deps.prisma || prisma;
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  let user = await db.user.findUnique({ where: { phoneNumber: canonicalPhone } });
  if (!user) user = await db.user.create({ data: { phoneNumber: canonicalPhone, whatsappName } });
  const locale = user.locale || 'en';

  const record = await db.voiceCommand.create({
    data: {
      userId: user.id,
      phoneNumber: canonicalPhone,
      status: 'queued',
      metadata: { source: 'sim', skipped: [...SIM_SKIPPED_STEPS] },
    },
  });

  await notify(canonicalPhone, t('voice_received', {}, locale));
  try {
    const result = await processVoiceTranscript({
      phoneNumber: canonicalPhone,
      whatsappName,
      transcript,
      voiceCommandId: record.id,
      notify,
      pipelineOptions,
      deps,
    });
    return { voiceCommandId: record.id, source: 'sim', skipped: [...SIM_SKIPPED_STEPS], ...result };
  } catch (error) {
    await db.voiceCommand.update({
      where: { id: record.id },
      data: { status: 'failed', error: error.message },
    });
    throw error;
  }
};

const processVoiceMessage = async ({ phoneNumber, whatsappName, mediaId, whatsappMessageId }) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  let user = await prisma.user.findUnique({ where: { phoneNumber: canonicalPhone } });
  if (!user) user = await prisma.user.create({ data: { phoneNumber: canonicalPhone, whatsappName } });
  const locale = user.locale || 'en';

  const record = await prisma.voiceCommand.create({
    data: {
      userId: user.id,
      phoneNumber: canonicalPhone,
      whatsappMessageId,
      status: 'queued',
    },
  });

  const notificationMeta = {
    userId: user.id,
    type: 'voice_reply',
    referenceType: 'voiceCommand',
    referenceId: record.id,
  };

  try {
    await sendTextMessage(canonicalPhone, t('voice_received', {}, locale), {
      notification: notificationMeta,
    });
    const audio = await downloadWhatsAppMedia(mediaId);

    const profile = await prisma.voiceProfile.findUnique({ where: { userId: user.id } });
    if (!profile) {
      await enrollVoiceProfile(user.id, audio);
      await sendTextMessage(canonicalPhone, t('voice_enrolled', {}, locale), {
        notification: notificationMeta,
      });
      await prisma.voiceCommand.update({
        where: { id: record.id },
        data: { status: 'enrolled', error: 'First enrollment completed; awaiting verification sample' },
      });
      return;
    }

    const verification = await verifyVoiceCommand(user.id, audio);
    if (!verification.verified) {
      const failureKey = VERIFICATION_FAILURE_KEYS[verification.reason] || 'voice_failed_other';
      await sendTextMessage(canonicalPhone, t(failureKey, {}, locale), { notification: notificationMeta });
      await prisma.voiceCommand.update({
        where: { id: record.id },
        data: { status: 'verification_failed', error: `Speaker verification failed: ${verification.reason}` },
      });
      return;
    }

    await sendTextMessage(canonicalPhone, t('voice_verified', {}, locale), { notification: notificationMeta });

    const minConfidence = config.voice?.minTranscriptConfidence ?? DEFAULT_MIN_CONFIDENCE;
    const transcription = await transcribeVoiceWithFallback(audio, {
      primaryTranscribe: transcribeWithDeepgram,
      fallbackTranscribe: transcribeWithWhisper,
      minConfidence,
    });

    const guard = evaluateTranscriptGuard(transcription, { minConfidence });
    if (!guard.accepted) {
      await prisma.voiceCommand.update({
        where: { id: record.id },
        data: {
          transcript: transcription.transcript || null,
          status: 'low_confidence',
          error: `Transcription rejected (${guard.reason}; confidence=${guard.confidence ?? 'unknown'}, min=${minConfidence})`,
        },
      });
      await sendTextMessage(canonicalPhone, guard.retryPrompt, {
        notification: notificationMeta,
      });
      return;
    }

    // A transcript that looks like a PIN is never stored or echoed back (#1268).
    const pinLike = looksLikePin(guard.transcript);
    await prisma.voiceCommand.update({
      where: { id: record.id },
      data: { transcript: pinLike ? REDACTED_PIN_TRANSCRIPT : guard.transcript, status: 'transcribed' },
    });

    // Always echo exact heard amount + recipient for explicit PIN confirmation
    if (!pinLike) {
      await sendTextMessage(canonicalPhone, guard.readback, {
        notification: notificationMeta,
      });
    }

    // source: 'voice' tells the PIN step not to verify a spoken PIN.
    await processMessage(canonicalPhone, whatsappName, guard.transcript, { source: 'voice' });
    await processVoiceTranscript({
      phoneNumber: canonicalPhone,
      whatsappName,
      transcription,
      voiceCommandId: record.id,
      minConfidence,
      notify: (to, text) => sendTextMessage(to, text, { notification: notificationMeta }),
    });
  } catch (error) {
    await prisma.voiceCommand.update({
      where: { id: record.id },
      data: { status: 'failed', error: error.message },
    });
    await sendTextMessage(canonicalPhone, t('voice_unreadable', {}, locale), {
      notification: notificationMeta,
    });
  }
};

// Best-effort deletion of voice/media data for a customer. We do not persist
// media blobs (transcripts are stored in VoiceCommand), so this mainly signals
// deletion to the transcription provider when configured; otherwise it skips.
const deleteUserData = async (userId) => {
  const url = config.voice.dataDeletionUrl || process.env.DEEPGRAM_DATA_DELETION_URL;
  if (!url) throw new ProviderSkippedError('Voice/media data deletion not configured');
  await axios.post(url, { user_id: userId }, { timeout: 30000, headers: { 'content-type': 'application/json', ...outboundHeaders() } });
  return { status: 'success' };
};

module.exports = {
  DEFAULT_MIN_CONFIDENCE,
  REDACTED_PIN_TRANSCRIPT,
  LOW_CONFIDENCE_RETRY_PROMPT,
  extractPaymentSummary,
  formatTranscriptReadback,
  evaluateTranscriptGuard,
  processVoiceMessage,
  processVoiceTranscript,
  processSimVoiceNote,
  SIM_SKIPPED_STEPS,
  deleteUserData,
  transcribeWithDeepgram,
  transcribeVoiceWithFallback,
};
