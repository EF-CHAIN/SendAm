const { test } = require('node:test');
const assert = require('node:assert/strict');
const StellarSdk = require('@stellar/stellar-sdk');

const {
  ChannelAccountPool,
  ChannelPoolTimeoutError,
} = require('../src/wallet/channelAccountPool');

const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;

/**
 * Stateful in-memory Horizon simulator that strictly validates Stellar sequence numbers
 * per transaction source account and throws `tx_bad_seq` on any collision.
 */
const createStatefulHorizonMock = ({ basePublicKey, initialChannelBalances = {}, delayMs = 5 } = {}) => {
  const accounts = new Map();
  accounts.set(basePublicKey, { sequence: 1000n, balance: 100000 });

  const submittedTxs = [];
  const replenishments = [];
  const provisions = [];
  let badSeqCollisions = 0;

  const ensureAccount = (pubKey, balance = 5.0) => {
    if (!accounts.has(pubKey)) {
      accounts.set(pubKey, { sequence: 100n, balance });
    }
    return accounts.get(pubKey);
  };

  for (const [pubKey, bal] of Object.entries(initialChannelBalances)) {
    accounts.set(pubKey, { sequence: 100n, balance: bal });
  }

  const server = {
    loadAccount: async (publicKey) => {
      const state = accounts.get(publicKey);
      if (!state) {
        const err = new Error('Account not found');
        err.response = { status: 404 };
        throw err;
      }
      const acc = new StellarSdk.Account(publicKey, state.sequence.toString());
      acc.balances = [{ asset_type: 'native', balance: state.balance.toFixed(7) }];
      return acc;
    },
    fetchBaseFee: async () => '100',
    submitTransaction: async (tx) => {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }

      const source = tx.source;
      const state = accounts.get(source);
      if (!state) {
        throw new Error(`Source account ${source} does not exist`);
      }

      const txSeq = BigInt(tx.sequence);
      const expectedSeq = state.sequence + 1n;
      if (txSeq !== expectedSeq) {
        badSeqCollisions += 1;
        const err = new Error('Transaction failed: tx_bad_seq');
        err.response = {
          status: 400,
          data: {
            extras: {
              result_codes: { transaction: 'tx_bad_seq' },
            },
          },
        };
        throw err;
      }

      // Advance sequence atomically and deduct fee.
      state.sequence = txSeq;
      state.balance = Math.max(0, state.balance - Number(tx.fee) / 1e7);

      for (const op of tx.operations) {
        if (op.type === 'createAccount') {
          ensureAccount(op.destination, Number(op.startingBalance));
          provisions.push({ destination: op.destination, amount: Number(op.startingBalance) });
        } else if (op.type === 'payment' && source === basePublicKey) {
          const target = accounts.get(op.destination);
          if (target) {
            target.balance += Number(op.amount);
            replenishments.push({ destination: op.destination, amount: Number(op.amount) });
          }
        }
      }

      submittedTxs.push(tx);
      return {
        hash: tx.hash().toString('hex'),
        successful: true,
        ledger: 50000 + submittedTxs.length,
      };
    },
  };

  return {
    server,
    accounts,
    submittedTxs,
    replenishments,
    provisions,
    getBadSeqCollisions: () => badSeqCollisions,
  };
};

test('supports 50 concurrent payment submissions without sequence number collisions', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const channelKeypairs = Array.from({ length: 50 }, () => StellarSdk.Keypair.random());
  const initialChannelBalances = Object.fromEntries(
    channelKeypairs.map((kp) => [kp.publicKey(), 5.0]),
  );

  const horizon = createStatefulHorizonMock({
    basePublicKey: baseKeypair.publicKey(),
    initialChannelBalances,
    delayMs: 5,
  });

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: channelKeypairs.map((kp) => kp.secret()),
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
    minBalanceXlm: 2.0,
    targetBalanceXlm: 5.0,
  });

  const destination = StellarSdk.Keypair.random().publicKey();

  // Fire 50 concurrent payments simultaneously.
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, idx) => pool.submitPayment({
      destination,
      amount: (idx + 1).toFixed(2),
      asset: 'XLM',
    })),
  );

  assert.equal(results.length, 50);
  assert.equal(horizon.getBadSeqCollisions(), 0);

  // Every concurrent submission used a distinct channel account.
  const usedChannels = new Set(results.map((r) => r.channelPublicKey));
  assert.equal(usedChannels.size, 50);

  // Verify base account is the sole source of funds on every payment operation,
  // while the outer transaction source is the channel account.
  for (const tx of horizon.submittedTxs) {
    assert.notEqual(tx.source, baseKeypair.publicKey());
    assert.equal(tx.operations.length, 1);
    assert.equal(tx.operations[0].type, 'payment');
    assert.equal(tx.operations[0].source, baseKeypair.publicKey());
    assert.equal(tx.signatures.length, 2);
  }

  const stats = pool.getStats();
  assert.equal(stats.totalSubmissions, 50);
  assert.equal(stats.inUseChannels, 0);
  assert.equal(stats.availableChannels, 50);
});

test('queues overflow concurrent submissions cleanly beyond pool size without collisions', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const channelKeypairs = Array.from({ length: 10 }, () => StellarSdk.Keypair.random());
  const initialChannelBalances = Object.fromEntries(
    channelKeypairs.map((kp) => [kp.publicKey(), 5.0]),
  );

  const horizon = createStatefulHorizonMock({
    basePublicKey: baseKeypair.publicKey(),
    initialChannelBalances,
    delayMs: 2,
  });

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: channelKeypairs.map((kp) => kp.secret()),
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
  });

  const destination = StellarSdk.Keypair.random().publicKey();
  const results = await Promise.all(
    Array.from({ length: 50 }, () => pool.submitPayment({
      destination,
      amount: '1.00',
      asset: 'XLM',
    })),
  );

  assert.equal(results.length, 50);
  assert.equal(horizon.getBadSeqCollisions(), 0);
  assert.equal(pool.getStats().totalSubmissions, 50);
  assert.equal(pool.getStats().queuedRequests, 0);
});

test('auto-replenishes channel reserves from base account when balance drops below threshold', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const channelKeypair = StellarSdk.Keypair.random();

  const horizon = createStatefulHorizonMock({
    basePublicKey: baseKeypair.publicKey(),
    initialChannelBalances: {
      [channelKeypair.publicKey()]: 1.2, // Below minBalanceXlm (2.0)
    },
    delayMs: 0,
  });

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: [channelKeypair.secret()],
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
    minBalanceXlm: 2.0,
    targetBalanceXlm: 5.0,
  });

  const destination = StellarSdk.Keypair.random().publicKey();
  await pool.submitPayment({ destination, amount: '5.00', asset: 'XLM' });

  assert.equal(horizon.replenishments.length, 1);
  assert.equal(horizon.replenishments[0].destination, channelKeypair.publicKey());
  assert.ok(horizon.replenishments[0].amount >= 3.79);
  assert.equal(pool.getStats().totalReplenishments, 1);
  assert.ok(horizon.accounts.get(channelKeypair.publicKey()).balance >= 4.9);
});

test('auto-provisions uncreated channel accounts on first use', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const channelKeypair = StellarSdk.Keypair.random();

  // Channel account is NOT in initialChannelBalances (simulates 404 on Horizon).
  const horizon = createStatefulHorizonMock({
    basePublicKey: baseKeypair.publicKey(),
    initialChannelBalances: {},
    delayMs: 0,
  });

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: [channelKeypair.secret()],
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
    initialFundingXlm: 5.0,
    autoProvision: true,
  });

  const destination = StellarSdk.Keypair.random().publicKey();
  const result = await pool.submitPayment({ destination, amount: '2.00', asset: 'XLM' });

  assert.equal(horizon.provisions.length, 1);
  assert.equal(horizon.provisions[0].destination, channelKeypair.publicKey());
  assert.equal(result.channelPublicKey, channelKeypair.publicKey());
  assert.equal(pool.getStats().totalProvisions, 1);
});

test('recovers automatically from external tx_bad_seq by resyncing channel sequence', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const channelKeypair = StellarSdk.Keypair.random();

  const horizon = createStatefulHorizonMock({
    basePublicKey: baseKeypair.publicKey(),
    initialChannelBalances: { [channelKeypair.publicKey()]: 5.0 },
    delayMs: 0,
  });

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: [channelKeypair.secret()],
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
  });

  const destination = StellarSdk.Keypair.random().publicKey();
  await pool.submitPayment({ destination, amount: '1.00', asset: 'XLM' });

  // Simulate an external transaction bumping the channel's on-chain sequence unexpectedly.
  horizon.accounts.get(channelKeypair.publicKey()).sequence += 5n;

  const second = await pool.submitPayment({ destination, amount: '1.00', asset: 'XLM' });
  assert.ok(second.txHash);
  assert.equal(pool.getStats().sequenceResyncs, 1);
});

test('throws ChannelPoolTimeoutError when all channels remain busy past acquireTimeoutMs', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const channelKeypair = StellarSdk.Keypair.random();

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: [channelKeypair.secret()],
    networkPassphrase: NETWORK_PASSPHRASE,
    acquireTimeoutMs: 40,
  });

  const lease = await pool.acquire();
  try {
    await assert.rejects(
      pool.acquire({ timeoutMs: 30 }),
      (err) => err instanceof ChannelPoolTimeoutError && err.code === 'CHANNEL_POOL_TIMEOUT',
    );
  } finally {
    lease.release();
  }
});

test('checkAndReplenishAll tops up low-balance idle channels', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const ch1 = StellarSdk.Keypair.random();
  const ch2 = StellarSdk.Keypair.random();

  const horizon = createStatefulHorizonMock({
    basePublicKey: baseKeypair.publicKey(),
    initialChannelBalances: {
      [ch1.publicKey()]: 1.1,
      [ch2.publicKey()]: 4.8,
    },
    delayMs: 0,
  });

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: [ch1.secret(), ch2.secret()],
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
    minBalanceXlm: 2.0,
    targetBalanceXlm: 5.0,
  });

  const swept = await pool.checkAndReplenishAll();
  assert.equal(swept.length, 1);
  assert.equal(swept[0].publicKey, ch1.publicKey());
  assert.equal(swept[0].replenished, true);
  assert.equal(horizon.replenishments.length, 1);
});

// --- #1105: lease TTL reclamation, queue wait metrics, starvation and low-balance alerts ---

const { ChannelLeaseExpiredError, DEFAULT_LEASE_TTL_MS } = require('../src/wallet/channelAccountPool');

const fakeClock = (start = 1_000_000) => {
  const c = { t: start, now: () => c.t, advance: (ms) => { c.t += ms; } };
  return c;
};

/** A pool over the stateful Horizon mock, with an injected clock and a list of the alerts it raised. */
const poolWith = ({ channels = 1, leaseTtlMs = 1000, balances = null, ...options } = {}) => {
  const baseKeypair = StellarSdk.Keypair.random();
  const keypairs = Array.from({ length: channels }, () => StellarSdk.Keypair.random());
  const initialChannelBalances = {};
  keypairs.forEach((kp, i) => { initialChannelBalances[kp.publicKey()] = balances ? balances[i] : 5.0; });
  const horizon = createStatefulHorizonMock({ basePublicKey: baseKeypair.publicKey(), initialChannelBalances, delayMs: 0 });
  const time = fakeClock();
  const alerts = [];
  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: keypairs.map((kp) => kp.secret()),
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
    leaseTtlMs,
    now: time.now,
    onAlert: (alert) => alerts.push(alert),
    ...options,
  });
  return { pool, horizon, time, alerts, keypairs, baseKeypair, events: () => alerts.map((a) => a.event) };
};

const destination = () => StellarSdk.Keypair.random().publicKey();

test('a lease held past its TTL is reclaimed and the channel goes to the next caller', async () => {
  const { pool, time, alerts } = poolWith({ leaseTtlMs: 1000 });

  // A worker takes the only channel and never gives it back.
  const lost = await pool.acquire();
  assert.equal(pool.getStats().availableChannels, 0);

  // One millisecond short of the TTL nothing is reclaimed.
  time.advance(999);
  assert.deepEqual(pool.reclaimStaleLeases(), []);
  assert.equal(pool.getStats().inUseChannels, 1);

  time.advance(1);
  const next = await pool.acquire({ timeoutMs: 50 });
  assert.equal(next.channel, lost.channel);
  assert.equal(pool.getStats().leasesReclaimed, 1);
  assert.equal(pool.getStats().channels[0].reclaims, 1);
  assert.deepEqual(alerts.filter((a) => a.event === 'channel_lease_reclaimed'), [{
    event: 'channel_lease_reclaimed',
    channelId: 'channel-0',
    channelPublicKey: lost.channel.publicKey,
    heldMs: 1000,
    leaseTtlMs: 1000,
    queuedRequests: 0,
  }]);
  next.release();
  pool.dispose();
});

test('a reclaimed holder cannot free or dirty the channel its successor now holds', async () => {
  const { pool, time } = poolWith({ leaseTtlMs: 1000 });
  const lost = await pool.acquire();
  time.advance(1000);
  const current = await pool.acquire();
  current.channel.sequenceDirty = false;

  assert.equal(lost.isActive(), false);
  assert.equal(current.isActive(), true);
  assert.throws(
    () => lost.assertActive(),
    (err) => err instanceof ChannelLeaseExpiredError && err.code === 'CHANNEL_LEASE_EXPIRED' && err.channelId === 'channel-0',
  );

  // The crashed worker wakes up late and tidies after itself.
  lost.markSequenceDirty();
  lost.release();
  lost.release();

  assert.equal(current.channel.sequenceDirty, false);
  assert.equal(pool.getStats().inUseChannels, 1, 'the successor still holds the channel');
  assert.equal(current.isActive(), true);

  current.release();
  assert.equal(pool.getStats().inUseChannels, 0);
  assert.equal(current.isActive(), false);
  pool.dispose();
});

test('a reclaimed channel reloads its sequence, so a transaction the lost worker did land is not replayed', async () => {
  const { pool, horizon, time, keypairs } = poolWith({ leaseTtlMs: 1000 });

  // The worker prepares the channel, submits, and dies before recording the result.
  const lost = await pool.acquire();
  await pool._prepareChannel(lost.channel);
  horizon.accounts.get(keypairs[0].publicKey()).sequence += 1n; // its transaction reached the ledger
  assert.equal(lost.channel.sequenceDirty, false);

  time.advance(1000);
  const result = await pool.submitPayment({ destination: destination(), amount: '1', acquireTimeoutMs: 50 });

  assert.equal(result.channelId, 'channel-0');
  assert.equal(horizon.getBadSeqCollisions(), 0, 'the sequence was reloaded before the next submission');
  assert.equal(pool.getStats().sequenceResyncs, 0);
  pool.dispose();
});

test('queued callers are served by the reclaim timer, with no other activity to wake them', async () => {
  // Real time here: the point is that nothing else calls acquire().
  const baseKeypair = StellarSdk.Keypair.random();
  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: [StellarSdk.Keypair.random().secret()],
    networkPassphrase: NETWORK_PASSPHRASE,
    leaseTtlMs: 40,
  });

  await pool.acquire(); // never released
  const started = Date.now();
  const lease = await pool.acquire({ timeoutMs: 2000 });
  const waited = Date.now() - started;

  assert.ok(waited >= 30, `reclaimed after the TTL, not before (waited ${waited}ms)`);
  assert.ok(waited < 1500, `reclaimed by the timer, not by the acquire timeout (waited ${waited}ms)`);
  assert.equal(pool.getStats().leasesReclaimed, 1);
  lease.release();
  pool.dispose();
});

test('crash reclaim under load: every channel lost mid-submission comes back and the backlog drains', async () => {
  const { pool, horizon, time } = poolWith({ channels: 5, leaseTtlMs: 1000 });

  // Five workers each take a channel and crash.
  const lost = await Promise.all(Array.from({ length: 5 }, () => pool.acquire()));
  assert.equal(pool.getStats().availableChannels, 0);

  // Twenty payments arrive behind them.
  const payments = Array.from({ length: 20 }, () => pool.submitPayment({
    destination: destination(), amount: '1', acquireTimeoutMs: 5000,
  }));
  assert.equal(pool.getStats().queuedRequests, 20);

  time.advance(1000);
  assert.equal(pool.reclaimStaleLeases().length, 5);
  const results = await Promise.all(payments);

  assert.equal(results.length, 20);
  assert.equal(new Set(results.map((r) => r.txHash)).size, 20);
  assert.equal(horizon.getBadSeqCollisions(), 0);
  const stats = pool.getStats();
  assert.equal(stats.leasesReclaimed, 5);
  assert.equal(stats.inUseChannels, 0);
  assert.equal(stats.queuedRequests, 0);
  assert.equal(stats.totalSubmissions, 20);
  // The lost workers' late releases change nothing.
  lost.forEach((l) => l.release());
  assert.equal(pool.getStats().inUseChannels, 0);
  pool.dispose();
});

test('concurrency: 200 payments over 10 channels never share a channel or collide on a sequence', async () => {
  const baseKeypair = StellarSdk.Keypair.random();
  const keypairs = Array.from({ length: 10 }, () => StellarSdk.Keypair.random());
  const initialChannelBalances = Object.fromEntries(keypairs.map((kp) => [kp.publicKey(), 5.0]));
  const horizon = createStatefulHorizonMock({ basePublicKey: baseKeypair.publicKey(), initialChannelBalances, delayMs: 1 });

  // Count how many submissions each channel has in flight at once.
  const inFlight = new Map();
  let maxPerChannel = 0;
  const submit = horizon.server.submitTransaction;
  horizon.server.submitTransaction = async (tx) => {
    const n = (inFlight.get(tx.source) || 0) + 1;
    inFlight.set(tx.source, n);
    if (tx.source !== baseKeypair.publicKey()) maxPerChannel = Math.max(maxPerChannel, n);
    try {
      return await submit(tx);
    } finally {
      inFlight.set(tx.source, inFlight.get(tx.source) - 1);
    }
  };

  const pool = new ChannelAccountPool({
    baseKeypair,
    channelSecrets: keypairs.map((kp) => kp.secret()),
    server: horizon.server,
    networkPassphrase: NETWORK_PASSPHRASE,
    leaseTtlMs: 60_000,
  });

  const results = await Promise.all(Array.from({ length: 200 }, () => pool.submitPayment({
    destination: destination(), amount: '1', acquireTimeoutMs: 20_000,
  })));

  assert.equal(results.length, 200);
  assert.equal(maxPerChannel, 1, 'a channel is never used by two submissions at once');
  assert.equal(horizon.getBadSeqCollisions(), 0);
  const stats = pool.getStats();
  assert.equal(stats.leasesReclaimed, 0, 'a healthy burst reclaims nothing');
  assert.equal(stats.totalSubmissions, 200);
  assert.equal(stats.acquires, 200);
  assert.equal(stats.queuedAcquires, 190);
  assert.equal(stats.inUseChannels, 0);
  pool.dispose();
});

test('a lease that expires while its payment is still being prepared is not submitted', async () => {
  const { pool, horizon, time } = poolWith({ leaseTtlMs: 1000 });
  // Horizon is slow to load the channel: slower than the lease lasts.
  const load = horizon.server.loadAccount;
  horizon.server.loadAccount = async (publicKey) => {
    const account = await load(publicKey);
    time.advance(1500);
    pool.reclaimStaleLeases();
    return account;
  };

  await assert.rejects(
    pool.submitPayment({ destination: destination(), amount: '1' }),
    (err) => err instanceof ChannelLeaseExpiredError && err.isChannelLeaseExpired === true,
  );
  assert.equal(horizon.submittedTxs.length, 0, 'nothing was submitted with a channel the pool had taken back');
  assert.equal(pool.getStats().inUseChannels, 0);
  pool.dispose();
});

test('leaseTtlMs of 0 turns reclamation off', async () => {
  const { pool, time } = poolWith({ leaseTtlMs: 0 });
  const lease = await pool.acquire();
  time.advance(10 * 24 * 60 * 60 * 1000);
  assert.deepEqual(pool.reclaimStaleLeases(), []);
  await assert.rejects(pool.acquire({ timeoutMs: 20 }), ChannelPoolTimeoutError);
  assert.equal(lease.isActive(), true);
  assert.equal(pool.getStats().leaseTtlMs, 0);
  lease.release();
  pool.dispose();
});

test('the default lease TTL is longer than a payment can take', () => {
  const pool = new ChannelAccountPool({ baseKeypair: StellarSdk.Keypair.random(), poolSize: 1, networkPassphrase: NETWORK_PASSPHRASE });
  assert.equal(DEFAULT_LEASE_TTL_MS, 120_000);
  assert.equal(pool.getStats().leaseTtlMs, 120_000);
  // Longer than the 15 s acquire timeout and the 30 s transaction timeout together.
  assert.ok(DEFAULT_LEASE_TTL_MS > 15_000 + 30_000);
});

test('queue wait metrics: immediate acquires count as zero, queued ones as the time they waited', async () => {
  const { pool, time } = poolWith({ channels: 1, leaseTtlMs: 60_000 });

  const first = await pool.acquire();
  let stats = pool.getStats();
  assert.deepEqual(
    [stats.acquires, stats.queuedAcquires, stats.queueWaitTotalMs, stats.queueWaitMaxMs, stats.queueWaitAvgMs],
    [1, 0, 0, 0, 0],
  );

  const second = pool.acquire({ timeoutMs: 10_000 });
  time.advance(300);
  first.release();
  const secondLease = await second;

  const third = pool.acquire({ timeoutMs: 10_000 });
  time.advance(100);
  secondLease.release();
  (await third).release();

  stats = pool.getStats();
  assert.equal(stats.acquires, 3);
  assert.equal(stats.queuedAcquires, 2);
  assert.equal(stats.queueWaitTotalMs, 400);
  assert.equal(stats.queueWaitMaxMs, 300);
  assert.equal(stats.queueWaitLastMs, 100);
  assert.equal(stats.queueWaitAvgMs, 400 / 3);
  assert.equal(stats.acquireTimeouts, 0);
  pool.dispose();
});

test('queue wait metrics: a caller that times out is counted, with the time it waited', async () => {
  const { pool } = poolWith({ channels: 1, leaseTtlMs: 60_000 });
  const lease = await pool.acquire();
  await assert.rejects(pool.acquire({ timeoutMs: 20 }), ChannelPoolTimeoutError);
  const stats = pool.getStats();
  assert.equal(stats.acquireTimeouts, 1);
  assert.equal(stats.acquires, 2);
  assert.equal(stats.queuedRequests, 0);
  lease.release();
  pool.dispose();
});

test('starvation alert: raised once when callers start to queue, and again only after the pool has had a free channel', async () => {
  const { pool, time, alerts, events } = poolWith({ channels: 2, leaseTtlMs: 60_000 });

  const a = await pool.acquire();
  const b = await pool.acquire();
  assert.deepEqual(events(), [], 'a full pool with nobody waiting is not starvation');

  time.advance(250);
  const w1 = pool.acquire({ timeoutMs: 10_000 });
  const w2 = pool.acquire({ timeoutMs: 10_000 });
  const w3 = pool.acquire({ timeoutMs: 10_000 });
  assert.deepEqual(events(), ['channel_pool_starved']);
  assert.deepEqual(alerts[0], {
    event: 'channel_pool_starved',
    totalChannels: 2,
    queuedRequests: 1,
    oldestLeaseHeldMs: 250,
  });

  // Hand-offs to waiters do not end the episode: no channel has been idle.
  a.release();
  b.release();
  const l1 = await w1;
  const l2 = await w2;
  l1.release();
  const l3 = await w3;
  assert.deepEqual(events(), ['channel_pool_starved']);

  // The pool drains, then starves again: a second alert.
  l2.release();
  l3.release();
  assert.equal(pool.getStats().availableChannels, 2);
  const c = await pool.acquire();
  const d = await pool.acquire();
  const w4 = pool.acquire({ timeoutMs: 10_000 });
  assert.deepEqual(events(), ['channel_pool_starved', 'channel_pool_starved']);
  assert.equal(pool.getStats().starvationAlerts, 2);
  c.release();
  d.release();
  (await w4).release();
  pool.dispose();
});

test('low balance alert: one warning per channel when its XLM falls below the threshold', async () => {
  const { pool, alerts, keypairs } = poolWith({
    channels: 2,
    balances: [1.4, 4.8],
    minBalanceXlm: 2.0,
    targetBalanceXlm: 5.0,
  });

  await pool.checkAndReplenishAll();

  const low = alerts.filter((a) => a.event === 'channel_low_balance');
  assert.deepEqual(low, [{
    event: 'channel_low_balance',
    channelId: 'channel-0',
    channelPublicKey: keypairs[0].publicKey(),
    balanceXlm: 1.4,
    warnBelowXlm: 2.0,
    minBalanceXlm: 2.0,
  }]);
  // The sweep replenished it, so it is no longer flagged.
  const stats = pool.getStats();
  assert.equal(stats.lowBalanceAlerts, 1);
  assert.equal(stats.lowBalanceChannels, 0);
  assert.equal(stats.channels[0].lowBalance, false);
  pool.dispose();
});

test('low balance alert: not repeated while the channel stays low, and raised again after it recovers and drops', async () => {
  const { pool, horizon, alerts, keypairs } = poolWith({ channels: 1, balances: [1.0], minBalanceXlm: 2.0 });
  // The base account cannot top it up, so the channel stays low.
  const submit = horizon.server.submitTransaction;
  horizon.server.submitTransaction = async () => { throw new Error('base account underfunded'); };

  await pool.checkAndReplenishAll();
  await pool.checkAndReplenishAll();
  await pool.checkAndReplenishAll();
  const lowCount = () => alerts.filter((a) => a.event === 'channel_low_balance').length;
  assert.equal(lowCount(), 1);
  assert.equal(pool.getStats().lowBalanceChannels, 1);
  assert.equal(pool.getStats().channels[0].lowBalance, true);

  // Funding comes back; the channel recovers; later it runs low again.
  horizon.server.submitTransaction = submit;
  await pool.checkAndReplenishAll();
  assert.equal(pool.getStats().lowBalanceChannels, 0);
  horizon.accounts.get(keypairs[0].publicKey()).balance = 0.5;
  await pool.checkAndReplenishAll();
  assert.equal(lowCount(), 2);
  pool.dispose();
});

test('low balance alert: lowBalanceWarnXlm warns earlier than the replenish threshold', async () => {
  const { pool, horizon, alerts } = poolWith({
    channels: 1,
    balances: [2.5],
    minBalanceXlm: 2.0,
    lowBalanceWarnXlm: 3.0,
  });
  await pool.checkAndReplenishAll();
  assert.equal(alerts.filter((a) => a.event === 'channel_low_balance').length, 1);
  assert.equal(alerts[0].warnBelowXlm, 3.0);
  // Above the replenish threshold: warned about, not topped up.
  assert.equal(horizon.replenishments.length, 0);
  assert.equal(pool.getStats().lowBalanceWarnXlm, 3.0);
  pool.dispose();
});

test('an alert sink that throws does not break the pool', async () => {
  const { pool, time } = poolWith({ leaseTtlMs: 1000, onAlert: () => { throw new Error('pager is down'); } });
  await pool.acquire();
  time.advance(1000);
  const lease = await pool.acquire({ timeoutMs: 50 });
  assert.equal(pool.getStats().leasesReclaimed, 1);
  lease.release();
  pool.dispose();
});

test('getStats reports how long each leased channel has been held', async () => {
  const { pool, time } = poolWith({ channels: 2, leaseTtlMs: 60_000 });
  const lease = await pool.acquire();
  time.advance(750);
  const [held, idle] = pool.getStats().channels;
  assert.equal(held.leaseHeldMs, 750);
  assert.equal(idle.leaseHeldMs, null);
  lease.release();
  assert.equal(pool.getStats().channels[0].leaseHeldMs, null);
  pool.dispose();
});
