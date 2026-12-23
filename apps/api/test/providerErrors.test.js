'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  KYC_PROVIDER_ERROR_CODES,
  PROVIDER_ERROR_CODES,
  ProviderError,
  ProviderSkippedError,
  REDACTED_ID,
  REDACTED_SECRET,
  normalizeProviderError,
  redactProviderErrorText,
} = require('../src/compliance/providerErrors');

describe('providerErrors', () => {
  it('instantiates ProviderSkippedError with default message and properties', () => {
    const err = new ProviderSkippedError();

    assert.ok(err instanceof Error);
    assert.ok(err instanceof ProviderSkippedError);
    assert.equal(err.name, 'ProviderSkippedError');
    assert.equal(err.message, 'provider data deletion not configured; skipped');
    assert.equal(err.skipped, true);
  });

  it('instantiates ProviderSkippedError with a custom message', () => {
    const customMsg = 'smile identity deletion skipped due to test environment';
    const err = new ProviderSkippedError(customMsg);

    assert.ok(err instanceof Error);
    assert.ok(err instanceof ProviderSkippedError);
    assert.equal(err.name, 'ProviderSkippedError');
    assert.equal(err.message, customMsg);
    assert.equal(err.skipped, true);
  });

  it('has stack trace and behaves as standard throwable error', () => {
    const error = new ProviderSkippedError('custom skip reason');
    assert.ok(error.stack);
    assert.equal(typeof error.stack, 'string');

    assert.throws(
      () => {
        throw error;
      },
      (err) => {
        return (
          err instanceof ProviderSkippedError &&
          err.name === 'ProviderSkippedError' &&
          err.skipped === true &&
          err.message === 'custom skip reason'
        );
      },
    );
  });

  it('can be distinguished from standard operational errors', () => {
    const skippedErr = new ProviderSkippedError();
    const genericErr = new Error('database down');

    assert.equal(Boolean(skippedErr.skipped), true);
    assert.equal(Boolean(genericErr.skipped), false);
  });
});

const providerCases = {
  dojah: {
    timeout: () => Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }),
    rateLimit: () => ({ response: { status: 429, data: { error: 'Too Many Requests' } } }),
    invalidId: () => ({ response: { status: 400, data: { error: 'Invalid BVN format' } } }),
    dobMismatch: () => ({ response: { status: 400, data: { error: 'Date of birth mismatch' } } }),
  },
  smileid: {
    timeout: () => Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ETIMEDOUT' }),
    rateLimit: () => ({ response: { status: 429, data: { success: false, error: 'Rate limit exceeded' } } }),
    invalidId: () => ({ response: { status: 200, data: { success: false, error: 'Invalid ID number format' } } }),
    dobMismatch: () => ({ response: { status: 200, data: { success: false, error: 'DOB_MISMATCH' } } }),
  },
  'ghana-kenya': {
    timeout: () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    rateLimit: () => ({ statusCode: 429, message: 'Too many requests' }),
    invalidId: () => Object.assign(
      new Error('Ghana Card must be in the format GHA-XXXXXXXXX-X.'),
      { statusCode: 400, code: 'KYC_INVALID_ID_NUMBER' },
    ),
    dobMismatch: () => Object.assign(
      new Error('Date of birth does not match registry record.'),
      { statusCode: 400, code: 'KYC_VALIDATION_FAILED' },
    ),
  },
};

describe('KYC provider error normalization', () => {
  it('exposes the exact normalized category names', () => {
    assert.equal(PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR, 'RETRYABLE_PROVIDER_ERROR');
    assert.equal(PROVIDER_ERROR_CODES.USER_INPUT_INVALID, 'USER_INPUT_INVALID');
    assert.equal(KYC_PROVIDER_ERROR_CODES, PROVIDER_ERROR_CODES);
  });

  for (const [provider, cases] of Object.entries(providerCases)) {
    it(`normalizes ${provider} timeouts and 429 rate limits to RETRYABLE_PROVIDER_ERROR`, () => {
      for (const build of [cases.timeout, cases.rateLimit]) {
        const result = normalizeProviderError(build(), { provider });
        assert.ok(result instanceof Error);
        assert.ok(result instanceof ProviderError);
        assert.equal(result.provider, provider);
        assert.equal(result.code, PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR);
        assert.equal(result.category, PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR);
        assert.equal(result.retryable, true);
        assert.equal(result.statusCode, 502);
      }
    });

    it(`normalizes ${provider} invalid ID format and mismatched DOB to USER_INPUT_INVALID`, () => {
      for (const build of [cases.invalidId, cases.dobMismatch]) {
        const result = normalizeProviderError(build(), { provider });
        assert.ok(result instanceof Error);
        assert.ok(result instanceof ProviderError);
        assert.equal(result.provider, provider);
        assert.equal(result.code, PROVIDER_ERROR_CODES.USER_INPUT_INVALID);
        assert.equal(result.category, PROVIDER_ERROR_CODES.USER_INPUT_INVALID);
        assert.equal(result.retryable, false);
        assert.equal(result.statusCode, 400);
      }
    });
  }

  it('normalizes local Ghana and Kenya validation errors to USER_INPUT_INVALID', () => {
    const validationErrors = [
      { statusCode: 400, code: 'KYC_INVALID_ID_NUMBER', message: 'Kenyan National ID must be 7 to 9 digits.' },
      { statusCode: 400, code: 'KYC_INVALID_ID_TYPE', message: 'Invalid idType for GH: must be GHANA_CARD.' },
      { statusCode: 400, code: 'KYC_INVALID_DOB', message: 'Date of birth must be a valid date (YYYY-MM-DD).' },
      { statusCode: 400, code: 'KYC_NAME_REQUIRED', message: 'First and last name are required.' },
    ];
    for (const error of validationErrors) {
      const result = normalizeProviderError(error, { provider: 'ghana-kenya' });
      assert.equal(result.code, PROVIDER_ERROR_CODES.USER_INPUT_INVALID);
      assert.equal(result.retryable, false);
      assert.equal(result.upstreamCode, error.code);
    }
  });

  it('recognizes provider-native error codes and identity-not-found errors', () => {
    const dobMismatch = normalizeProviderError({ code: 'DOB_MISMATCH' }, { provider: 'smileid' });
    assert.equal(dobMismatch.code, PROVIDER_ERROR_CODES.USER_INPUT_INVALID);

    const notFound = normalizeProviderError(
      Object.assign(new Error('Identity record not found'), { name: 'IdentityNotFoundError' }),
      { provider: 'dojah' },
    );
    assert.equal(notFound.code, PROVIDER_ERROR_CODES.USER_INPUT_INVALID);

    const unavailable = normalizeProviderError(
      { code: 'KYC_PROVIDER_UNAVAILABLE', statusCode: 502, message: 'Identity verification is temporarily unavailable.' },
      { provider: 'ghana-kenya' },
    );
    assert.equal(unavailable.code, PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR);
    assert.equal(unavailable.retryable, true);
  });

  it('treats unknown provider failures as retryable by default', () => {
    const result = normalizeProviderError(new Error('unexpected upstream condition'), { provider: 'smileid' });
    assert.equal(result.code, PROVIDER_ERROR_CODES.RETRYABLE_PROVIDER_ERROR);
    assert.equal(result.retryable, true);
  });

  it('redacts raw vendor API keys and national ID numbers from messages', () => {
    const error = {
      response: {
        status: 400,
        data: {
          error: 'Rejected ID GHA-123456789-1 and Kenyan ID 12345678 via Authorization: sk_live_dojah_secret_123 (api_key=smile-key-456; secretKey=super-secret-789)',
        },
      },
    };
    const result = normalizeProviderError(error, {
      provider: 'dojah',
      secrets: ['smile-key-456', 'super-secret-789'],
      idNumbers: ['12345678'],
    });
    const serialized = [
      result.name,
      result.message,
      result.stack,
      result.upstreamCode || '',
      JSON.stringify(Object.fromEntries(Object.entries(result))),
    ].join(' ');
    for (const raw of [
      'GHA-123456789-1',
      '12345678',
      'sk_live_dojah_secret_123',
      'smile-key-456',
      'super-secret-789',
    ]) {
      assert.equal(serialized.includes(raw), false, `raw value leaked: ${raw}`);
    }
    assert.match(result.message, /\[REDACTED_ID\]/);
    assert.match(result.message, /\[REDACTED_SECRET\]/);
    assert.equal(result.code, PROVIDER_ERROR_CODES.USER_INPUT_INVALID);
    assert.equal(result.cause, undefined);
    assert.equal(result.response, undefined);
  });

  it('redacts configured secrets, explicit API keys, and ID numbers through the text helper', () => {
    const raw = 'apiKey=literal-key-abc idNumber=abc12345 Authorization: Bearer token-value-999 GHA-123456789-1 12345678901';
    const redacted = redactProviderErrorText(raw, {
      secrets: ['literal-key-abc', 'token-value-999'],
      idNumbers: ['abc12345'],
    });
    for (const value of ['literal-key-abc', 'token-value-999', 'abc12345', 'GHA-123456789-1', '12345678901']) {
      assert.equal(redacted.includes(value), false);
    }
    assert.ok(redacted.includes(REDACTED_SECRET));
    assert.ok(redacted.includes(REDACTED_ID));
  });
});
