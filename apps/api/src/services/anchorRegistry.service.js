const crypto = require('crypto');
const axios = require('axios');
const logger = require('../utils/logger');
const { createStellarTomlPinMonitor } = require('./stellarToml.service');

const ANCHOR_STATUS = Object.freeze({
  ACTIVE: 'active',
  DEGRADED: 'degraded',
  INACTIVE: 'inactive',
  SUSPENDED: 'suspended',
});

const DEFAULT_HEALTH_TIMEOUT_MS = 5000;
const DEFAULT_HEALTH_INTERVAL_MS = 60000;
const DEFAULT_FAILURE_THRESHOLD = 1;
const DEFAULT_TELEMETRY_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_TELEMETRY_SAMPLES = 200;
const DEFAULT_TARGET_P95_LATENCY_MS = 2000;
const DEFAULT_MAX_P95_LATENCY_MS = 30000;
const DEFAULT_TOML_FRESHNESS_TTL_MS = 30 * 60 * 1000;
const DEFAULT_DEGRADED_SCORE_THRESHOLD = 60;

const normalizeCorridor = (corridor) => String(corridor || '').trim().toUpperCase();
const normalizeStatus = (status) => String(status || '').trim().toLowerCase();
const normalizeSha256Hex = (hash) => {
  if (hash == null) return null;
  const cleaned = String(hash).trim().toLowerCase().replace(/^sha256:/, '');
  return cleaned || null;
};

const timingSafeHashEqual = (a, b) => {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Computes the nearest-rank percentile (e.g. p95) over numeric latency samples.
 *
 * @param {number[]} values
 * @param {number} [percentile=0.95]
 * @returns {number|null}
 */
const computePercentile = (values, percentile = 0.95) => {
  const valid = values
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const rank = Math.ceil(percentile * valid.length);
  const index = Math.min(valid.length - 1, Math.max(0, rank - 1));
  return valid[index];
};

/**
 * Deterministically computes a 0–100 health score and routing eligibility for
 * a registered anchor from its rolling telemetry window, p95 settlement
 * latency, and TOML probe freshness/hash verification state (#1383).
 *
 * Weighting (max 100):
 *  - Success rate: 0–55 pts
 *  - p95 settlement latency: 0–30 pts
 *  - TOML probe freshness: 0–15 pts
 *
 * Hard-zero / non-routable gates:
 *  - Anchor status or operator override is `suspended` or `inactive`
 *  - TOML hash verification failed (`tomlHashValid === false`) or an expected
 *    TOML hash is configured without a verified probe.
 *
 * @param {object} record
 * @param {object} [options]
 * @returns {object}
 */
const computeAnchorHealthScore = (record, options = {}) => {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const telemetryWindowMs = Number(options.telemetryWindowMs ?? DEFAULT_TELEMETRY_WINDOW_MS);
  const targetP95LatencyMs = Number(options.targetP95LatencyMs ?? DEFAULT_TARGET_P95_LATENCY_MS);
  const maxP95LatencyMs = Math.max(
    targetP95LatencyMs + 1,
    Number(options.maxP95LatencyMs ?? DEFAULT_MAX_P95_LATENCY_MS),
  );
  const tomlFreshnessTtlMs = Math.max(1, Number(options.tomlFreshnessTtlMs ?? DEFAULT_TOML_FRESHNESS_TTL_MS));
  const degradedScoreThreshold = Number(options.degradedScoreThreshold ?? DEFAULT_DEGRADED_SCORE_THRESHOLD);

  const effectiveStatus = normalizeStatus(record?.operatorOverride?.status || record?.status || ANCHOR_STATUS.ACTIVE);
  const rawSamples = Array.isArray(record?.telemetrySamples) ? record.telemetrySamples : [];
  const cutoff = nowMs - telemetryWindowMs;
  const windowSamples = rawSamples.filter((s) => Number(s?.timestamp) >= cutoff);

  const sampleCount = windowSamples.length;
  const successCount = windowSamples.filter((s) => Boolean(s.success)).length;
  const failureCount = sampleCount - successCount;
  const successRate = sampleCount > 0 ? successCount / sampleCount : null;
  const latencyValues = windowSamples
    .map((s) => s.latencyMs)
    .filter((v) => v != null && Number.isFinite(Number(v)) && Number(v) >= 0);
  const p95LatencyMs = computePercentile(latencyValues, 0.95);

  const tomlLastProbedMs = record?.tomlLastProbedAt != null
    ? (typeof record.tomlLastProbedAt === 'number'
      ? record.tomlLastProbedAt
      : Date.parse(String(record.tomlLastProbedAt)))
    : null;
  const tomlFreshnessMs = Number.isFinite(tomlLastProbedMs)
    ? Math.max(0, nowMs - tomlLastProbedMs)
    : null;

  const hasExpectedHash = Boolean(record?.expectedTomlHash);
  const tomlFailed = record?.tomlHashValid === false || (hasExpectedHash && record?.tomlHashValid !== true);

  let eligibleForRouting = true;
  let eligibilityReason = null;

  if (effectiveStatus === ANCHOR_STATUS.SUSPENDED) {
    eligibleForRouting = false;
    eligibilityReason = 'anchor_suspended';
  } else if (effectiveStatus === ANCHOR_STATUS.INACTIVE) {
    eligibleForRouting = false;
    eligibilityReason = 'anchor_inactive';
  } else if (tomlFailed) {
    eligibleForRouting = false;
    eligibilityReason = 'toml_hash_verification_failed';
  }

  if (!eligibleForRouting) {
    return {
      score: 0,
      degraded: true,
      eligibleForRouting: false,
      eligibilityReason,
      sampleCount,
      successCount,
      failureCount,
      successRate,
      p95LatencyMs,
      tomlFreshnessMs,
      tomlHashValid: record?.tomlHashValid ?? null,
    };
  }

  // 1. Success rate component (0–55 pts)
  const successScore = successRate == null ? 55 : (55 * successRate);

  // 2. p95 latency component (0–30 pts)
  let latencyScore = 30;
  if (p95LatencyMs != null) {
    if (p95LatencyMs <= targetP95LatencyMs) {
      latencyScore = 30;
    } else if (p95LatencyMs >= maxP95LatencyMs) {
      latencyScore = 0;
    } else {
      const ratio = (p95LatencyMs - targetP95LatencyMs) / (maxP95LatencyMs - targetP95LatencyMs);
      latencyScore = 30 * (1 - ratio);
    }
  }

  // 3. TOML probe freshness component (0–15 pts)
  let tomlScore = 15;
  if (tomlFreshnessMs != null) {
    if (tomlFreshnessMs <= tomlFreshnessTtlMs) {
      tomlScore = 15;
    } else if (tomlFreshnessMs >= tomlFreshnessTtlMs * 3) {
      tomlScore = 0;
    } else {
      const staleRatio = (tomlFreshnessMs - tomlFreshnessTtlMs) / (2 * tomlFreshnessTtlMs);
      tomlScore = 15 * (1 - staleRatio);
    }
  }

  const score = Math.max(0, Math.min(100, Math.round(successScore + latencyScore + tomlScore)));
  const degraded = effectiveStatus === ANCHOR_STATUS.DEGRADED || score < degradedScoreThreshold;

  return {
    score,
    degraded,
    eligibleForRouting: true,
    eligibilityReason: degraded ? 'health_score_degraded' : null,
    sampleCount,
    successCount,
    failureCount,
    successRate,
    p95LatencyMs,
    tomlFreshnessMs,
    tomlHashValid: record?.tomlHashValid ?? null,
  };
};

/**
 * Registry of approved Stellar anchors with periodic GET /info health checks,
 * rolling telemetry health scoring, TOML hash verification, operator overrides,
 * and corridor-aware failover routing.
 */
class AnchorRegistry {
  /**
   * @param {object} [options]
   * @param {object} [options.httpClient] - HTTP client with `.get(url, config)`
   * @param {number} [options.healthCheckTimeoutMs]
   * @param {number} [options.failureThreshold] - Consecutive failures before marking inactive
   * @param {number} [options.telemetryWindowMs]
   * @param {number} [options.maxTelemetrySamples]
   * @param {number} [options.targetP95LatencyMs]
   * @param {number} [options.maxP95LatencyMs]
   * @param {number} [options.tomlFreshnessTtlMs]
   * @param {number} [options.degradedScoreThreshold]
   * @param {Function} [options.now] - Injectable clock returning epoch ms
   */
  constructor({
    httpClient = axios,
    healthCheckTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    failureThreshold = DEFAULT_FAILURE_THRESHOLD,
    telemetryWindowMs = DEFAULT_TELEMETRY_WINDOW_MS,
    maxTelemetrySamples = DEFAULT_MAX_TELEMETRY_SAMPLES,
    targetP95LatencyMs = DEFAULT_TARGET_P95_LATENCY_MS,
    maxP95LatencyMs = DEFAULT_MAX_P95_LATENCY_MS,
    tomlFreshnessTtlMs = DEFAULT_TOML_FRESHNESS_TTL_MS,
    degradedScoreThreshold = DEFAULT_DEGRADED_SCORE_THRESHOLD,
    now = () => Date.now(),
  } = {}) {
    this.httpClient = httpClient;
    this.healthCheckTimeoutMs = healthCheckTimeoutMs;
    this.failureThreshold = Math.max(1, Number(failureThreshold) || 1);
    this.telemetryWindowMs = Math.max(1000, Number(telemetryWindowMs) || DEFAULT_TELEMETRY_WINDOW_MS);
    this.maxTelemetrySamples = Math.max(1, Number(maxTelemetrySamples) || DEFAULT_MAX_TELEMETRY_SAMPLES);
    this.targetP95LatencyMs = Math.max(1, Number(targetP95LatencyMs) || DEFAULT_TARGET_P95_LATENCY_MS);
    this.maxP95LatencyMs = Math.max(
      this.targetP95LatencyMs + 1,
      Number(maxP95LatencyMs) || DEFAULT_MAX_P95_LATENCY_MS,
    );
    this.tomlFreshnessTtlMs = Math.max(1000, Number(tomlFreshnessTtlMs) || DEFAULT_TOML_FRESHNESS_TTL_MS);
    this.degradedScoreThreshold = Number.isFinite(Number(degradedScoreThreshold))
      ? Number(degradedScoreThreshold)
      : DEFAULT_DEGRADED_SCORE_THRESHOLD;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.anchors = new Map();
    // Reports a stellar.toml that is not the pinned one, or whose SIGNING_KEY
    // changed since the last probe (#1103). It only reports: routing is still
    // decided by `tomlHashValid` below.
    this.tomlPins = createStellarTomlPinMonitor({ now: this.now });
    this._timer = null;
  }

  _scoringOptions(nowMs = this.now()) {
    return {
      nowMs,
      telemetryWindowMs: this.telemetryWindowMs,
      targetP95LatencyMs: this.targetP95LatencyMs,
      maxP95LatencyMs: this.maxP95LatencyMs,
      tomlFreshnessTtlMs: this.tomlFreshnessTtlMs,
      degradedScoreThreshold: this.degradedScoreThreshold,
    };
  }

  _serializeAnchor(record, nowMs = this.now()) {
    const health = computeAnchorHealthScore(record, this._scoringOptions(nowMs));
    return {
      id: record.id,
      name: record.name,
      baseUrl: record.baseUrl,
      infoPath: record.infoPath,
      tomlUrl: record.tomlUrl,
      corridors: [...record.corridors],
      priority: record.priority,
      rail: record.rail,
      capabilities: { ...record.capabilities },
      status: record.operatorOverride?.status || record.status,
      rawStatus: record.status,
      consecutiveFailures: record.consecutiveFailures,
      lastCheckedAt: record.lastCheckedAt,
      lastError: record.lastError,
      latencyMs: record.latencyMs,
      info: record.info,
      healthScore: health.score,
      degraded: health.degraded,
      eligibleForRouting: health.eligibleForRouting,
      eligibilityReason: health.eligibilityReason,
      telemetry: {
        sampleCount: health.sampleCount,
        successCount: health.successCount,
        failureCount: health.failureCount,
        successRate: health.successRate,
        p95LatencyMs: health.p95LatencyMs,
      },
      toml: {
        expectedHash: record.expectedTomlHash,
        observedHash: record.tomlObservedHash,
        hashValid: record.tomlHashValid,
        signingKey: record.tomlSigningKey ?? null,
        signingKeyDrift: record.tomlSigningKeyDrift ? { ...record.tomlSigningKeyDrift } : null,
        lastProbedAt: record.tomlLastProbedAt ? new Date(record.tomlLastProbedAt).toISOString() : null,
        freshnessMs: health.tomlFreshnessMs,
      },
      operatorOverride: record.operatorOverride ? { ...record.operatorOverride } : null,
    };
  }

  /**
   * Registers an approved anchor in the directory.
   *
   * @param {object} anchor
   * @param {string} anchor.id
   * @param {string} anchor.baseUrl
   * @param {string} [anchor.name]
   * @param {string} [anchor.infoPath='/info']
   * @param {string} [anchor.tomlUrl]
   * @param {string} [anchor.expectedTomlHash]
   * @param {string[]} [anchor.corridors=[]]
   * @param {number} [anchor.priority=100]
   * @param {string} [anchor.rail='sep24']
   * @param {object} [anchor.capabilities={}]
   * @returns {object} Registered anchor record
   */
  registerAnchor(anchor) {
    if (!anchor || typeof anchor.id !== 'string' || !anchor.id.trim()) {
      throw new Error('Anchor registration requires a non-empty string id.');
    }
    if (typeof anchor.baseUrl !== 'string' || !anchor.baseUrl.trim()) {
      throw new Error(`Anchor "${anchor.id}" requires a non-empty baseUrl.`);
    }

    const id = anchor.id.trim();
    const baseUrl = anchor.baseUrl.trim().replace(/\/+$/, '');
    const record = {
      id,
      name: anchor.name || id,
      baseUrl,
      infoPath: anchor.infoPath ? `/${String(anchor.infoPath).replace(/^\/+/, '')}` : '/info',
      tomlUrl: anchor.tomlUrl ? String(anchor.tomlUrl).trim() : `${baseUrl}/.well-known/stellar.toml`,
      corridors: Array.isArray(anchor.corridors)
        ? [...new Set(anchor.corridors.map(normalizeCorridor).filter(Boolean))]
        : [],
      priority: Number.isFinite(Number(anchor.priority)) ? Number(anchor.priority) : 100,
      rail: anchor.rail || 'sep24',
      capabilities: { ...(anchor.capabilities || {}) },
      status: normalizeStatus(anchor.status) || ANCHOR_STATUS.ACTIVE,
      consecutiveFailures: 0,
      lastCheckedAt: null,
      lastError: null,
      latencyMs: null,
      info: null,
      telemetrySamples: [],
      expectedTomlHash: normalizeSha256Hex(anchor.expectedTomlHash),
      tomlObservedHash: null,
      tomlHashValid: anchor.tomlHashValid !== undefined ? Boolean(anchor.tomlHashValid) : null,
      tomlLastProbedAt: null,
      operatorOverride: null,
    };

    this.anchors.set(id, record);
    return this._serializeAnchor(record);
  }

  unregisterAnchor(id) {
    this.tomlPins.forget(id);
    return this.anchors.delete(id);
  }

  getAnchor(id) {
    const record = this.anchors.get(id);
    return record ? this._serializeAnchor(record) : null;
  }

  /**
   * Records a settlement / SEP-31 / SEP-24 outcome into the anchor's rolling
   * telemetry window and updates its deterministic health score.
   *
   * @param {string} id
   * @param {object} sample
   * @param {boolean} sample.success
   * @param {number} [sample.latencyMs]
   * @param {string|null} [sample.errorCode]
   * @param {number} [sample.timestamp]
   * @returns {object} Updated anchor snapshot
   */
  recordSettlementOutcome(id, { success, latencyMs = null, errorCode = null, timestamp = this.now() } = {}) {
    const record = this.anchors.get(id);
    if (!record) {
      throw new Error(`Unknown anchor: ${id}`);
    }

    const ts = Number.isFinite(Number(timestamp)) ? Number(timestamp) : this.now();
    const numericLatency = latencyMs != null && Number.isFinite(Number(latencyMs)) && Number(latencyMs) >= 0
      ? Number(latencyMs)
      : null;

    record.telemetrySamples.push({
      success: Boolean(success),
      latencyMs: numericLatency,
      errorCode: errorCode || null,
      timestamp: ts,
    });

    const cutoff = ts - this.telemetryWindowMs;
    record.telemetrySamples = record.telemetrySamples
      .filter((s) => s.timestamp >= cutoff)
      .slice(-this.maxTelemetrySamples);

    return this._serializeAnchor(record, ts);
  }

  /**
   * Records a TOML probe observation and verifies its SHA-256 hash against
   * `expectedHash` (when configured).
   *
   * @param {string} id
   * @param {object} probe
   * @param {string|Buffer|null} [probe.rawToml]
   * @param {string|null} [probe.observedHash]
   * @param {string|null} [probe.expectedHash]
   * @param {boolean} [probe.verified]
   * @param {number} [probe.timestamp]
   * @returns {object} Updated anchor snapshot
   */
  recordTomlProbe(id, {
    rawToml = null,
    observedHash = null,
    expectedHash = undefined,
    verified = undefined,
    timestamp = this.now(),
  } = {}) {
    const record = this.anchors.get(id);
    if (!record) {
      throw new Error(`Unknown anchor: ${id}`);
    }

    if (expectedHash !== undefined) {
      record.expectedTomlHash = normalizeSha256Hex(expectedHash);
    }

    const computedHash = rawToml != null
      ? crypto.createHash('sha256').update(Buffer.isBuffer(rawToml) ? rawToml : String(rawToml)).digest('hex')
      : normalizeSha256Hex(observedHash);

    record.tomlObservedHash = computedHash;
    if (rawToml != null) {
      try {
        const observation = this.tomlPins.observe(record.id, rawToml, { expectedHash: record.expectedTomlHash });
        record.tomlSigningKey = observation.signingKey;
        if (observation.signingKeyDrift) {
          record.tomlSigningKeyDrift = { ...observation.signingKeyDrift, detectedAt: new Date(observation.observedAt).toISOString() };
        }
      } catch (err) {
        // A malformed pin. The hash comparison below fails closed on it; say why.
        logger.error('stellar_toml_pin_invalid', { anchorId: record.id, error: err.message });
      }
    }
    record.tomlLastProbedAt = Number.isFinite(Number(timestamp)) ? Number(timestamp) : this.now();

    if (verified === false) {
      record.tomlHashValid = false;
    } else if (record.expectedTomlHash) {
      record.tomlHashValid = Boolean(computedHash && timingSafeHashEqual(computedHash, record.expectedTomlHash));
    } else if (verified !== undefined) {
      record.tomlHashValid = Boolean(verified);
    } else {
      record.tomlHashValid = Boolean(computedHash);
    }

    return this._serializeAnchor(record, record.tomlLastProbedAt);
  }

  /**
   * Probes an anchor's `/.well-known/stellar.toml`, hashes the payload with
   * SHA-256, and verifies it against the expected pinned hash (if configured).
   *
   * @param {string} id
   * @param {object} [options]
   * @param {string} [options.expectedHash]
   * @returns {Promise<object>} Updated anchor snapshot
   */
  async verifyAnchorToml(id, { expectedHash = undefined } = {}) {
    const record = this.anchors.get(id);
    if (!record) {
      throw new Error(`Unknown anchor: ${id}`);
    }

    const nowMs = this.now();
    try {
      const response = await this.httpClient.get(record.tomlUrl, {
        timeout: this.healthCheckTimeoutMs,
        responseType: 'text',
      });
      const statusCode = response && typeof response.status === 'number' ? response.status : 200;
      const body = response ? response.data : null;
      if (statusCode < 200 || statusCode >= 300 || body == null) {
        throw new Error(`Unexpected TOML probe response (${statusCode}) from ${record.tomlUrl}`);
      }
      const rawToml = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      return this.recordTomlProbe(id, { rawToml, expectedHash, timestamp: nowMs });
    } catch (err) {
      record.lastError = err && err.message ? err.message : String(err);
      logger.warn('anchor_toml_probe_failed', {
        anchorId: record.id,
        tomlUrl: record.tomlUrl,
        error: record.lastError,
      });
      return this.recordTomlProbe(id, {
        rawToml: null,
        observedHash: null,
        expectedHash,
        verified: false,
        timestamp: nowMs,
      });
    }
  }

  /**
   * Sets a manual operator override (e.g. pinning routing priority or suspending
   * an anchor). Suspended anchors or TOML-hash-failing anchors are NEVER routed.
   *
   * @param {string} id
   * @param {object} override
   * @param {string} [override.status]
   * @param {number} [override.pinnedPriority]
   * @param {string} [override.reason]
   * @param {string} [override.updatedBy]
   * @returns {object} Updated anchor snapshot
   */
  setOperatorOverride(id, {
    status = undefined,
    pinnedPriority = undefined,
    reason = null,
    updatedBy = null,
  } = {}) {
    const record = this.anchors.get(id);
    if (!record) {
      throw new Error(`Unknown anchor: ${id}`);
    }

    const nextOverride = {
      ...(record.operatorOverride || {}),
      ...(status !== undefined ? { status: normalizeStatus(status) } : {}),
      ...(pinnedPriority !== undefined
        ? { pinnedPriority: pinnedPriority === null ? null : Number(pinnedPriority) }
        : {}),
      reason: reason ?? record.operatorOverride?.reason ?? null,
      updatedBy: updatedBy ?? record.operatorOverride?.updatedBy ?? null,
      updatedAt: new Date(this.now()).toISOString(),
    };

    if (nextOverride.pinnedPriority !== undefined && nextOverride.pinnedPriority !== null && !Number.isFinite(nextOverride.pinnedPriority)) {
      throw new Error('Operator override pinnedPriority must be a finite number or null.');
    }

    record.operatorOverride = nextOverride;
    return this._serializeAnchor(record);
  }

  clearOperatorOverride(id) {
    const record = this.anchors.get(id);
    if (!record) {
      throw new Error(`Unknown anchor: ${id}`);
    }
    record.operatorOverride = null;
    return this._serializeAnchor(record);
  }

  /**
   * Computes and returns the deterministic 0–100 health score report for an anchor.
   *
   * @param {string} id
   * @returns {object}
   */
  getAnchorHealthScore(id) {
    const record = this.anchors.get(id);
    if (!record) {
      throw new Error(`Unknown anchor: ${id}`);
    }
    return computeAnchorHealthScore(record, this._scoringOptions());
  }

  listAnchors({ status, corridor } = {}) {
    const targetCorridor = corridor ? normalizeCorridor(corridor) : null;
    const targetStatus = status ? normalizeStatus(status) : null;
    const nowMs = this.now();
    const results = [];
    for (const record of this.anchors.values()) {
      const serialized = this._serializeAnchor(record, nowMs);
      if (targetStatus && serialized.status !== targetStatus) continue;
      if (targetCorridor && !serialized.corridors.includes(targetCorridor)) continue;
      results.push(serialized);
    }
    return results.sort((a, b) => a.priority - b.priority);
  }

  /**
   * Executes a GET /info health check against a single registered anchor.
   *
   * @param {string} id
   * @returns {Promise<object>} Updated anchor record
   */
  async checkAnchorHealth(id) {
    const record = this.anchors.get(id);
    if (!record) {
      throw new Error(`Unknown anchor: ${id}`);
    }

    const url = `${record.baseUrl}${record.infoPath}`;
    const startedAt = this.now();
    try {
      const response = await this.httpClient.get(url, {
        timeout: this.healthCheckTimeoutMs,
      });

      const statusCode = response && typeof response.status === 'number' ? response.status : 200;
      const data = response ? response.data : null;

      if (statusCode < 200 || statusCode >= 300 || !data || typeof data !== 'object') {
        throw new Error(`Unexpected health check response (${statusCode}) from ${url}`);
      }

      record.consecutiveFailures = 0;
      if (record.status !== ANCHOR_STATUS.SUSPENDED) {
        record.status = ANCHOR_STATUS.ACTIVE;
      }
      record.lastCheckedAt = new Date(this.now()).toISOString();
      record.lastError = null;
      record.latencyMs = Math.max(0, this.now() - startedAt);
      record.info = data;

      if (data.capabilities && typeof data.capabilities === 'object') {
        record.capabilities = { ...record.capabilities, ...data.capabilities };
      }

      return this._serializeAnchor(record);
    } catch (err) {
      record.consecutiveFailures += 1;
      record.lastCheckedAt = new Date(this.now()).toISOString();
      record.lastError = err && err.message ? err.message : String(err);
      record.latencyMs = Math.max(0, this.now() - startedAt);
      if (record.status !== ANCHOR_STATUS.SUSPENDED) {
        record.status = record.consecutiveFailures >= this.failureThreshold
          ? ANCHOR_STATUS.INACTIVE
          : ANCHOR_STATUS.DEGRADED;
      }

      logger.warn('anchor_health_check_failed', {
        anchorId: record.id,
        url,
        status: record.status,
        consecutiveFailures: record.consecutiveFailures,
        error: record.lastError,
      });

      return this._serializeAnchor(record);
    }
  }

  /**
   * Checks all registered anchors concurrently.
   *
   * @returns {Promise<object[]>}
   */
  async checkAllAnchors() {
    const ids = [...this.anchors.keys()];
    return Promise.all(ids.map((id) => this.checkAnchorHealth(id)));
  }

  /**
   * Starts periodic health checks.
   *
   * @param {number} [intervalMs=60000]
   */
  startHealthChecks(intervalMs = DEFAULT_HEALTH_INTERVAL_MS) {
    this.stopHealthChecks();
    const interval = Math.max(100, Number(intervalMs) || DEFAULT_HEALTH_INTERVAL_MS);
    this._timer = setInterval(() => {
      this.checkAllAnchors().catch((err) => {
        logger.error('anchor_health_check_loop_error', err);
      });
    }, interval);
    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  stopHealthChecks() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * Resolves the best eligible anchor for a corridor using dynamic health
   * scoring while respecting manual operator overrides and strictly excluding
   * `SUSPENDED`, `INACTIVE`, or TOML-hash-failing anchors.
   *
   * Ordering among eligible anchors:
   *  1. Manual operator `pinnedPriority` override (ascending) takes precedence
   *     over dynamic deprioritization while still respecting suspension & TOML gates.
   *  2. Healthy anchors (`!degraded`) before automatically deprioritized anchors.
   *  3. Higher deterministic `healthScore` (0–100) first.
   *  4. Static `priority` ascending, then `id` lexicographically.
   *
   * @param {string} corridor - Corridor identifier (e.g. 'NGN:USDC', 'USD:NGN')
   * @param {object} [options]
   * @param {string|null} [options.fallbackRail='stellar']
   * @returns {object}
   */
  resolveCorridor(corridor, { fallbackRail = 'stellar' } = {}) {
    const normalized = normalizeCorridor(corridor);
    const allForCorridor = this.listAnchors({ corridor: normalized });
    const eligibleAnchors = allForCorridor
      .filter((a) => a.eligibleForRouting)
      .sort((a, b) => {
        const aPin = a.operatorOverride?.pinnedPriority;
        const bPin = b.operatorOverride?.pinnedPriority;
        const aHasPin = aPin != null && Number.isFinite(aPin);
        const bHasPin = bPin != null && Number.isFinite(bPin);
        if (aHasPin !== bHasPin) return aHasPin ? -1 : 1;
        if (aHasPin && bHasPin && aPin !== bPin) return aPin - bPin;

        if (a.degraded !== b.degraded) return a.degraded ? 1 : -1;
        if (b.healthScore !== a.healthScore) return b.healthScore - a.healthScore;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.id.localeCompare(b.id);
      });

    if (eligibleAnchors.length > 0) {
      const [primary, ...alternatives] = eligibleAnchors;
      return {
        available: true,
        corridor: normalized,
        anchor: primary,
        alternatives,
        rail: primary.rail,
        fallbackUsed: false,
        reason: null,
        message: null,
      };
    }

    const reason = allForCorridor.length > 0 ? 'primary_anchors_inactive' : 'no_anchors_registered';

    if (fallbackRail) {
      return {
        available: true,
        corridor: normalized,
        anchor: null,
        alternatives: [],
        rail: fallbackRail,
        fallbackUsed: true,
        reason,
        message: `Primary anchor(s) for corridor ${normalized} are unavailable; falling back to ${fallbackRail} rail.`,
      };
    }

    return {
      available: false,
      corridor: normalized,
      anchor: null,
      alternatives: [],
      rail: null,
      fallbackUsed: false,
      reason,
      message: `Corridor ${normalized} is currently unavailable because all partner anchors are inactive.`,
    };
  }

  /**
   * Convenience selector for payment orchestrator corridor routing.
   *
   * @param {object} params
   * @param {string} params.sourceAsset
   * @param {string} params.destinationAsset
   * @param {string|null} [params.fallbackRail='stellar']
   * @returns {object}
   */
  selectAnchorForPayment({ sourceAsset, destinationAsset, fallbackRail = 'stellar' }) {
    const corridor = `${normalizeCorridor(sourceAsset)}:${normalizeCorridor(destinationAsset)}`;
    return this.resolveCorridor(corridor, { fallbackRail });
  }
}

const defaultRegistry = new AnchorRegistry();

module.exports = {
  ANCHOR_STATUS,
  DEFAULT_TELEMETRY_WINDOW_MS,
  DEFAULT_TARGET_P95_LATENCY_MS,
  DEFAULT_MAX_P95_LATENCY_MS,
  DEFAULT_TOML_FRESHNESS_TTL_MS,
  DEFAULT_DEGRADED_SCORE_THRESHOLD,
  computePercentile,
  computeAnchorHealthScore,
  AnchorRegistry,
  anchorRegistry: defaultRegistry,
};
