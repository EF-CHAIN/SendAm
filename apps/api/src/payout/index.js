'use strict';

const envConfig = require('../config/env');
const { normalizeNetworkId } = require('../config/networkProfiles');
const { PAYOUT_STATUSES, REQUIRED_ADAPTER_METHODS, assertPayoutAdapter } = require('./payoutAdapter');
const {
  SANDBOX_MAGIC_ACCOUNTS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  buildSignedSandboxCallback,
  createSandboxPayoutAdapter,
  signSandboxConfirmation,
} = require('./sandboxPayoutAdapter');

const isPublicMainnetProduction = (options = {}) => {
  const nodeEnv = options.nodeEnv
    || options.config?.env
    || process.env.NODE_ENV
    || envConfig.env;
  const rawNetwork = options.stellarNetwork
    || options.config?.stellar?.network
    || process.env.STELLAR_NETWORK
    || envConfig.stellar?.network;
  const canonicalNetwork = normalizeNetworkId(rawNetwork) || String(rawNetwork || '').trim().toLowerCase();
  const isMainnet = Boolean(options.config?.stellar?.isMainnet) || canonicalNetwork === 'public';
  return nodeEnv === 'production' && isMainnet;
};

/**
 * Selects and validates the configured payout adapter (`PAYOUT_PROVIDER`).
 */
function createPayoutAdapter(options = {}) {
  const provider = String(
    options.provider
      || options.config?.payout?.provider
      || process.env.PAYOUT_PROVIDER
      || envConfig.payout?.provider
      || 'sandbox',
  ).trim().toLowerCase();

  if (provider !== 'sandbox') {
    throw new Error(`Unsupported PAYOUT_PROVIDER "${provider}". Only "sandbox" is supported.`);
  }

  if (isPublicMainnetProduction(options)) {
    throw new Error(
      'Refusing to load the simulated sandbox payout adapter when NODE_ENV=production and the Stellar network is public.',
    );
  }

  const secret = options.secret
    ?? options.config?.payout?.sandboxSecret
    ?? process.env.PAYOUT_SANDBOX_SECRET
    ?? envConfig.payout?.sandboxSecret;
  const toleranceSeconds = options.toleranceSeconds
    ?? options.config?.payout?.signatureToleranceSeconds
    ?? envConfig.payout?.signatureToleranceSeconds;

  return assertPayoutAdapter(createSandboxPayoutAdapter({
    ...options,
    secret,
    toleranceSeconds,
  }));
}

module.exports = {
  PAYOUT_STATUSES,
  REQUIRED_ADAPTER_METHODS,
  SANDBOX_MAGIC_ACCOUNTS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  assertPayoutAdapter,
  buildSignedSandboxCallback,
  createPayoutAdapter,
  createSandboxPayoutAdapter,
  signSandboxConfirmation,
};
