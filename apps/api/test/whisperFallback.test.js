process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_MIN_CONFIDENCE,
  isFallbackEligibleError,
  transcribeWithWhisper,
  transcribeVoiceWithFallback,
  setWhisperImpl,
} = require('../src/voice/whisperFallback.service');
const {
  extractPaymentSummary,
  formatTranscriptReadback,
  evaluateTranscriptGuard,
} = require('../src/voice/voice.service');

describe('Whisper Fallback Service (#972)', () => {
  const dummyAudio = Buffer.from('RIFF....WAVEfmt');

  afterEach(() => {
    setWhisperImpl(null);
  });

  test('isFallbackEligibleError detects 5xx server errors and 429 rate limits', () => {
    assert.equal(isFallbackEligibleError({ response: { status: 500 } }), true);
    assert.equal(isFallbackEligibleError({ response: { status: 502 } }), true);
    assert.equal(isFallbackEligibleError({ response: { status: 503 } }), true);
    assert.equal(isFallbackEligibleError({ response: { status: 504 } }), true);
    assert.equal(isFallbackEligibleError({ response: { status: 429 } }), true);
    assert.equal(isFallbackEligibleError({ code: 'ECONNABORTED' }), true);
    assert.equal(isFallbackEligibleError({ code: 'ETIMEDOUT' }), true);
    assert.equal(isFallbackEligibleError({ code: 'ECONNREFUSED' }), true);
    assert.equal(isFallbackEligibleError({ message: 'Deepgram is not configured' }), true);

    // 400 Bad Request or 401 Unauthorized should not trigger generic network fallback
    assert.equal(isFallbackEligibleError({ response: { status: 400 } }), false);
    assert.equal(isFallbackEligibleError({ response: { status: 404 } }), false);
    assert.equal(isFallbackEligibleError(null), false);
  });

  test('transcribeWithWhisper uses mock implementation when provided', async () => {
    setWhisperImpl(async (audio, _options) => {
      assert.equal(audio, dummyAudio);
      return 'Send 50 XLM to Chidi';
    });

    const transcript = await transcribeWithWhisper(dummyAudio);
    assert.equal(transcript, 'Send 50 XLM to Chidi');
  });

  test('transcribeVoiceWithFallback uses primary transcription when successful', async () => {
    const primaryMock = async () => 'Primary Deepgram transcript';
    const fallbackMock = async () => 'Whisper transcript';

    const result = await transcribeVoiceWithFallback(dummyAudio, {
      primaryTranscribe: primaryMock,
      fallbackTranscribe: fallbackMock,
    });

    assert.equal(result.transcript, 'Primary Deepgram transcript');
    assert.equal(result.provider, 'deepgram');
    assert.equal(result.fallback, false);
  });

  test('transcribeVoiceWithFallback automatically falls back to Whisper on Deepgram 500/503 outage', async () => {
    let fallbackCalled = false;
    let onFallbackCalled = false;

    const primaryOutage = async () => {
      const err = new Error('Internal Server Error at Deepgram');
      err.response = { status: 503, data: 'Service Unavailable' };
      throw err;
    };

    const fallbackMock = async (_audio) => {
      fallbackCalled = true;
      return 'Send 100 USDC to Amina';
    };

    const result = await transcribeVoiceWithFallback(dummyAudio, {
      primaryTranscribe: primaryOutage,
      fallbackTranscribe: fallbackMock,
      onFallback: (err) => {
        onFallbackCalled = true;
        assert.equal(err.response.status, 503);
      },
    });

    assert.equal(fallbackCalled, true);
    assert.equal(onFallbackCalled, true);
    assert.equal(result.transcript, 'Send 100 USDC to Amina');
    assert.equal(result.provider, 'whisper_fallback');
    assert.equal(result.fallback, true);
  });

  test('transcribeVoiceWithFallback automatically falls back to Whisper on Deepgram 429 rate limit', async () => {
    const primaryRateLimit = async () => {
      const err = new Error('Too Many Requests');
      err.response = { status: 429, data: 'Rate limit exceeded' };
      throw err;
    };

    const fallbackMock = async () => 'Send 2000 NGN to Tunde';

    const result = await transcribeVoiceWithFallback(dummyAudio, {
      primaryTranscribe: primaryRateLimit,
      fallbackTranscribe: fallbackMock,
    });

    assert.equal(result.transcript, 'Send 2000 NGN to Tunde');
    assert.equal(result.provider, 'whisper_fallback');
    assert.equal(result.fallback, true);
  });

  test('transcribeVoiceWithFallback automatically falls back to Whisper on network connection timeout', async () => {
    const primaryTimeout = async () => {
      const err = new Error('Connection timed out');
      err.code = 'ETIMEDOUT';
      throw err;
    };

    const fallbackMock = async () => 'Tuma elfu mbili kwa Juma';

    const result = await transcribeVoiceWithFallback(dummyAudio, {
      primaryTranscribe: primaryTimeout,
      fallbackTranscribe: fallbackMock,
    });

    assert.equal(result.transcript, 'Tuma elfu mbili kwa Juma');
    assert.equal(result.provider, 'whisper_fallback');
    assert.equal(result.fallback, true);
  });

  test('transcribeVoiceWithFallback does not fall back on 400 client error', async () => {
    const primaryClientError = async () => {
      const err = new Error('Invalid audio payload format');
      err.response = { status: 400 };
      throw err;
    };

    const fallbackMock = async () => 'Should not be called';

    await assert.rejects(
      async () => {
        await transcribeVoiceWithFallback(dummyAudio, {
          primaryTranscribe: primaryClientError,
          fallbackTranscribe: fallbackMock,
        });
      },
      (err) => {
        assert.equal(err.response.status, 400);
        return true;
      }
    );
  });

  test('automatically falls back to Whisper when primary Deepgram confidence is below threshold', async () => {
    let fallbackReasons = [];
    const primaryLowConf = async () => ({
      transcript: 'Send 50 USDC to Emeka',
      confidence: 0.42,
    });
    const fallbackClean = async () => ({
      transcript: 'Send 15 USDC to Emeka',
      confidence: 0.94,
    });

    const result = await transcribeVoiceWithFallback(dummyAudio, {
      primaryTranscribe: primaryLowConf,
      fallbackTranscribe: fallbackClean,
      minConfidence: DEFAULT_MIN_CONFIDENCE,
      onFallback: (info) => fallbackReasons.push(info),
    });

    assert.equal(result.provider, 'whisper_fallback');
    assert.equal(result.fallback, true);
    assert.equal(result.fallbackReason, 'low_confidence');
    assert.equal(result.primaryConfidence, 0.42);
    assert.equal(result.confidence, 0.94);
    assert.equal(result.transcript, 'Send 15 USDC to Emeka');
    assert.equal(result.belowThreshold, false);
    assert.equal(fallbackReasons.length, 1);
    assert.equal(fallbackReasons[0].reason, 'low_confidence');
  });

  test('rejects transcripts remaining below minimum confidence with a polite retry prompt', async () => {
    const primaryLow = async () => ({ transcript: 'Send 50 to Emeka', confidence: 0.35 });
    const fallbackStillLow = async () => ({ transcript: 'Send 15 to Emeka', confidence: 0.51 });

    const transcription = await transcribeVoiceWithFallback(dummyAudio, {
      primaryTranscribe: primaryLow,
      fallbackTranscribe: fallbackStillLow,
      minConfidence: 0.75,
    });

    assert.equal(transcription.belowThreshold, true);
    const guard = evaluateTranscriptGuard(transcription, { minConfidence: 0.75 });
    assert.equal(guard.accepted, false);
    assert.equal(guard.reason, 'low_confidence');
    assert.match(guard.retryPrompt, /record your message again|quieter/i);
  });

  test('echoes exact parsed amount and recipient in confirmation readback for PIN confirmation', () => {
    const parsed = extractPaymentSummary('Send 15 USDC to Emeka');
    assert.deepEqual(parsed, { amount: '15', asset: 'USDC', recipient: 'Emeka' });

    const guard = evaluateTranscriptGuard(
      { transcript: 'Send 15 USDC to Emeka', confidence: 0.96 },
      { minConfidence: 0.75 }
    );
    assert.equal(guard.accepted, true);
    assert.ok(guard.readback.includes('Send 15 USDC to Emeka'));
    assert.ok(guard.readback.includes('Amount: 15 USDC'));
    assert.ok(guard.readback.includes('Recipient: Emeka'));
    assert.match(guard.readback, /PIN/);

    const fallbackReadback = formatTranscriptReadback('Check my balance');
    assert.ok(fallbackReadback.includes('Check my balance'));
  });
});
