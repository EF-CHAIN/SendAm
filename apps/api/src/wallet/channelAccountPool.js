const { server: defaultServer, StellarSdk } = require('../config/stellar');
const config = require('../config/env');
const logger = require('../utils/logger');
const { assertValidAmount } = require('../utils/money');

const DEFAULT_POOL_SIZE = 50;
const DEFAULT_MIN_BALANCE_XLM = 2.0;
const DEFAULT_TARGET_BALANCE_XLM = 5.0;
const DEFAULT_INITIAL_FUNDING_XLM = 5.0;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BAD_SEQ_RETRIES = 2;
// A payment holds a channel for one Horizon submission. Horizon gives up on a
// submission after its own timeout, so a lease still held after this long
// belongs to a worker that crashed or hung, not to one that is still working.
const DEFAULT_LEASE_TTL_MS = 120_000;
const STROOPS_PER_XLM = 1e7;

class ChannelPoolTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChannelPoolTimeoutError';
    this.code = 'CHANNEL_POOL_TIMEOUT';
    this.isChannelPoolTimeout = true;
  }
}

/** The lease was taken back after its TTL; its holder must not submit with the channel. */
class ChannelLeaseExpiredError extends Error {
  constructor(message, { channelId = null, heldMs = null } = {}) {
    super(message);
    this.name = 'ChannelLeaseExpiredError';
    this.code = 'CHANNEL_LEASE_EXPIRED';
    this.isChannelLeaseExpired = true;
    this.channelId = channelId;
    this.heldMs = heldMs;
  }
}

class ChannelPoolExhaustedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChannelPoolExhaustedError';
    this.code = 'CHANNEL_POOL_EXHAUSTED';
  }
}

const getDefaultNetworkPassphrase = () => (
  config.stellar?.networkPassphrase
  || (config.stellar?.network === 'mainnet' || config.stellar?.network === 'public'
    ? StellarSdk.Networks.PUBLIC
    : StellarSdk.Networks.TESTNET)
);

const isBadSequenceError = (error) => {
  const txCode = error?.response?.data?.extras?.result_codes?.transaction;
  if (txCode === 'tx_bad_seq') return true;
  return typeof error?.message === 'string' && /tx_bad_seq/i.test(error.message);
};

const isAccountNotFoundError = (error) => (
  error?.response?.status === 404
  || error?.name === 'NotFoundError'
  || (typeof error?.message === 'string' && /not found|404/i.test(error.message))
);

const extractNativeBalanceXlm = (accountResponse) => {
  const balances = accountResponse?.balances;
  if (!Array.isArray(balances)) return null;
  const native = balances.find((b) => b.asset_type === 'native');
  const parsed = Number(native?.balance);
  return Number.isFinite(parsed) ? parsed : 0;
};

const resolveAsset = (asset = 'XLM') => {
  if (asset instanceof StellarSdk.Asset) return asset;
  const code = String(asset || 'XLM').trim().toUpperCase();
  if (code === 'XLM' || code === 'NATIVE') {
    return StellarSdk.Asset.native();
  }
  if (code === 'USDC') {
    const issuer = config.stellar?.usdcIssuer;
    if (!issuer) {
      throw new Error('USDC issuer is not configured.');
    }
    return new StellarSdk.Asset('USDC', issuer);
  }
  throw new Error(`Unsupported asset: ${asset}`);
};

class ChannelAccountPool {
  constructor({
    baseKeypair = null,
    baseSecretKey = null,
    channelSecrets = null,
    poolSize = DEFAULT_POOL_SIZE,
    server = defaultServer,
    networkPassphrase = getDefaultNetworkPassphrase(),
    minBalanceXlm = DEFAULT_MIN_BALANCE_XLM,
    targetBalanceXlm = DEFAULT_TARGET_BALANCE_XLM,
    initialFundingXlm = DEFAULT_INITIAL_FUNDING_XLM,
    acquireTimeoutMs = DEFAULT_ACQUIRE_TIMEOUT_MS,
    maxBadSeqRetries = DEFAULT_MAX_BAD_SEQ_RETRIES,
    autoProvision = true,
    leaseTtlMs = DEFAULT_LEASE_TTL_MS,
    lowBalanceWarnXlm = undefined,
    onAlert = null,
    now = Date.now,
  } = {}) {
    if (!baseKeypair && !baseSecretKey) {
      throw new Error('Either baseKeypair or baseSecretKey is required to initialize ChannelAccountPool.');
    }

    this.baseKeypair = baseKeypair || StellarSdk.Keypair.fromSecret(baseSecretKey);
    this.basePublicKey = this.baseKeypair.publicKey();
    this.server = server;
    this.networkPassphrase = networkPassphrase;
    this.minBalanceXlm = Number(minBalanceXlm);
    this.targetBalanceXlm = Math.max(Number(targetBalanceXlm), this.minBalanceXlm + 0.5);
    this.initialFundingXlm = Number(initialFundingXlm);
    this.acquireTimeoutMs = Number(acquireTimeoutMs);
    this.maxBadSeqRetries = Number(maxBadSeqRetries);
    this.autoProvision = Boolean(autoProvision);
    // 0 (or anything that is not a positive number) turns reclamation off.
    this.leaseTtlMs = Number.isFinite(Number(leaseTtlMs)) && Number(leaseTtlMs) > 0 ? Number(leaseTtlMs) : 0;
    // Warn at the replenish threshold unless told otherwise: a channel that
    // reaches it is about to need the base account.
    this.lowBalanceWarnXlm = Number.isFinite(Number(lowBalanceWarnXlm)) && lowBalanceWarnXlm !== undefined && lowBalanceWarnXlm !== null
      ? Number(lowBalanceWarnXlm)
      : this.minBalanceXlm;
    this._onAlert = typeof onAlert === 'function' ? onAlert : null;
    this._now = typeof now === 'function' ? now : Date.now;

    const keypairs = Array.isArray(channelSecrets) && channelSecrets.length > 0
      ? channelSecrets.map((secret) => (
        typeof secret === 'string' ? StellarSdk.Keypair.fromSecret(secret) : secret
      ))
      : Array.from({ length: Math.max(1, Number(poolSize) || DEFAULT_POOL_SIZE) }, () => StellarSdk.Keypair.random());

    this._channels = keypairs.map((keypair, index) => ({
      id: `channel-${index}`,
      index,
      keypair,
      publicKey: keypair.publicKey(),
      inUse: false,
      account: null,
      balanceXlm: null,
      sequenceDirty: true,
      replenishingPromise: null,
      submissions: 0,
      replenishments: 0,
      lastUsedAt: null,
      // Lease bookkeeping (#1105). `leaseGeneration` goes up every time the
      // channel is handed out, so a holder whose lease was reclaimed can be
      // told apart from the one that has it now.
      leaseGeneration: 0,
      leasedAt: null,
      leaseExpiresAt: null,
      reclaims: 0,
      lowBalanceAlerted: false,
    }));

    this._waitQueue = [];
    this._baseLockTail = Promise.resolve();
    this._metrics = {
      totalSubmissions: 0,
      totalReplenishments: 0,
      totalProvisions: 0,
      sequenceResyncs: 0,
      leasesReclaimed: 0,
      lowBalanceAlerts: 0,
      starvationAlerts: 0,
      // How long callers waited for a channel. An acquire that found one
      // idle counts as a wait of 0, so the average is over every acquire.
      acquires: 0,
      queuedAcquires: 0,
      acquireTimeouts: 0,
      queueWaitTotalMs: 0,
      queueWaitMaxMs: 0,
      queueWaitLastMs: 0,
    };
    this._reclaimTimer = null;
    // True from the moment a caller has to queue until a channel is idle again,
    // so one burst raises one starvation alert, not one per queued caller.
    this._starved = false;
  }

  /** Logs a structured warning and tells `onAlert`, which must not be able to break the pool. */
  _alert(event, detail) {
    logger.warn(event, detail);
    if (this._onAlert) {
      try {
        this._onAlert({ event, ...detail });
      } catch (_err) {
        // An alert sink that throws is its own problem.
      }
    }
  }

  _recordWait(waitMs) {
    const ms = Math.max(0, Number(waitMs) || 0);
    this._metrics.acquires += 1;
    this._metrics.queueWaitTotalMs += ms;
    this._metrics.queueWaitLastMs = ms;
    if (ms > this._metrics.queueWaitMaxMs) this._metrics.queueWaitMaxMs = ms;
  }

  /** Marks a channel as handed out and starts its lease clock. */
  _lease(channel) {
    const at = this._now();
    channel.inUse = true;
    channel.lastUsedAt = at;
    channel.leaseGeneration += 1;
    channel.leasedAt = at;
    channel.leaseExpiresAt = this.leaseTtlMs > 0 ? at + this.leaseTtlMs : null;
    return this._createLease(channel);
  }

  /**
   * Takes back every lease held longer than `leaseTtlMs` (#1105).
   *
   * A worker that crashes or hangs between `acquire()` and `release()` would
   * otherwise hold its channel for ever, and enough of those empty the pool.
   * A reclaimed channel has its sequence marked dirty, because nobody knows
   * whether the lost holder's transaction reached the ledger: the next user
   * reloads it from Horizon. The lost holder's `release()` becomes a no-op and
   * its lease reports itself expired, so it cannot free or reuse a channel
   * that now belongs to someone else.
   *
   * Runs on every `acquire()` and on a timer while callers are queued. Safe to
   * call by hand.
   *
   * @returns {Array<{ channelId: string, publicKey: string, heldMs: number }>} What was reclaimed.
   */
  reclaimStaleLeases() {
    if (this.leaseTtlMs <= 0) return [];
    const at = this._now();
    const reclaimed = [];
    for (const channel of this._channels) {
      if (!channel.inUse || channel.leaseExpiresAt === null || channel.leaseExpiresAt > at) continue;
      const heldMs = at - channel.leasedAt;
      // Invalidate the lost holder before anyone else can be given the channel.
      channel.leaseGeneration += 1;
      channel.sequenceDirty = true;
      channel.reclaims += 1;
      channel.leasedAt = null;
      channel.leaseExpiresAt = null;
      this._metrics.leasesReclaimed += 1;
      reclaimed.push({ channelId: channel.id, publicKey: channel.publicKey, heldMs });
      this._alert('channel_lease_reclaimed', {
        channelId: channel.id,
        channelPublicKey: channel.publicKey,
        heldMs,
        leaseTtlMs: this.leaseTtlMs,
        queuedRequests: this._waitQueue.length,
      });
      this._releaseChannel(channel);
    }
    return reclaimed;
  }

  /**
   * While callers are queued, wakes up when the oldest lease runs out. Without
   * this a queue behind crashed holders would only be served when some later
   * caller happened to call `acquire()`.
   */
  _scheduleReclaim() {
    if (this._reclaimTimer) {
      clearTimeout(this._reclaimTimer);
      this._reclaimTimer = null;
    }
    if (this.leaseTtlMs <= 0 || this._waitQueue.length === 0) return;
    const expiries = this._channels
      .filter((ch) => ch.inUse && ch.leaseExpiresAt !== null)
      .map((ch) => ch.leaseExpiresAt);
    if (expiries.length === 0) return;
    const delay = Math.max(0, Math.min(...expiries) - this._now());
    this._reclaimTimer = setTimeout(() => {
      this._reclaimTimer = null;
      this.reclaimStaleLeases();
      this._scheduleReclaim();
    }, delay);
    if (typeof this._reclaimTimer.unref === 'function') this._reclaimTimer.unref();
  }

  /** Warns once when a channel's XLM falls to the warning level, and again only after it has recovered. */
  _noteBalance(channel) {
    if (channel.balanceXlm === null || !Number.isFinite(channel.balanceXlm)) return;
    if (channel.balanceXlm < this.lowBalanceWarnXlm) {
      if (channel.lowBalanceAlerted) return;
      channel.lowBalanceAlerted = true;
      this._metrics.lowBalanceAlerts += 1;
      this._alert('channel_low_balance', {
        channelId: channel.id,
        channelPublicKey: channel.publicKey,
        balanceXlm: channel.balanceXlm,
        warnBelowXlm: this.lowBalanceWarnXlm,
        minBalanceXlm: this.minBalanceXlm,
      });
    } else {
      channel.lowBalanceAlerted = false;
    }
  }

  /**
   * Serializes transactions sourced from the base funding account (channel provisioning
   * and reserve replenishments) so they never collide on the base account sequence number.
   */
  async _withBaseAccountLock(fn) {
    const prev = this._baseLockTail;
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    this._baseLockTail = prev.then(() => next, () => next);

    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Acquires an exclusive lease on an idle channel account.
   * Queues callers in FIFO order when all channels are busy.
   */
  async acquire({ timeoutMs = this.acquireTimeoutMs } = {}) {
    // Channels whose holder is gone come back before anyone is made to wait.
    this.reclaimStaleLeases();

    const idle = this._channels.find((ch) => !ch.inUse);
    if (idle) {
      this._starved = false;
      this._recordWait(0);
      return this._lease(idle);
    }

    const queuedAt = this._now();
    this._metrics.queuedAcquires += 1;
    if (!this._starved) {
      this._starved = true;
      this._metrics.starvationAlerts += 1;
      this._alert('channel_pool_starved', {
        totalChannels: this._channels.length,
        queuedRequests: this._waitQueue.length + 1,
        oldestLeaseHeldMs: Math.max(0, ...this._channels.filter((ch) => ch.leasedAt !== null).map((ch) => queuedAt - ch.leasedAt)),
      });
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        settled: false,
        resolve: (channel) => {
          if (waiter.settled) return;
          waiter.settled = true;
          if (waiter.timer) clearTimeout(waiter.timer);
          this._recordWait(this._now() - queuedAt);
          resolve(this._lease(channel));
          this._scheduleReclaim();
        },
        reject: (err) => {
          if (waiter.settled) return;
          waiter.settled = true;
          if (waiter.timer) clearTimeout(waiter.timer);
          this._metrics.acquireTimeouts += 1;
          this._recordWait(this._now() - queuedAt);
          reject(err);
          this._scheduleReclaim();
        },
        timer: null,
      };

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const idx = this._waitQueue.indexOf(waiter);
          if (idx !== -1) this._waitQueue.splice(idx, 1);
          waiter.reject(
            new ChannelPoolTimeoutError(
              `Timed out after ${timeoutMs}ms waiting for an available Stellar channel account (pool size: ${this._channels.length}).`,
            ),
          );
        }, timeoutMs);
      }

      this._waitQueue.push(waiter);
      this._scheduleReclaim();
    });
  }

  _createLease(channel) {
    const generation = channel.leaseGeneration;
    const leasedAt = channel.leasedAt;
    let released = false;
    // Still this holder's: not released, and not reclaimed and handed on.
    const isActive = () => !released && channel.inUse && channel.leaseGeneration === generation;
    return {
      channel,
      isActive,
      /** Throws `ChannelLeaseExpiredError` when the pool has taken this lease back. */
      assertActive: () => {
        if (isActive()) return;
        throw new ChannelLeaseExpiredError(
          `Lease on ${channel.id} is no longer held: it was released or reclaimed after ${this.leaseTtlMs}ms.`,
          { channelId: channel.id, heldMs: leasedAt === null ? null : this._now() - leasedAt },
        );
      },
      markSequenceDirty: () => {
        // A reclaimed lease must not touch a channel someone else now holds.
        if (channel.leaseGeneration === generation) channel.sequenceDirty = true;
      },
      release: () => {
        if (released) return;
        released = true;
        // Reclaimed in the meantime: the channel is idle or someone else's.
        if (channel.leaseGeneration !== generation) return;
        this._releaseChannel(channel);
      },
    };
  }

  _releaseChannel(channel) {
    while (this._waitQueue.length > 0) {
      const nextWaiter = this._waitQueue.shift();
      if (!nextWaiter.settled) {
        // Keep channel.inUse = true and hand off directly to next waiter.
        nextWaiter.resolve(channel);
        return;
      }
    }
    channel.inUse = false;
    channel.leasedAt = null;
    channel.leaseExpiresAt = null;
    this._starved = false;
  }

  /**
   * Provisions a channel account on-chain from the base funding account if it does not exist.
   */
  async provisionChannel(channel) {
    return this._withBaseAccountLock(async () => {
      const baseAccount = await this.server.loadAccount(this.basePublicKey);
      const fee = await this.server.fetchBaseFee();
      const tx = new StellarSdk.TransactionBuilder(baseAccount, {
        fee: String(fee),
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(
          StellarSdk.Operation.createAccount({
            destination: channel.publicKey,
            startingBalance: this.initialFundingXlm.toFixed(7),
          }),
        )
        .setTimeout(30)
        .build();

      tx.sign(this.baseKeypair);
      const response = await this.server.submitTransaction(tx);
      this._metrics.totalProvisions += 1;
      channel.balanceXlm = this.initialFundingXlm;
      channel.sequenceDirty = true;

      logger.info('Provisioned Stellar channel account', {
        channelId: channel.id,
        channelPublicKey: channel.publicKey,
        startingBalance: this.initialFundingXlm,
        txHash: response?.hash,
      });

      return response;
    });
  }

  /**
   * Replenishes a channel account's XLM reserve from the base funding account
   * when its native balance falls below `minBalanceXlm`.
   */
  async replenishChannel(channel, { currentBalanceXlm = channel.balanceXlm } = {}) {
    if (channel.replenishingPromise) {
      return channel.replenishingPromise;
    }

    const current = Number.isFinite(currentBalanceXlm) ? currentBalanceXlm : 0;
    const topUp = Math.max(this.targetBalanceXlm - current, 1.0);

    channel.replenishingPromise = this._withBaseAccountLock(async () => {
      const baseAccount = await this.server.loadAccount(this.basePublicKey);
      const fee = await this.server.fetchBaseFee();
      const tx = new StellarSdk.TransactionBuilder(baseAccount, {
        fee: String(fee),
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(
          StellarSdk.Operation.payment({
            destination: channel.publicKey,
            asset: StellarSdk.Asset.native(),
            amount: topUp.toFixed(7),
          }),
        )
        .setTimeout(30)
        .build();

      tx.sign(this.baseKeypair);
      const response = await this.server.submitTransaction(tx);

      channel.balanceXlm = current + topUp;
      this._noteBalance(channel);
      channel.replenishments += 1;
      this._metrics.totalReplenishments += 1;

      logger.info('Replenished Stellar channel account reserve', {
        channelId: channel.id,
        channelPublicKey: channel.publicKey,
        topUpXlm: topUp.toFixed(7),
        newBalanceXlm: channel.balanceXlm.toFixed(7),
        txHash: response?.hash,
      });

      return {
        replenished: true,
        topUpXlm: topUp,
        newBalanceXlm: channel.balanceXlm,
        txHash: response?.hash,
      };
    }).finally(() => {
      channel.replenishingPromise = null;
    });

    return channel.replenishingPromise;
  }

  /**
   * Ensures a channel's sequence number is loaded and its XLM reserve is above `minBalanceXlm`.
   */
  async _prepareChannel(channel) {
    if (!channel.account || channel.sequenceDirty) {
      let loaded;
      try {
        loaded = await this.server.loadAccount(channel.publicKey);
      } catch (error) {
        if (this.autoProvision && isAccountNotFoundError(error)) {
          await this.provisionChannel(channel);
          loaded = await this.server.loadAccount(channel.publicKey);
        } else {
          throw error;
        }
      }

      const seq = typeof loaded.sequenceNumber === 'function'
        ? loaded.sequenceNumber()
        : String(loaded.sequence);
      channel.account = new StellarSdk.Account(channel.publicKey, seq);
      const nativeBal = extractNativeBalanceXlm(loaded);
      if (nativeBal !== null) {
        channel.balanceXlm = nativeBal;
        this._noteBalance(channel);
      }
      channel.sequenceDirty = false;
    }

    if (channel.balanceXlm !== null && channel.balanceXlm < this.minBalanceXlm) {
      await this.replenishChannel(channel, { currentBalanceXlm: channel.balanceXlm });
    }

    return channel.account;
  }

  /**
   * Executes a custom transaction builder/submission callback with an exclusively leased
   * channel account. Automatically handles sequence preparation and lease release.
   */
  async executeWithChannel(fn, options = {}) {
    if (typeof fn !== 'function') {
      throw new Error('executeWithChannel requires a callback function.');
    }

    const lease = await this.acquire(options);
    try {
      const channelAccount = await this._prepareChannel(lease.channel);
      return await fn({
        channel: lease.channel,
        channelKeypair: lease.channel.keypair,
        channelPublicKey: lease.channel.publicKey,
        channelAccount,
        baseKeypair: this.baseKeypair,
        basePublicKey: this.basePublicKey,
        markSequenceDirty: lease.markSequenceDirty,
      });
    } finally {
      lease.release();
    }
  }

  /**
   * Submits a payment using a dedicated channel account for the outer transaction
   * envelope (independent sequence number & fee) while keeping the base account
   * as the sole source of payment funds.
   */
  async submitPayment({
    destination,
    amount,
    asset = 'XLM',
    memo = null,
    timeoutSeconds = 30,
    feeStroops = null,
    acquireTimeoutMs = this.acquireTimeoutMs,
  }) {
    if (!destination || typeof destination !== 'string') {
      throw new Error('A valid destination address is required.');
    }
    const normalizedAmount = assertValidAmount(amount, typeof asset === 'string' ? asset : 'XLM');
    const stellarAsset = resolveAsset(asset);

    const lease = await this.acquire({ timeoutMs: acquireTimeoutMs });
    const { channel } = lease;

    try {
      let lastError;
      for (let attempt = 0; attempt <= this.maxBadSeqRetries; attempt += 1) {
        const channelAccount = await this._prepareChannel(channel);
        const fee = feeStroops !== null && feeStroops !== undefined
          ? String(feeStroops)
          : String(await this.server.fetchBaseFee());

        // Snapshot current sequence before TransactionBuilder increments channelAccount in place.
        const currentSeq = channelAccount.sequenceNumber();
        const txAccount = new StellarSdk.Account(channel.publicKey, currentSeq);

        const builder = new StellarSdk.TransactionBuilder(txAccount, {
          fee,
          networkPassphrase: this.networkPassphrase,
        }).addOperation(
          StellarSdk.Operation.payment({
            source: this.basePublicKey,
            destination,
            asset: stellarAsset,
            amount: normalizedAmount,
          }),
        );

        if (memo) {
          builder.addMemo(memo);
        }

        const transaction = builder.setTimeout(timeoutSeconds).build();
        // Both channel (transaction source) and base account (payment operation source) sign.
        transaction.sign(channel.keypair, this.baseKeypair);

        // Preparing the channel can wait on Horizon and on the base account. If
        // that outlasted the lease, the channel may already be someone else's,
        // and submitting now would race them on its sequence number.
        lease.assertActive();

        try {
          const response = await this.server.submitTransaction(transaction);

          // Advance cached sequence to match the submitted transaction.
          channel.account = new StellarSdk.Account(channel.publicKey, txAccount.sequenceNumber());
          channel.submissions += 1;
          this._metrics.totalSubmissions += 1;

          // Update local XLM balance estimate and auto-replenish if low.
          if (channel.balanceXlm !== null) {
            channel.balanceXlm = Math.max(0, channel.balanceXlm - Number(fee) / STROOPS_PER_XLM);
            this._noteBalance(channel);
            if (channel.balanceXlm < this.minBalanceXlm) {
              await this.replenishChannel(channel, { currentBalanceXlm: channel.balanceXlm });
            }
          }

          return {
            txHash: response?.hash || transaction.hash().toString('hex'),
            channelId: channel.id,
            channelPublicKey: channel.publicKey,
            basePublicKey: this.basePublicKey,
            sequenceNumber: transaction.sequence,
            feeStroops: fee,
            response,
          };
        } catch (error) {
          lastError = error;
          if (isBadSequenceError(error) && attempt < this.maxBadSeqRetries) {
            channel.sequenceDirty = true;
            this._metrics.sequenceResyncs += 1;
            logger.warn('Channel account encountered tx_bad_seq; resyncing sequence and retrying', {
              channelId: channel.id,
              channelPublicKey: channel.publicKey,
              attempt: attempt + 1,
            });
            continue;
          }
          // For any uncertain or terminal failure, mark sequence dirty so the next caller reloads.
          lease.markSequenceDirty();
          throw error;
        }
      }

      throw lastError;
    } finally {
      lease.release();
    }
  }

  /**
   * Scans all idle channels on Horizon and replenishes any whose native XLM reserve
   * has fallen below `minBalanceXlm`.
   */
  async checkAndReplenishAll() {
    const results = [];
    for (const channel of this._channels) {
      if (channel.inUse) continue;
      try {
        const loaded = await this.server.loadAccount(channel.publicKey);
        const bal = extractNativeBalanceXlm(loaded);
        if (bal !== null) {
          channel.balanceXlm = bal;
          this._noteBalance(channel);
          if (bal < this.minBalanceXlm) {
            const res = await this.replenishChannel(channel, { currentBalanceXlm: bal });
            results.push({ channelId: channel.id, publicKey: channel.publicKey, ...res });
          }
        }
      } catch (error) {
        if (this.autoProvision && isAccountNotFoundError(error)) {
          await this.provisionChannel(channel);
          results.push({ channelId: channel.id, publicKey: channel.publicKey, provisioned: true });
        } else {
          logger.warn('Failed to inspect channel balance during health sweep', {
            channelId: channel.id,
            error: error.message,
          });
        }
      }
    }
    return results;
  }

  getStats() {
    const inUseChannels = this._channels.filter((ch) => ch.inUse).length;
    return {
      basePublicKey: this.basePublicKey,
      totalChannels: this._channels.length,
      inUseChannels,
      availableChannels: this._channels.length - inUseChannels,
      queuedRequests: this._waitQueue.length,
      minBalanceXlm: this.minBalanceXlm,
      targetBalanceXlm: this.targetBalanceXlm,
      leaseTtlMs: this.leaseTtlMs,
      lowBalanceWarnXlm: this.lowBalanceWarnXlm,
      ...this._metrics,
      queueWaitAvgMs: this._metrics.acquires > 0 ? this._metrics.queueWaitTotalMs / this._metrics.acquires : 0,
      lowBalanceChannels: this._channels.filter((ch) => ch.lowBalanceAlerted).length,
      channels: this._channels.map((ch) => ({
        id: ch.id,
        publicKey: ch.publicKey,
        inUse: ch.inUse,
        balanceXlm: ch.balanceXlm,
        submissions: ch.submissions,
        replenishments: ch.replenishments,
        reclaims: ch.reclaims,
        lowBalance: ch.lowBalanceAlerted,
        leaseHeldMs: ch.inUse && ch.leasedAt !== null ? this._now() - ch.leasedAt : null,
      })),
    };
  }

  /** Stops the reclaim timer. For shutdown and tests; the pool keeps working after it. */
  dispose() {
    if (this._reclaimTimer) {
      clearTimeout(this._reclaimTimer);
      this._reclaimTimer = null;
    }
  }
}

const createChannelAccountPool = (options = {}) => new ChannelAccountPool(options);

module.exports = {
  ChannelAccountPool,
  ChannelPoolTimeoutError,
  ChannelPoolExhaustedError,
  ChannelLeaseExpiredError,
  createChannelAccountPool,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_POOL_SIZE,
  DEFAULT_MIN_BALANCE_XLM,
  DEFAULT_TARGET_BALANCE_XLM,
};
