const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const crypto = require('crypto');

const injectMock = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

const axiosPost = mock.fn(async () => ({ data: { success: true } }));
injectMock('config/env', {
  compliance: {
    smileId: {
      partnerId: '023',
      apiKey: 'test-secret',
      callbackUrl: 'https://example.test/callback',
      baseUrl: 'https://testapi.smileidentity.com/v2/verify_async',
      timeoutMs: 1000,
      callbackToleranceMs: 300000,
    },
  },
});
require.cache[require.resolve('axios')] = {
  id: require.resolve('axios'),
  filename: require.resolve('axios'),
  loaded: true,
  exports: { post: axiosPost },
};

const provider = require('../src/compliance/smileId.provider');

test('submits an asynchronous Smile ID Basic KYC job with a stable job id', async () => {
  await provider.submitVerification({
    jobId: 'sendam-profile_1',
    userId: 'user_1',
    phoneNumber: '+2348000000000',
    applicant: {
      country: 'NG', idType: 'NIN', idNumber: '123', firstName: 'Ada', lastName: 'Okafor',
    },
  });
  assert.equal(axiosPost.mock.callCount(), 1);
  const [url, body] = axiosPost.mock.calls[0].arguments;
  assert.equal(url, 'https://testapi.smileidentity.com/v2/verify_async');
  assert.equal(body.partner_params.job_id, 'sendam-profile_1');
  assert.equal(body.callback_url, 'https://example.test/callback');
  assert.ok(body.signature);
});

test('accepts a fresh authentic callback signature', () => {
  const timestamp = new Date().toISOString();
  assert.equal(provider.verifyCallback({ signature: provider.signatureFor(timestamp), timestamp }), true);
});

test('rejects tampered and expired callback signatures', () => {
  const timestamp = new Date().toISOString();
  assert.equal(provider.verifyCallback({ signature: crypto.randomBytes(32).toString('base64'), timestamp }), false);
  const expired = new Date(Date.now() - 301000).toISOString();
  assert.equal(provider.verifyCallback({ signature: provider.signatureFor(expired), timestamp: expired }), false);
});

const ENV_PATH = require.resolve('../src/config/env');
const PROVIDER_PATH = require.resolve('../src/compliance/smileId.provider');
const DOTENV_PATH = require.resolve('dotenv');

// Load a fresh config + provider from real environment variables, bypassing
// the mocked modules above and any developer apps/api/.env file.
const loadProviderWithEnv = (envVars, run) => {
  const keys = ['SMILE_ID_PARTNER_ID', 'SMILE_ID_PARTLNER_ID', 'SMILE_ID_API_KEY', 'SMILE_ID_CALLBACK_URL'];
  const savedEnv = {};
  for (const key of keys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(envVars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const savedEnvModule = require.cache[ENV_PATH];
  const savedProviderModule = require.cache[PROVIDER_PATH];
  const savedDotenvModule = require.cache[DOTENV_PATH];
  require.cache[DOTENV_PATH] = {
    id: DOTENV_PATH,
    filename: DOTENV_PATH,
    loaded: true,
    exports: { config: () => ({}) },
  };
  delete require.cache[ENV_PATH];
  delete require.cache[PROVIDER_PATH];

  try {
    const config = require(ENV_PATH);
    const freshProvider = require(PROVIDER_PATH);
    return run({ config, provider: freshProvider });
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedEnvModule) require.cache[ENV_PATH] = savedEnvModule;
    else delete require.cache[ENV_PATH];
    if (savedProviderModule) require.cache[PROVIDER_PATH] = savedProviderModule;
    else delete require.cache[PROVIDER_PATH];
    if (savedDotenvModule) require.cache[DOTENV_PATH] = savedDotenvModule;
    else delete require.cache[DOTENV_PATH];
  }
};

const captureConsoleWarn = (run) => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const result = run();
    return { result, warnings };
  } finally {
    console.warn = originalWarn;
  }
};

const signatureForEnv = (apiKey, partnerId, timestamp) => crypto
  .createHmac('sha256', apiKey)
  .update(timestamp, 'utf8')
  .update(partnerId, 'utf8')
  .update('sid_request', 'utf8')
  .digest('base64');

test('reads compliance.smileId.partnerId from SMILE_ID_PARTNER_ID without a warning', () => {
  const { result: partnerId, warnings } = captureConsoleWarn(() => loadProviderWithEnv(
    { SMILE_ID_PARTNER_ID: 'partner-from-correct-name' },
    ({ config }) => config.compliance.smileId.partnerId,
  ));
  assert.equal(partnerId, 'partner-from-correct-name');
  assert.equal(warnings.filter((line) => line.includes('SMILE_ID_PARTLNER_ID')).length, 0);
});

test('verifyCallback accepts a correctly signed callback when only SMILE_ID_PARTNER_ID is set', () => {
  const { result, warnings } = captureConsoleWarn(() => loadProviderWithEnv({
    SMILE_ID_PARTNER_ID: 'partner-from-env',
    SMILE_ID_API_KEY: 'env-api-key',
    SMILE_ID_CALLBACK_URL: 'https://example.test/callback',
  }, ({ config, provider: freshProvider }) => {
    const timestamp = new Date().toISOString();
    const signature = signatureForEnv('env-api-key', 'partner-from-env', timestamp);
    return {
      partnerId: config.compliance.smileId.partnerId,
      accepted: freshProvider.verifyCallback({ signature, timestamp }),
      providerSignature: freshProvider.signatureFor(timestamp),
      expectedSignature: signature,
    };
  }));

  assert.equal(result.partnerId, 'partner-from-env');
  assert.equal(result.providerSignature, result.expectedSignature);
  assert.equal(result.accepted, true);
  assert.equal(warnings.filter((line) => line.includes('SMILE_ID_PARTLNER_ID')).length, 0);
});

test('only SMILE_ID_PARTLNER_ID still works and logs one deprecation warning at config load', () => {
  const { result, warnings } = captureConsoleWarn(() => loadProviderWithEnv({
    SMILE_ID_PARTLNER_ID: 'partner-from-typo',
    SMILE_ID_API_KEY: 'legacy-api-key',
    SMILE_ID_CALLBACK_URL: 'https://example.test/callback',
  }, ({ config, provider: freshProvider }) => {
    const timestamp = new Date().toISOString();
    const signature = signatureForEnv('legacy-api-key', 'partner-from-typo', timestamp);
    // Provider calls reuse the loaded config and must not log again.
    const accepted = freshProvider.verifyCallback({ signature, timestamp });
    freshProvider.signatureFor(timestamp);
    return { partnerId: config.compliance.smileId.partnerId, accepted };
  }));

  assert.equal(result.partnerId, 'partner-from-typo');
  assert.equal(result.accepted, true);
  const deprecationWarnings = warnings.filter((line) => line.includes('SMILE_ID_PARTLNER_ID'));
  assert.equal(deprecationWarnings.length, 1, 'expected exactly one deprecation warning at config load');
  assert.match(deprecationWarnings[0], /deprecat/i);
  assert.match(deprecationWarnings[0], /SMILE_ID_PARTNER_ID/);
});

test('prefers SMILE_ID_PARTNER_ID when both names are set', () => {
  const partnerId = loadProviderWithEnv({
    SMILE_ID_PARTNER_ID: 'partner-from-correct-name',
    SMILE_ID_PARTLNER_ID: 'partner-from-typo',
  }, ({ config }) => config.compliance.smileId.partnerId);
  assert.equal(partnerId, 'partner-from-correct-name');
});

test('leaves partnerId undefined and logs nothing when neither name is set', () => {
  const { result: partnerId, warnings } = captureConsoleWarn(
    () => loadProviderWithEnv({}, ({ config }) => config.compliance.smileId.partnerId),
  );
  assert.equal(partnerId, undefined);
  assert.equal(warnings.length, 0);
});
