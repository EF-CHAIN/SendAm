const axios = require('axios');
const config = require('../config/env');
const { outboundHeaders } = require('../observability/context');
const logger = require('../utils/logger');

const DEFAULT_MIN_CONFIDENCE = 0.75;

let _whisperImpl = null;

function normalizeTranscriptResult(result) {
  if (typeof result === 'string') {
    return { transcript: result.trim(), confidence: null };
  }
  if (result && typeof result === 'object') {
    const rawText = result.transcript ?? result.text ?? '';
    const parsedConf = result.confidence !== undefined && result.confidence !== null
      ? Number(result.confidence)
      : null;
    return {
      transcript: String(rawText).trim(),
      confidence: Number.isFinite(parsedConf) ? parsedConf : null,
    };
  }
  return { transcript: '', confidence: null };
}

function setWhisperImpl(fn) {
  _whisperImpl = fn;
}

function isFallbackEligibleError(error) {
  if (!error) return false;
  // Missing API configuration is eligible for fallback
  if (error.message && error.message.includes('Deepgram is not configured')) {
    return true;
  }
  const status = error.response?.status || error.status;
  if (typeof status === 'number') {
    // 5xx server error or 429 rate limit
    if ((status >= 500 && status < 600) || status === 429) {
      return true;
    }
  }
  const code = error.code || '';
  if (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ERR_NETWORK'].includes(code)) {
    return true;
  }
  return false;
}

async function transcribeWithWhisper(audioBuffer, options = {}) {
  if (_whisperImpl) {
    return _whisperImpl(audioBuffer, options);
  }

  const voiceConfig = config.voice || {};
  const apiKey = options.apiKey || voiceConfig.whisperApiKey;
  const rawBaseUrl = options.baseUrl || voiceConfig.whisperBaseUrl || 'https://api.openai.com/v1';
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const model = options.model || voiceConfig.whisperModel || 'whisper-1';
  const timeoutMs = options.timeoutMs || voiceConfig.whisperTimeoutMs || 30000;
  const filename = options.filename || 'audio.ogg';
  const mimeType = options.mimeType || 'audio/ogg';

  // Construct standard FormData using built-in FormData and Blob
  const formData = new FormData();
  const audioBlob = new Blob([audioBuffer], { type: mimeType });
  formData.append('file', audioBlob, filename);
  formData.append('model', model);

  if (options.language) {
    formData.append('language', options.language);
  }
  if (options.prompt) {
    formData.append('prompt', options.prompt);
  }

  const headers = {
    ...outboundHeaders(),
    ...(options.headers || {}),
  };

  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const url = `${baseUrl}/audio/transcriptions`;

  const response = await axios.post(url, formData, {
    headers,
    timeout: timeoutMs,
  });

  const transcript = response.data?.text || response.data?.transcript || '';
  return transcript.trim();
}

async function transcribeVoiceWithFallback(audioBuffer, options = {}) {
  const {
    primaryTranscribe,
    fallbackTranscribe = transcribeWithWhisper,
    onFallback,
    minConfidence = config.voice?.minTranscriptConfidence ?? DEFAULT_MIN_CONFIDENCE,
  } = options;

  let primaryError = null;
  let primaryNormalized = null;

  try {
    if (primaryTranscribe) {
      const result = await primaryTranscribe(audioBuffer);
      primaryNormalized = normalizeTranscriptResult(result);
    } else {
      // Default primary: Deepgram transcription
      if (!config.voice?.deepgramApiKey) {
        throw new Error('Deepgram is not configured. Set DEEPGRAM_API_KEY.');
      }

      const response = await axios.post(
        'https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true',
        audioBuffer,
        {
          headers: {
            Authorization: `Token ${config.voice.deepgramApiKey}`,
            'Content-Type': options.contentType || 'audio/ogg',
            ...outboundHeaders(),
          },
          timeout: 60000,
        }
      );

      const alt = response.data?.results?.channels?.[0]?.alternatives?.[0];
      primaryNormalized = normalizeTranscriptResult({
        transcript: alt?.transcript || '',
        confidence: alt?.confidence ?? null,
      });
    }
  } catch (err) {
    primaryError = err;
  }

  // Primary succeeded: check whether confidence is below minimum threshold
  if (!primaryError && primaryNormalized) {
    const lowConfidence = primaryNormalized.confidence !== null && primaryNormalized.confidence < minConfidence;
    const emptyTranscript = !primaryNormalized.transcript;

    if (!lowConfidence && !emptyTranscript) {
      return {
        transcript: primaryNormalized.transcript,
        confidence: primaryNormalized.confidence,
        provider: 'deepgram',
        fallback: false,
        belowThreshold: false,
        minConfidence,
      };
    }

    // Automatically fall back to Whisper when primary confidence is low or empty
    logger.warn('deepgram_low_confidence_fallback_to_whisper', {
      confidence: primaryNormalized.confidence,
      minConfidence,
      emptyTranscript,
    });

    if (typeof onFallback === 'function') {
      try {
        onFallback({ reason: 'low_confidence', confidence: primaryNormalized.confidence, minConfidence });
      } catch (_) {
        // onFallback is a best-effort observer
      }
    }

    const fallbackRaw = await fallbackTranscribe(audioBuffer, options);
    const fallbackNormalized = normalizeTranscriptResult(fallbackRaw);

    const fallbackLow = fallbackNormalized.confidence !== null && fallbackNormalized.confidence < minConfidence;
    const fallbackEmpty = !fallbackNormalized.transcript;

    return {
      transcript: fallbackNormalized.transcript,
      confidence: fallbackNormalized.confidence,
      primaryConfidence: primaryNormalized.confidence,
      provider: 'whisper_fallback',
      fallback: true,
      fallbackReason: 'low_confidence',
      belowThreshold: fallbackLow || fallbackEmpty,
      minConfidence,
    };
  }

  if (primaryError) {
    if (isFallbackEligibleError(primaryError) || options.forceFallback) {
      logger.warn('deepgram_transcription_failed_fallback_to_whisper', {
        errorMessage: primaryError.message,
        statusCode: primaryError.response?.status,
        code: primaryError.code,
      });

      if (typeof onFallback === 'function') {
        try {
          onFallback(primaryError);
        } catch (_) {
          // onFallback is a best-effort observer; its failure must not block the fallback.
        }
      }

      const fallbackRaw = await fallbackTranscribe(audioBuffer, options);
      const fallbackNormalized = normalizeTranscriptResult(fallbackRaw);
      const fallbackLow = fallbackNormalized.confidence !== null && fallbackNormalized.confidence < minConfidence;

      return {
        transcript: fallbackNormalized.transcript,
        confidence: fallbackNormalized.confidence,
        provider: 'whisper_fallback',
        fallback: true,
        primaryError: primaryError.message,
        belowThreshold: fallbackLow || !fallbackNormalized.transcript,
        minConfidence,
      };
    }

    // If error is not fallback-eligible, rethrow original error
    throw primaryError;
  }
}

module.exports = {
  DEFAULT_MIN_CONFIDENCE,
  normalizeTranscriptResult,
  transcribeWithWhisper,
  transcribeVoiceWithFallback,
  isFallbackEligibleError,
  setWhisperImpl,
};
