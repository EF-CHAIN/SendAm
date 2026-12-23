const { server: defaultServer, StellarSdk } = require('../config/stellar');
const config = require('../config/env');
const logger = require('../utils/logger');

const DEFAULT_STALLED_LEDGER_THRESHOLD = 3;
const DEFAULT_STALLED_TIMEOUT_MS = 15_000; // ~3 ledgers at ~5s/ledger
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_FEE_MULTIPLIER = 2.0;
const DEFAULT_MAX_BUMP_ATTEMPTS = 3;
const DEFAULT_MAX_FEE_CAP_STROOPS = 1_000_000; // 0.1 XLM max fee cap
const DEFAULT_MIN_BUMP_STEP_STROOPS = 100;
const DEFAULT_BASE_FEE_STROOPS = 100;
// The network will not take less than this per operation.
const MIN_FEE_STROOPS = 100;
const DEFAULT_FEE_STATS_CACHE_TTL_MS = 15_000;

class FeeBumpExhaustedError extends Error {
  constructor(message, { innerHash, lastFeeBumpHash = null, bumpCount = 0, lastFeeStroops = null } = {}) {
    super(message);
    this.name = 'FeeBumpExhaustedError';
    this.code = 'FEE_BUMP_EXHAUSTED';
    this.isFeeBumpExhausted = true;
    this.innerHash = innerHash;
    this.lastFeeBumpHash = lastFeeBumpHash;
    this.bumpCount = bumpCount;
    this.lastFeeStroops = lastFeeStroops;
  }
}

class FeeBumpCapExceededError extends Error {
  constructor(message, { currentFeeStroops, maxFeeCapStroops } = {}) {
    super(message);
    this.name = 'FeeBumpCapExceededError';
    this.code = 'FEE_BUMP_CAP_EXCEEDED';
    this.isFeeBumpCapExceeded = true;
    this.currentFeeStroops = currentFeeStroops;
    this.maxFeeCapStroops = maxFeeCapStroops;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  if (typeof timer.unref === 'function') timer.unref();
});

const getDefaultNetworkPassphrase = () => (
  config.stellar?.networkPassphrase
  || (config.stellar?.network === 'mainnet' || config.stellar?.network === 'public'
    ? StellarSdk.Networks.PUBLIC
    : StellarSdk.Networks.TESTNET)
);

const getTxResultCode = (error) => error?.response?.data?.extras?.result_codes?.transaction || null;

const isInsufficientFeeError = (error) => {
  const code = getTxResultCode(error);
  if (code === 'tx_insufficient_fee' || code === 'tx_fee_bump_inner_failed') return code === 'tx_insufficient_fee';
  return typeof error?.message === 'string' && /tx_insufficient_fee/i.test(error.message);
};

const isBadSequenceError = (error) => {
  const code = getTxResultCode(error);
  if (code === 'tx_bad_seq') return true;
  return typeof error?.message === 'string' && /tx_bad_seq/i.test(error.message);
};

const isTimeoutOrCongestionError = (error) => {
  if (!error) return false;
  if (error.isHorizonWriteUncertain || error.isHorizonTimeout) return true;
  const status = error.response?.status;
  if (status === 504 || status === 429 || status === 503) return true;
  const code = error.code;
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') return true;
  return typeof error.message === 'string' && /timeout|504|rate limit|congestion/i.test(error.message);
};

const isNotFoundError = (error) => (
  error?.response?.status === 404
  || error?.name === 'NotFoundError'
  || (typeof error?.message === 'string' && /not found|404/i.test(error.message))
);

/**
 * Unwraps a FeeBumpTransaction to its inner Transaction (SEP-0015 prohibits nested fee bumps).
 */
const unwrapInnerTransaction = (transaction) => {
  if (!transaction) {
    throw new Error('A Stellar Transaction or FeeBumpTransaction is required.');
  }
  if (transaction instanceof StellarSdk.FeeBumpTransaction || transaction.innerTransaction) {
    return transaction.innerTransaction;
  }
  return transaction;
};

/**
 * Computes the next boosted fee in stroops for a SEP-0015 FeeBumpTransaction.
 * Guarantees the new fee strictly exceeds the previous bid and respects `maxFeeCapStroops`.
 */
const computeBoostedFee = ({
  previousFeeStroops,
  recommendedBaseFeeStroops = DEFAULT_BASE_FEE_STROOPS,
  operationCount = 1,
  feeMultiplier = DEFAULT_FEE_MULTIPLIER,
  minBumpStepStroops = DEFAULT_MIN_BUMP_STEP_STROOPS,
  maxFeeCapStroops = DEFAULT_MAX_FEE_CAP_STROOPS,
}) => {
  const prev = Math.max(Number(previousFeeStroops) || DEFAULT_BASE_FEE_STROOPS, DEFAULT_BASE_FEE_STROOPS);
  const recBase = Math.max(Number(recommendedBaseFeeStroops) || DEFAULT_BASE_FEE_STROOPS, DEFAULT_BASE_FEE_STROOPS);
  const ops = Math.max(Number(operationCount) || 1, 1);
  const multiplier = Math.max(Number(feeMultiplier) || DEFAULT_FEE_MULTIPLIER, 1.1);
  const step = Math.max(Number(minBumpStepStroops) || DEFAULT_MIN_BUMP_STEP_STROOPS, 1);
  const cap = Number(maxFeeCapStroops) || DEFAULT_MAX_FEE_CAP_STROOPS;

  if (prev >= cap) {
    throw new FeeBumpCapExceededError(
      `Current fee (${prev} stroops) already reached or exceeded maxFeeCapStroops (${cap} stroops).`,
      { currentFeeStroops: prev, maxFeeCapStroops: cap },
    );
  }

  // SEP-0015 requires fee-bump max fee to cover (innerOpCount + 1) base fees.
  const sep15NetworkMinimum = Math.ceil(recBase * (ops + 1) * multiplier);
  const scaledPrevious = Math.ceil(prev * multiplier);
  const minimumIncrement = prev + step;

  const candidate = Math.max(sep15NetworkMinimum, scaledPrevious, minimumIncrement);
  return Math.min(candidate, cap);
};

/**
 * Wraps an inner Stellar transaction in a SEP-0015 FeeBumpTransaction and signs it
 * with the fee source keypair.
 */
const buildFeeBumpEnvelope = ({
  innerTransaction,
  feeSourceKeypair,
  feeSourcePublicKey = null,
  maxFeeStroops,
  networkPassphrase = getDefaultNetworkPassphrase(),
}) => {
  const innerTx = unwrapInnerTransaction(innerTransaction);
  const feeSource = feeSourcePublicKey || feeSourceKeypair?.publicKey();
  if (!feeSource) {
    throw new Error('feeSourceKeypair or feeSourcePublicKey is required to build a FeeBumpTransaction.');
  }

  const opsCount = Array.isArray(innerTx.operations) ? innerTx.operations.length : 1;
  // TransactionBuilder.buildFeeBumpTransaction expects a per-operation base fee and
  // computes total max fee as `baseFee * (innerTx.operations.length + 1)`.
  const perOpBaseFee = Math.max(
    DEFAULT_BASE_FEE_STROOPS,
    Math.floor(Number(maxFeeStroops) / (opsCount + 1)),
  );
  const feeBumpTx = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
    feeSource,
    String(perOpBaseFee),
    innerTx,
    networkPassphrase,
  );

  if (feeSourceKeypair) {
    feeBumpTx.sign(feeSourceKeypair);
  }

  return feeBumpTx;
};

/**
 * A positive whole number of stroops, or null. Horizon sends fees as strings.
 */
const positiveStroops = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};

/**
 * Fee settings an operator can set (#1104):
 *  - STELLAR_BASE_FEE_STROOPS: the per-operation fee used when Horizon cannot
 *    be asked. Default 100, the network minimum.
 *  - STELLAR_FEE_BUMP_MAX_FEE_STROOPS: the most a fee bump may ever offer, in
 *    stroops, for the whole transaction. Default 1,000,000 (0.1 XLM).
 * A value that is not a positive number is ignored, not guessed at.
 *
 * @param {object} [env=process.env] - Environment variable map.
 * @returns {{ baseFeeStroops: number, maxFeeStroops: number }} Resolved settings.
 */
const resolveFeeSettings = (env = process.env) => {
  const maxFeeStroops = Math.max(
    positiveStroops(env.STELLAR_FEE_BUMP_MAX_FEE_STROOPS) ?? DEFAULT_MAX_FEE_CAP_STROOPS,
    MIN_FEE_STROOPS,
  );
  const baseFeeStroops = Math.min(
    Math.max(positiveStroops(env.STELLAR_BASE_FEE_STROOPS) ?? DEFAULT_BASE_FEE_STROOPS, MIN_FEE_STROOPS),
    maxFeeStroops,
  );
  return { baseFeeStroops, maxFeeStroops };
};

/**
 * Holds a fee inside [minFeeStroops, maxFeeStroops] and says which side, if
 * either, it was held at.
 *
 * @returns {{ feeStroops: number, clamped: 'none'|'min'|'max' }}
 */
const clampFeeStroops = (feeStroops, { minFeeStroops = MIN_FEE_STROOPS, maxFeeStroops = DEFAULT_MAX_FEE_CAP_STROOPS } = {}) => {
  const min = Math.max(positiveStroops(minFeeStroops) ?? MIN_FEE_STROOPS, 1);
  const max = Math.max(positiveStroops(maxFeeStroops) ?? DEFAULT_MAX_FEE_CAP_STROOPS, min);
  const fee = positiveStroops(feeStroops) ?? min;
  if (fee > max) return { feeStroops: max, clamped: 'max' };
  if (fee < min) return { feeStroops: min, clamped: 'min' };
  return { feeStroops: fee, clamped: 'none' };
};

/**
 * The 75th percentile of the fee recently *charged* per operation, from a
 * Horizon `/fee_stats` response, or null when the response has nothing usable.
 *
 * Horizon reports p10 to p90 in steps of ten, then p95 and p99: it has no p75
 * of its own. So this is the midpoint of p70 and p80, rounded up. A `p75`
 * field is used as is if a Horizon or a proxy ever sends one, and a lone p70
 * or p80 is used when only one is present. `fee_charged` is used rather than
 * `max_fee` because it is what transactions actually paid to get in; bids are
 * routinely far above it.
 *
 * @param {object} stats - A `/fee_stats` response body.
 * @returns {number|null} Stroops per operation.
 */
const p75FromFeeStats = (stats) => {
  const charged = stats?.fee_charged;
  const exact = positiveStroops(charged?.p75);
  if (exact !== null) return exact;
  const p70 = positiveStroops(charged?.p70);
  const p80 = positiveStroops(charged?.p80);
  if (p70 !== null && p80 !== null) return Math.ceil((p70 + p80) / 2);
  return p80 ?? p70;
};

/**
 * Recommends a per-operation base fee from Horizon `/fee_stats` (#1104).
 *
 *  - It asks Horizon at most once per `cacheTtlMs` (15 s by default); calls
 *    in between get the cached answer, and calls that arrive while a request
 *    is in flight share it.
 *  - The answer is always inside [minFeeStroops, maxFeeStroops]. During a
 *    surge the ceiling wins: a stuck payment is better than an unbounded fee.
 *  - When Horizon fails, times out or returns nothing usable, the answer is
 *    Horizon's plain base fee if that can still be read, else the configured
 *    base fee. Neither is cached, so the next call asks for fee stats again.
 *
 * @param {object} options
 * @param {{ feeStats?: Function }} options.server - Horizon server (or a stub with `feeStats`).
 * @param {number} [options.cacheTtlMs=15000]
 * @param {number} [options.baseFeeStroops] - Fallback; defaults to STELLAR_BASE_FEE_STROOPS or 100.
 * @param {number} [options.minFeeStroops=100]
 * @param {number} [options.maxFeeStroops] - Ceiling; defaults to STELLAR_FEE_BUMP_MAX_FEE_STROOPS or 1,000,000.
 * @param {() => number} [options.now]
 */
const createFeeStatsProvider = ({
  server,
  cacheTtlMs = DEFAULT_FEE_STATS_CACHE_TTL_MS,
  baseFeeStroops = undefined,
  minFeeStroops = MIN_FEE_STROOPS,
  maxFeeStroops = undefined,
  now = Date.now,
} = {}) => {
  const settings = resolveFeeSettings();
  const bounds = {
    minFeeStroops: Math.max(positiveStroops(minFeeStroops) ?? MIN_FEE_STROOPS, 1),
    maxFeeStroops: positiveStroops(maxFeeStroops) ?? settings.maxFeeStroops,
  };
  if (bounds.maxFeeStroops < bounds.minFeeStroops) bounds.maxFeeStroops = bounds.minFeeStroops;
  const fallback = clampFeeStroops(positiveStroops(baseFeeStroops) ?? settings.baseFeeStroops, bounds).feeStroops;
  const ttl = Number.isFinite(Number(cacheTtlMs)) && Number(cacheTtlMs) >= 0 ? Number(cacheTtlMs) : DEFAULT_FEE_STATS_CACHE_TTL_MS;

  let cached = null; // { at, value }
  let inFlight = null;

  // Without usable fee stats, Horizon's own base fee (the last ledger's) is
  // still better than a constant. Only when that fails too is the configured
  // base fee used.
  const fallbackResult = async (reason) => {
    if (typeof server?.fetchBaseFee === 'function') {
      try {
        const networkBase = positiveStroops(await server.fetchBaseFee());
        if (networkBase !== null) {
          const { feeStroops, clamped } = clampFeeStroops(networkBase, bounds);
          return { feeStroops, source: 'base_fee', p75Stroops: null, clamped, reason };
        }
      } catch (_err) {
        // Fall through to the configured base fee.
      }
    }
    return { feeStroops: fallback, source: 'fallback', p75Stroops: null, clamped: 'none', reason };
  };

  const fetchFresh = async () => {
    if (typeof server?.feeStats !== 'function') return fallbackResult('fee_stats_unavailable');
    let stats;
    try {
      stats = await server.feeStats();
    } catch (error) {
      logger.warn('fee_stats_fallback', {
        reason: 'request_failed',
        error: error?.message || String(error),
        fallbackFeeStroops: fallback,
      });
      return fallbackResult('request_failed');
    }
    // No percentile to read: the last ledger's base fee is still a real signal.
    const p75 = p75FromFeeStats(stats);
    const observed = p75 ?? positiveStroops(stats?.last_ledger_base_fee);
    if (observed === null) {
      logger.warn('fee_stats_fallback', { reason: 'empty_response', fallbackFeeStroops: fallback });
      return fallbackResult('empty_response');
    }
    const { feeStroops, clamped } = clampFeeStroops(observed, bounds);
    if (clamped === 'max') {
      logger.warn('fee_stats_ceiling_reached', { observedFeeStroops: observed, maxFeeStroops: bounds.maxFeeStroops });
    }
    const value = { feeStroops, source: 'fee_stats', p75Stroops: p75, clamped };
    cached = { at: now(), value };
    return value;
  };

  /**
   * @returns {Promise<{ feeStroops: number, source: 'fee_stats'|'cache'|'base_fee'|'fallback',
   *   p75Stroops: number|null, clamped: 'none'|'min'|'max', reason?: string }>}
   */
  const getBaseFee = async () => {
    if (cached && now() - cached.at < ttl) return { ...cached.value, source: 'cache' };
    if (!inFlight) {
      inFlight = fetchFresh().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };

  return {
    getBaseFee,
    /** Drop the cached answer, e.g. after a tx_insufficient_fee proves it stale. */
    invalidate: () => {
      cached = null;
    },
    bounds: () => ({ ...bounds, baseFeeStroops: fallback, cacheTtlMs: ttl }),
  };
};

/**
 * Fetches a congestion-aware recommended per-operation base fee from Horizon.
 * Kept for callers outside the manager; the manager uses `createFeeStatsProvider`.
 */
const fetchRecommendedBaseFee = async (server, fallbackStroops = DEFAULT_BASE_FEE_STROOPS) => {
  if (typeof server?.feeStats === 'function') {
    try {
      const stats = await server.feeStats();
      const candidates = [
        Number(stats?.fee_charged?.p90),
        Number(stats?.max_fee?.p80),
        Number(stats?.last_ledger_base_fee),
      ].filter((v) => Number.isFinite(v) && v > 0);
      if (candidates.length > 0) {
        return Math.max(...candidates);
      }
    } catch (_err) {
      // Fall through to fetchBaseFee.
    }
  }

  if (typeof server?.fetchBaseFee === 'function') {
    try {
      const fee = Number(await server.fetchBaseFee());
      if (Number.isFinite(fee) && fee > 0) return fee;
    } catch (_err) {
      // Fall through to fallback.
    }
  }

  return fallbackStroops;
};

/**
 * Queries Horizon for the latest closed ledger sequence number.
 */
const fetchLatestLedgerSequence = async (server) => {
  if (typeof server?.ledgers !== 'function') return null;
  try {
    const res = await server.ledgers().order('desc').limit(1).call();
    const seq = Number(res?.records?.[0]?.sequence);
    return Number.isFinite(seq) ? seq : null;
  } catch (_err) {
    return null;
  }
};

/**
 * Checks whether any of the tracked hashes (inner tx or fee-bump wrapper) has confirmed on Horizon.
 */
const checkTransactionConfirmed = async (server, hashes) => {
  if (typeof server?.transactions !== 'function') {
    return { confirmed: false };
  }

  for (const hash of hashes) {
    try {
      const builder = server.transactions();
      const lookup = typeof builder.transaction === 'function'
        ? builder.transaction(hash)
        : builder.transactionHash(hash);
      const record = await lookup.call();
      if (record) {
        if (record.successful === false) {
          return {
            confirmed: false,
            failedOnChain: true,
            hash: record.hash || hash,
            ledger: record.ledger ?? record.ledger_attr ?? null,
            record,
          };
        }
        return {
          confirmed: true,
          hash: record.hash || hash,
          ledger: record.ledger ?? record.ledger_attr ?? null,
          record,
        };
      }
    } catch (error) {
      if (!isNotFoundError(error)) {
        logger.debug('Transient error polling Horizon transaction status', {
          hash,
          error: error.message,
        });
      }
    }
  }

  return { confirmed: false };
};

class FeeBumpManager {
  constructor({
    server = defaultServer,
    networkPassphrase = getDefaultNetworkPassphrase(),
    stalledLedgerThreshold = DEFAULT_STALLED_LEDGER_THRESHOLD,
    stalledTimeoutMs = DEFAULT_STALLED_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    feeMultiplier = DEFAULT_FEE_MULTIPLIER,
    maxBumpAttempts = DEFAULT_MAX_BUMP_ATTEMPTS,
    maxFeeCapStroops = resolveFeeSettings().maxFeeStroops,
    minBumpStepStroops = DEFAULT_MIN_BUMP_STEP_STROOPS,
    baseFeeStroops = undefined,
    feeStatsCacheTtlMs = DEFAULT_FEE_STATS_CACHE_TTL_MS,
    sleep = defaultSleep,
    now = Date.now,
    onBump = null,
  } = {}) {
    this.server = server;
    this.networkPassphrase = networkPassphrase;
    this.stalledLedgerThreshold = Number(stalledLedgerThreshold);
    this.stalledTimeoutMs = Number(stalledTimeoutMs);
    this.pollIntervalMs = Number(pollIntervalMs);
    this.feeMultiplier = Number(feeMultiplier);
    this.maxBumpAttempts = Number(maxBumpAttempts);
    this.maxFeeCapStroops = Number(maxFeeCapStroops);
    this.minBumpStepStroops = Number(minBumpStepStroops);
    this.sleep = sleep;
    this.now = now;
    this.onBump = typeof onBump === 'function' ? onBump : null;
    // Asks Horizon /fee_stats at most once per cache window, and never
    // recommends more than the ceiling (#1104).
    this.feeStats = createFeeStatsProvider({
      server,
      cacheTtlMs: feeStatsCacheTtlMs,
      baseFeeStroops,
      maxFeeStroops: this.maxFeeCapStroops,
      now,
    });
  }

  /**
   * Submits a signed inner transaction, monitors confirmation across ledgers,
   * and automatically wraps & rebroadcasts it in a SEP-0015 FeeBumpTransaction
   * if it remains unconfirmed after `stalledLedgerThreshold` ledgers (~15s) or
   * is rejected due to `tx_insufficient_fee` during network congestion.
   */
  async submitWithFeeBump({
    transaction,
    feeSourceKeypair,
    feeSourcePublicKey = null,
    networkPassphrase = this.networkPassphrase,
    stalledLedgerThreshold = this.stalledLedgerThreshold,
    stalledTimeoutMs = this.stalledTimeoutMs,
    pollIntervalMs = this.pollIntervalMs,
    feeMultiplier = this.feeMultiplier,
    maxBumpAttempts = this.maxBumpAttempts,
    maxFeeCapStroops = this.maxFeeCapStroops,
    onBump = this.onBump,
  }) {
    if (!transaction) {
      throw new Error('transaction is required for submitWithFeeBump.');
    }
    if (!feeSourceKeypair) {
      throw new Error('feeSourceKeypair is required to sign SEP-0015 fee-bump envelopes.');
    }

    const innerTx = unwrapInnerTransaction(transaction);
    const innerHash = innerTx.hash().toString('hex');
    const operationCount = Array.isArray(innerTx.operations) ? innerTx.operations.length : 1;
    const trackedHashes = new Set([innerHash]);

    let currentTx = transaction;
    let currentFeeStroops = Number(transaction.fee) || DEFAULT_BASE_FEE_STROOPS;
    let lastFeeBumpHash = transaction instanceof StellarSdk.FeeBumpTransaction
      ? transaction.hash().toString('hex')
      : null;
    if (lastFeeBumpHash) trackedHashes.add(lastFeeBumpHash);

    let bumpCount = 0;

    // Step 1: Initial broadcast.
    let needsImmediateBump = false;
    try {
      const response = await this.server.submitTransaction(currentTx);
      const confirmedHash = response?.hash || currentTx.hash().toString('hex');
      if (response && response.successful !== false && !response.pending) {
        return {
          status: 'confirmed',
          txHash: confirmedHash,
          innerHash,
          feeBumpHash: lastFeeBumpHash,
          ledger: response.ledger ?? null,
          bumpCount: 0,
          finalFeeStroops: currentFeeStroops,
          response,
        };
      }
      if (confirmedHash) trackedHashes.add(confirmedHash);
    } catch (error) {
      if (isInsufficientFeeError(error)) {
        needsImmediateBump = true;
        logger.warn('Initial transaction rejected with tx_insufficient_fee; escalating to SEP-0015 fee bump', {
          innerHash,
          initialFeeStroops: currentFeeStroops,
        });
      } else if (isBadSequenceError(error)) {
        // Double-spend protection: verify whether the inner transaction already confirmed on-chain.
        const check = await checkTransactionConfirmed(this.server, trackedHashes);
        if (check.confirmed) {
          return {
            status: 'confirmed',
            txHash: check.hash,
            innerHash,
            feeBumpHash: lastFeeBumpHash,
            ledger: check.ledger,
            bumpCount: 0,
            finalFeeStroops: currentFeeStroops,
            response: check.record,
          };
        }
        throw error;
      } else if (isTimeoutOrCongestionError(error)) {
        logger.warn('Initial transaction submission timed out under congestion; monitoring before fee bump', {
          innerHash,
          error: error.message,
        });
      } else {
        throw error;
      }
    }

    // Step 2: Monitor confirmation & perform automated fee-bumps when stalled.
    while (bumpCount <= maxBumpAttempts) {
      if (!needsImmediateBump) {
        const startLedger = await fetchLatestLedgerSequence(this.server);
        const startTime = this.now();

        while (true) {
          const check = await checkTransactionConfirmed(this.server, trackedHashes);
          if (check.confirmed) {
            return {
              status: 'confirmed',
              txHash: check.hash,
              innerHash,
              feeBumpHash: lastFeeBumpHash,
              ledger: check.ledger,
              bumpCount,
              finalFeeStroops: currentFeeStroops,
              response: check.record,
            };
          }
          if (check.failedOnChain) {
            const err = new Error(`Transaction ${check.hash} failed on-chain at ledger ${check.ledger}.`);
            err.txHash = check.hash;
            err.record = check.record;
            throw err;
          }

          const currentLedger = await fetchLatestLedgerSequence(this.server);
          const ledgersElapsed = (startLedger !== null && currentLedger !== null)
            ? currentLedger - startLedger
            : null;
          const timeElapsed = this.now() - startTime;

          const stalledByLedgers = ledgersElapsed !== null && ledgersElapsed >= stalledLedgerThreshold;
          const stalledByTime = timeElapsed >= stalledTimeoutMs;

          if (stalledByLedgers || stalledByTime) {
            break;
          }

          await this.sleep(pollIntervalMs);
        }
      }

      needsImmediateBump = false;

      if (bumpCount >= maxBumpAttempts) {
        break;
      }

      // Final on-chain check right before rebroadcasting to prevent unnecessary bumps.
      const preBumpCheck = await checkTransactionConfirmed(this.server, trackedHashes);
      if (preBumpCheck.confirmed) {
        return {
          status: 'confirmed',
          txHash: preBumpCheck.hash,
          innerHash,
          feeBumpHash: lastFeeBumpHash,
          ledger: preBumpCheck.ledger,
          bumpCount,
          finalFeeStroops: currentFeeStroops,
          response: preBumpCheck.record,
        };
      }

      const recommended = await this.feeStats.getBaseFee();
      const recommendedBaseFee = recommended.feeStroops;
      const boostedFeeStroops = computeBoostedFee({
        previousFeeStroops: currentFeeStroops,
        recommendedBaseFeeStroops: recommendedBaseFee,
        operationCount,
        feeMultiplier,
        minBumpStepStroops: this.minBumpStepStroops,
        maxFeeCapStroops,
      });
      // The outer max fee is never below what the network takes for the
      // wrapper (one base fee per inner operation, plus one), and never
      // above the ceiling.
      const nextFeeStroops = clampFeeStroops(boostedFeeStroops, {
        minFeeStroops: MIN_FEE_STROOPS * (operationCount + 1),
        maxFeeStroops: maxFeeCapStroops,
      }).feeStroops;

      const feeBumpTx = buildFeeBumpEnvelope({
        innerTransaction: innerTx,
        feeSourceKeypair,
        feeSourcePublicKey,
        maxFeeStroops: nextFeeStroops,
        networkPassphrase,
      });

      bumpCount += 1;
      currentTx = feeBumpTx;
      currentFeeStroops = nextFeeStroops;
      lastFeeBumpHash = feeBumpTx.hash().toString('hex');
      trackedHashes.add(lastFeeBumpHash);

      logger.info('Rebroadcasting stalled transaction with SEP-0015 fee bump', {
        innerHash,
        feeBumpHash: lastFeeBumpHash,
        bumpAttempt: bumpCount,
        maxFeeStroops: nextFeeStroops,
        recommendedBaseFeeStroops: recommendedBaseFee,
        feeSource: recommended.source,
      });

      if (onBump) {
        onBump({
          innerHash,
          feeBumpHash: lastFeeBumpHash,
          bumpAttempt: bumpCount,
          feeStroops: nextFeeStroops,
          feeBumpTransaction: feeBumpTx,
        });
      }

      try {
        const bumpResponse = await this.server.submitTransaction(feeBumpTx);
        const confirmedHash = bumpResponse?.hash || lastFeeBumpHash;
        if (bumpResponse && bumpResponse.successful !== false && !bumpResponse.pending) {
          return {
            status: 'confirmed',
            txHash: confirmedHash,
            innerHash,
            feeBumpHash: lastFeeBumpHash,
            ledger: bumpResponse.ledger ?? null,
            bumpCount,
            finalFeeStroops: currentFeeStroops,
            response: bumpResponse,
          };
        }
      } catch (error) {
        if (isBadSequenceError(error)) {
          // Inner tx or an earlier fee-bump already consumed the sequence on-chain.
          const recovered = await checkTransactionConfirmed(this.server, trackedHashes);
          if (recovered.confirmed) {
            logger.info('Recovered already-confirmed transaction during fee-bump rebroadcast (prevented double-spend)', {
              txHash: recovered.hash,
              innerHash,
              bumpCount,
            });
            return {
              status: 'confirmed',
              txHash: recovered.hash,
              innerHash,
              feeBumpHash: lastFeeBumpHash,
              ledger: recovered.ledger,
              bumpCount,
              finalFeeStroops: currentFeeStroops,
              response: recovered.record,
            };
          }
          throw error;
        }

        if (isInsufficientFeeError(error)) {
          needsImmediateBump = true;
          continue;
        }

        if (isTimeoutOrCongestionError(error)) {
          // Continue monitoring the rebroadcasted fee bump before bumping again.
          continue;
        }

        throw error;
      }
    }

    throw new FeeBumpExhaustedError(
      `Transaction ${innerHash} remained unconfirmed after ${bumpCount} fee-bump attempt(s) (final fee: ${currentFeeStroops} stroops).`,
      {
        innerHash,
        lastFeeBumpHash,
        bumpCount,
        lastFeeStroops: currentFeeStroops,
      },
    );
  }
}

const createFeeBumpManager = (options = {}) => new FeeBumpManager(options);

const submitWithFeeBump = (params, options = {}) => {
  const manager = new FeeBumpManager(options);
  return manager.submitWithFeeBump(params);
};

module.exports = {
  FeeBumpManager,
  FeeBumpExhaustedError,
  FeeBumpCapExceededError,
  createFeeBumpManager,
  submitWithFeeBump,
  buildFeeBumpEnvelope,
  computeBoostedFee,
  unwrapInnerTransaction,
  fetchRecommendedBaseFee,
  createFeeStatsProvider,
  p75FromFeeStats,
  clampFeeStroops,
  resolveFeeSettings,
  MIN_FEE_STROOPS,
  DEFAULT_FEE_STATS_CACHE_TTL_MS,
  DEFAULT_STALLED_LEDGER_THRESHOLD,
  DEFAULT_STALLED_TIMEOUT_MS,
  DEFAULT_MAX_BUMP_ATTEMPTS,
  DEFAULT_MAX_FEE_CAP_STROOPS,
};
