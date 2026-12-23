const axios = require('axios');
const config = require('../../config/env');
const logger = require('../../utils/logger');
const { ProviderSkippedError } = require('../providerErrors');

// Best-effort deletion of a customer's data from the monitoring/observability
// provider. Gated behind an operator-configured deletion URL; when unconfigured
// it throws ProviderSkippedError so the privacy workflow records a visible
// "skipped" task rather than a failure.
const deleteUserData = async (user) => {
  const url = (config.monitoring && config.monitoring.deletionUrl) || process.env.MONITORING_DATA_DELETION_URL;
  if (!url) throw new ProviderSkippedError('Monitoring data deletion not configured');
  await axios.post(url, { userId: user.id, phoneNumber: user.phoneNumber }, {
    timeout: 30000,
    headers: { 'content-type': 'application/json' },
  });
  return { status: 'success' };
};

const SUPPORTED_KYC_PROVIDERS = Object.freeze(['smileid', 'dojah']);
const CIRCUIT_STATES = Object.freeze({
  CLOSED: 'closed',
  OPEN: 'open',
  HALF_OPEN: 'half_open',
});

const DEFAULT_CIRCUIT_OPTIONS = Object.freeze({
  windowMs: 5 * 60 * 1000,
  minSamples: 3,
  errorRateThreshold: 0.5,
  cooldownMs: 60 * 1000,
});

const normalizeProvider = (name) => {
  const lowered = String(name || 'smileid').trim().toLowerCase();
  return SUPPORTED_KYC_PROVIDERS.includes(lowered) ? lowered : 'smileid';
};

const secondaryProviderFor = (primary) => (normalizeProvider(primary) === 'dojah' ? 'smileid' : 'dojah');

/**
 * Multi-provider KYC Failover Router (SmileID <-> Dojah) with rolling error-rate
 * circuit breaker (#1150).
 */
class KycFailoverRouter {
  constructor(options = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_CIRCUIT_OPTIONS.windowMs;
    this.minSamples = options.minSamples ?? DEFAULT_CIRCUIT_OPTIONS.minSamples;
    this.errorRateThreshold = options.errorRateThreshold ?? DEFAULT_CIRCUIT_OPTIONS.errorRateThreshold;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_CIRCUIT_OPTIONS.cooldownMs;
    this.clock = options.clock ?? (() => Date.now());
    this.providers = new Map();
    for (const name of SUPPORTED_KYC_PROVIDERS) {
      this.providers.set(name, {
        state: CIRCUIT_STATES.CLOSED,
        openedAtMs: null,
        samples: [],
      });
    }
  }

  _prune(entry, nowMs) {
    const cutoff = nowMs - this.windowMs;
    entry.samples = entry.samples.filter((s) => s.atMs >= cutoff);
  }

  _stateFor(providerName, nowMs = this.clock()) {
    const key = normalizeProvider(providerName);
    const entry = this.providers.get(key);
    this._prune(entry, nowMs);
    if (entry.state === CIRCUIT_STATES.OPEN && entry.openedAtMs !== null) {
      if (nowMs - entry.openedAtMs >= this.cooldownMs) {
        entry.state = CIRCUIT_STATES.HALF_OPEN;
      }
    }
    return entry;
  }

  getHealth(providerName) {
    const nowMs = this.clock();
    const key = normalizeProvider(providerName);
    const entry = this._stateFor(key, nowMs);
    const total = entry.samples.length;
    const failures = entry.samples.filter((s) => !s.ok).length;
    return {
      provider: key,
      state: entry.state,
      totalSamples: total,
      failures,
      errorRate: total > 0 ? failures / total : 0,
      openedAtMs: entry.openedAtMs,
    };
  }

  recordSuccess(providerName) {
    const nowMs = this.clock();
    const key = normalizeProvider(providerName);
    const entry = this._stateFor(key, nowMs);
    entry.samples.push({ ok: true, atMs: nowMs });
    if (entry.state === CIRCUIT_STATES.HALF_OPEN || entry.state === CIRCUIT_STATES.OPEN) {
      entry.state = CIRCUIT_STATES.CLOSED;
      entry.openedAtMs = null;
      entry.samples = [{ ok: true, atMs: nowMs }];
      logger.info?.('kyc_provider_circuit_recovered', { provider: key });
    }
  }

  recordFailure(providerName) {
    const nowMs = this.clock();
    const key = normalizeProvider(providerName);
    const entry = this._stateFor(key, nowMs);
    entry.samples.push({ ok: false, atMs: nowMs });

    if (entry.state === CIRCUIT_STATES.HALF_OPEN) {
      entry.state = CIRCUIT_STATES.OPEN;
      entry.openedAtMs = nowMs;
      logger.warn?.('kyc_provider_circuit_reopened', { provider: key });
      return;
    }

    const total = entry.samples.length;
    const failures = entry.samples.filter((s) => !s.ok).length;
    if (total >= this.minSamples && (failures / total) >= this.errorRateThreshold) {
      entry.state = CIRCUIT_STATES.OPEN;
      entry.openedAtMs = nowMs;
      logger.warn?.('kyc_provider_circuit_opened', {
        provider: key,
        failures,
        total,
        errorRate: failures / total,
      });
    }
  }

  selectProviderOrder(primaryProvider) {
    const primary = normalizeProvider(primaryProvider);
    const secondary = secondaryProviderFor(primary);
    const primaryHealth = this.getHealth(primary);
    const secondaryHealth = this.getHealth(secondary);

    if (primaryHealth.state === CIRCUIT_STATES.OPEN && secondaryHealth.state !== CIRCUIT_STATES.OPEN) {
      return [secondary, primary];
    }
    return [primary, secondary];
  }

  async executeWithFailover({
    primaryProvider = 'smileid',
    idempotencyKey = null,
    handlers,
    isFailoverEligible = () => true,
  }) {
    const primary = normalizeProvider(primaryProvider);
    const order = this.selectProviderOrder(primary);
    let lastError = null;

    for (let idx = 0; idx < order.length; idx += 1) {
      const provider = order[idx];
      const handler = handlers?.[provider];
      if (typeof handler !== 'function') continue;

      const healthBefore = this.getHealth(provider);
      // Skip an open provider when another provider is still left to try
      if (healthBefore.state === CIRCUIT_STATES.OPEN && idx < order.length - 1) {
        continue;
      }

      try {
        const result = await handler({
          provider,
          idempotencyKey,
          usedFallback: provider !== primary,
        });
        this.recordSuccess(provider);
        return {
          provider,
          primaryProvider: primary,
          usedFallback: provider !== primary,
          idempotencyKey,
          result,
          health: {
            smileid: this.getHealth('smileid'),
            dojah: this.getHealth('dojah'),
          },
        };
      } catch (error) {
        if (!isFailoverEligible(error)) {
          throw error;
        }
        this.recordFailure(provider);
        lastError = error;
        logger.warn?.('kyc_provider_attempt_failed', {
          provider,
          primaryProvider: primary,
          idempotencyKey,
          message: error?.message || String(error),
        });
      }
    }

    throw lastError || new Error('All configured KYC providers are unavailable');
  }

  reset() {
    for (const entry of this.providers.values()) {
      entry.state = CIRCUIT_STATES.CLOSED;
      entry.openedAtMs = null;
      entry.samples = [];
    }
  }
}

const createKycFailoverRouter = (options) => new KycFailoverRouter(options);
const defaultKycFailoverRouter = new KycFailoverRouter();

module.exports = {
  deleteUserData,
  SUPPORTED_KYC_PROVIDERS,
  CIRCUIT_STATES,
  DEFAULT_CIRCUIT_OPTIONS,
  secondaryProviderFor,
  KycFailoverRouter,
  createKycFailoverRouter,
  defaultKycFailoverRouter,
};
