const { test } = require('node:test');
const assert = require('node:assert/strict');
const StellarSdk = require('@stellar/stellar-sdk');

const {
  FeeBumpManager,
  FeeBumpExhaustedError,
  FeeBumpCapExceededError,
  buildFeeBumpEnvelope,
  computeBoostedFee,
  unwrapInnerTransaction,
} = require('../src/wallet/feeBump');

const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;

const buildSignedPaymentTx = ({ fee = '100', seq = '100' } = {}) => {
  const sourceKeypair = StellarSdk.Keypair.random();
  const destination = StellarSdk.Keypair.random().publicKey();
  const account = new StellarSdk.Account(sourceKeypair.publicKey(), seq);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      StellarSdk.Operation.payment({
        destination,
        asset: StellarSdk.Asset.native(),
        amount: '10.0000000',
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(sourceKeypair);
  return { tx, sourceKeypair, destination };
};

test('buildFeeBumpEnvelope wraps inner transaction in SEP-0015 FeeBumpTransaction and unwraps nested fee bumps', () => {
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const feeSource = StellarSdk.Keypair.random();

  const bump1 = buildFeeBumpEnvelope({
    innerTransaction: tx,
    feeSourceKeypair: feeSource,
    maxFeeStroops: 500,
    networkPassphrase: NETWORK_PASSPHRASE,
  });

  assert.ok(bump1 instanceof StellarSdk.FeeBumpTransaction);
  assert.equal(bump1.feeSource, feeSource.publicKey());
  assert.equal(bump1.fee, '500');
  assert.equal(bump1.innerTransaction.hash().toString('hex'), tx.hash().toString('hex'));
  assert.equal(bump1.signatures.length, 1);

  // Passing a FeeBumpTransaction unwraps to the original inner tx (no invalid nesting).
  const bump2 = buildFeeBumpEnvelope({
    innerTransaction: bump1,
    feeSourceKeypair: feeSource,
    maxFeeStroops: 1200,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  assert.equal(unwrapInnerTransaction(bump2).hash().toString('hex'), tx.hash().toString('hex'));
  assert.equal(bump2.fee, '1200');
});

test('submitWithFeeBump returns immediately when initial transaction confirms without congestion', async () => {
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const feeSource = StellarSdk.Keypair.random();
  const innerHash = tx.hash().toString('hex');

  const manager = new FeeBumpManager({
    networkPassphrase: NETWORK_PASSPHRASE,
    server: {
      submitTransaction: async () => ({ hash: innerHash, ledger: 1001, successful: true }),
    },
  });

  const result = await manager.submitWithFeeBump({
    transaction: tx,
    feeSourceKeypair: feeSource,
  });

  assert.equal(result.status, 'confirmed');
  assert.equal(result.txHash, innerHash);
  assert.equal(result.bumpCount, 0);
  assert.equal(result.finalFeeStroops, 100);
});

test('automatically rebroadcasts stalled transaction with boosted SEP-0015 fee after 3 ledgers', async () => {
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const feeSource = StellarSdk.Keypair.random();
  const innerHash = tx.hash().toString('hex');

  let currentLedger = 5000;
  const submittedEnvelopes = [];
  const bumpEvents = [];

  const mockServer = {
    feeStats: async () => ({
      last_ledger_base_fee: '300',
      fee_charged: { p90: '400' },
      max_fee: { p80: '500' },
    }),
    ledgers: () => ({
      order: () => ({
        limit: () => ({
          call: async () => ({ records: [{ sequence: currentLedger }] }),
        }),
      }),
    }),
    transactions: () => ({
      transaction: () => ({
        call: async () => {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        },
      }),
    }),
    submitTransaction: async (envelope) => {
      submittedEnvelopes.push(envelope);
      if (submittedEnvelopes.length === 1) {
        // Initial submission times out (504) during congestion.
        const err = new Error('Gateway Timeout 504');
        err.response = { status: 504 };
        throw err;
      }
      // Second submission (SEP-0015 FeeBumpTransaction) confirms on-chain!
      return {
        hash: envelope.hash().toString('hex'),
        ledger: currentLedger + 1,
        successful: true,
      };
    },
  };

  const manager = new FeeBumpManager({
    server: mockServer,
    networkPassphrase: NETWORK_PASSPHRASE,
    stalledLedgerThreshold: 3,
    pollIntervalMs: 1,
    sleep: async () => {
      // Simulate 1 ledger closing per poll interval.
      currentLedger += 1;
    },
    onBump: (evt) => bumpEvents.push(evt),
  });

  const result = await manager.submitWithFeeBump({
    transaction: tx,
    feeSourceKeypair: feeSource,
  });

  assert.equal(result.status, 'confirmed');
  assert.equal(result.bumpCount, 1);
  assert.equal(result.innerHash, innerHash);
  assert.ok(result.feeBumpHash && result.feeBumpHash !== innerHash);
  assert.ok(result.finalFeeStroops > 100);
  assert.equal(bumpEvents.length, 1);

  // Verify the second envelope is a FeeBumpTransaction wrapping the exact same inner tx.
  assert.equal(submittedEnvelopes.length, 2);
  assert.ok(submittedEnvelopes[1] instanceof StellarSdk.FeeBumpTransaction);
  assert.equal(
    submittedEnvelopes[1].innerTransaction.hash().toString('hex'),
    innerHash,
  );
});

test('immediately escalates to fee bump when Horizon rejects with tx_insufficient_fee', async () => {
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const feeSource = StellarSdk.Keypair.random();
  const submitted = [];

  const mockServer = {
    fetchBaseFee: async () => '250',
    transactions: () => ({
      transaction: () => ({
        call: async () => {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        },
      }),
    }),
    submitTransaction: async (envelope) => {
      submitted.push(envelope);
      if (submitted.length === 1) {
        const err = new Error('Transaction failed: tx_insufficient_fee');
        err.response = {
          status: 400,
          data: { extras: { result_codes: { transaction: 'tx_insufficient_fee' } } },
        };
        throw err;
      }
      return { hash: envelope.hash().toString('hex'), ledger: 6000, successful: true };
    },
  };

  const manager = new FeeBumpManager({
    server: mockServer,
    networkPassphrase: NETWORK_PASSPHRASE,
    sleep: async () => {},
  });

  const result = await manager.submitWithFeeBump({
    transaction: tx,
    feeSourceKeypair: feeSource,
  });

  assert.equal(result.status, 'confirmed');
  assert.equal(result.bumpCount, 1);
  assert.ok(result.finalFeeStroops >= 1000);
  assert.ok(submitted[1] instanceof StellarSdk.FeeBumpTransaction);
});

test('prevents double-spend when original transaction confirms right before or during fee-bump rebroadcast', async () => {
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const feeSource = StellarSdk.Keypair.random();
  const innerHash = tx.hash().toString('hex');

  let currentLedger = 7000;
  let confirmedOnChain = false;
  let submitCalls = 0;

  const mockServer = {
    fetchBaseFee: async () => '200',
    ledgers: () => ({
      order: () => ({
        limit: () => ({
          call: async () => ({ records: [{ sequence: currentLedger }] }),
        }),
      }),
    }),
    transactions: () => ({
      transaction: (hash) => ({
        call: async () => {
          if (confirmedOnChain && hash === innerHash) {
            return { hash: innerHash, ledger: 7003, successful: true };
          }
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        },
      }),
    }),
    submitTransaction: async () => {
      submitCalls += 1;
      if (submitCalls === 1) {
        const err = new Error('Timeout');
        err.response = { status: 504 };
        throw err;
      }
      // On fee-bump rebroadcast, original inner tx actually already landed -> Horizon returns tx_bad_seq.
      confirmedOnChain = true;
      const err = new Error('tx_bad_seq');
      err.response = {
        status: 400,
        data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } },
      };
      throw err;
    },
  };

  const manager = new FeeBumpManager({
    server: mockServer,
    networkPassphrase: NETWORK_PASSPHRASE,
    stalledLedgerThreshold: 3,
    sleep: async () => {
      currentLedger += 1;
    },
  });

  const result = await manager.submitWithFeeBump({
    transaction: tx,
    feeSourceKeypair: feeSource,
  });

  // Recovered the already-confirmed inner transaction hash rather than failing or duplicating!
  assert.equal(result.status, 'confirmed');
  assert.equal(result.txHash, innerHash);
  assert.equal(result.ledger, 7003);
});

test('throws FeeBumpExhaustedError after maxBumpAttempts without confirmation', async () => {
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const feeSource = StellarSdk.Keypair.random();
  let currentLedger = 8000;

  const mockServer = {
    fetchBaseFee: async () => '100',
    ledgers: () => ({
      order: () => ({
        limit: () => ({
          call: async () => ({ records: [{ sequence: currentLedger }] }),
        }),
      }),
    }),
    transactions: () => ({
      transaction: () => ({
        call: async () => {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        },
      }),
    }),
    submitTransaction: async () => {
      const err = new Error('Gateway Timeout 504');
      err.response = { status: 504 };
      throw err;
    },
  };

  const manager = new FeeBumpManager({
    server: mockServer,
    networkPassphrase: NETWORK_PASSPHRASE,
    stalledLedgerThreshold: 3,
    maxBumpAttempts: 2,
    sleep: async () => {
      currentLedger += 1;
    },
  });

  await assert.rejects(
    manager.submitWithFeeBump({
      transaction: tx,
      feeSourceKeypair: feeSource,
    }),
    (err) => {
      assert.ok(err instanceof FeeBumpExhaustedError);
      assert.equal(err.code, 'FEE_BUMP_EXHAUSTED');
      assert.equal(err.bumpCount, 2);
      return true;
    },
  );
});

test('computeBoostedFee enforces maxFeeCapStroops and rejects when cap is already reached', () => {
  const capped = computeBoostedFee({
    previousFeeStroops: 8000,
    recommendedBaseFeeStroops: 5000,
    operationCount: 2,
    feeMultiplier: 2,
    maxFeeCapStroops: 10000,
  });
  assert.equal(capped, 10000);

  assert.throws(
    () => computeBoostedFee({
      previousFeeStroops: 10000,
      recommendedBaseFeeStroops: 5000,
      maxFeeCapStroops: 10000,
    }),
    (err) => err instanceof FeeBumpCapExceededError && err.code === 'FEE_BUMP_CAP_EXCEEDED',
  );
});

// --- #1104: Horizon /fee_stats p75, 15 s cache, ceiling and fallback ----------

const {
  createFeeStatsProvider,
  p75FromFeeStats,
  clampFeeStroops,
  resolveFeeSettings,
  MIN_FEE_STROOPS,
  DEFAULT_FEE_STATS_CACHE_TTL_MS,
  DEFAULT_MAX_FEE_CAP_STROOPS,
} = require('../src/wallet/feeBump');

// The shape Horizon's /fee_stats returns: every number is a string, and the
// percentiles go p10..p90 in tens, then p95 and p99. There is no p75.
const feeStatsResponse = (charged, extra = {}) => ({
  last_ledger: '1234567',
  last_ledger_base_fee: '100',
  ledger_capacity_usage: '0.97',
  fee_charged: {
    max: '100000', min: '100', mode: '100',
    p10: '100', p20: '100', p30: '100', p40: '100', p50: '100', p60: '100',
    p70: '100', p80: '100', p90: '100', p95: '100', p99: '100',
    ...charged,
  },
  max_fee: { max: '10000000', min: '100', mode: '100', p70: '5000', p80: '20000', p90: '100000' },
  ...extra,
});

/** A Horizon stub that counts calls and answers from a queue (the last answer repeats). */
const feeStatsServer = (...answers) => {
  const server = {
    calls: 0,
    feeStats: async () => {
      const answer = answers[Math.min(server.calls, answers.length - 1)];
      server.calls += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return server;
};

const clock = (start = 1_000_000) => {
  const c = { t: start, now: () => c.t, advance: (ms) => { c.t += ms; } };
  return c;
};

test('p75FromFeeStats takes the midpoint of p70 and p80, because Horizon has no p75', () => {
  assert.equal(p75FromFeeStats(feeStatsResponse({ p70: '200', p80: '400' })), 300);
  // Rounded up: a fee is a whole number of stroops, and rounding down under-bids.
  assert.equal(p75FromFeeStats(feeStatsResponse({ p70: '100', p80: '101' })), 101);
  assert.equal(p75FromFeeStats(feeStatsResponse({ p70: '100', p80: '100' })), 100);
});

test('p75FromFeeStats uses a p75 field when one is sent, and a lone p70 or p80 otherwise', () => {
  assert.equal(p75FromFeeStats({ fee_charged: { p70: '200', p75: '260', p80: '400' } }), 260);
  assert.equal(p75FromFeeStats({ fee_charged: { p80: '400' } }), 400);
  assert.equal(p75FromFeeStats({ fee_charged: { p70: '200' } }), 200);
});

test('p75FromFeeStats reads the fee charged, not the fee bid', () => {
  // max_fee percentiles are bids, far above what is charged.
  assert.equal(p75FromFeeStats(feeStatsResponse({})), 100);
});

test('p75FromFeeStats returns null when there is nothing usable', () => {
  for (const stats of [null, undefined, {}, { fee_charged: {} }, { fee_charged: { p70: 'abc', p80: '' } },
    { fee_charged: { p70: '0', p80: '-5' } }, { max_fee: { p70: '500', p80: '500' } }]) {
    assert.equal(p75FromFeeStats(stats), null);
  }
});

test('clampFeeStroops holds a fee inside [min, max] and says which side it hit', () => {
  const bounds = { minFeeStroops: 100, maxFeeStroops: 5000 };
  assert.deepEqual(clampFeeStroops(250, bounds), { feeStroops: 250, clamped: 'none' });
  assert.deepEqual(clampFeeStroops(100, bounds), { feeStroops: 100, clamped: 'none' });
  assert.deepEqual(clampFeeStroops(5000, bounds), { feeStroops: 5000, clamped: 'none' });
  assert.deepEqual(clampFeeStroops(99, bounds), { feeStroops: 100, clamped: 'min' });
  assert.deepEqual(clampFeeStroops(5001, bounds), { feeStroops: 5000, clamped: 'max' });
  assert.deepEqual(clampFeeStroops(10_000_000, bounds), { feeStroops: 5000, clamped: 'max' });
  // Garbage is the minimum, never NaN and never the maximum.
  for (const bad of [NaN, 'abc', null, undefined, -1, 0, Infinity]) {
    assert.equal(clampFeeStroops(bad, bounds).feeStroops, 100);
  }
  assert.equal(MIN_FEE_STROOPS, 100);
});

test('normal traffic: the provider recommends the p75 of fees charged', async () => {
  const server = feeStatsServer(feeStatsResponse({ p70: '120', p80: '180' }));
  const provider = createFeeStatsProvider({ server, maxFeeStroops: 100_000 });

  assert.deepEqual(await provider.getBaseFee(), {
    feeStroops: 150,
    source: 'fee_stats',
    p75Stroops: 150,
    clamped: 'none',
  });
  assert.equal(server.calls, 1);
});

test('surge: the recommendation follows the fees charged upward', async () => {
  const quiet = feeStatsResponse({});
  const surge = feeStatsResponse({ p70: '20000', p80: '50000', p90: '90000' });
  const time = clock();
  const server = feeStatsServer(quiet, surge);
  const provider = createFeeStatsProvider({ server, maxFeeStroops: 1_000_000, now: time.now });

  assert.equal((await provider.getBaseFee()).feeStroops, 100);
  time.advance(DEFAULT_FEE_STATS_CACHE_TTL_MS);
  const during = await provider.getBaseFee();
  assert.equal(during.feeStroops, 35_000);
  assert.equal(during.source, 'fee_stats');
  assert.equal(during.clamped, 'none');
});

test('ceiling: a surge above the ceiling is held at it, however high the network goes', async () => {
  const server = feeStatsServer(feeStatsResponse({ p70: '4000000', p80: '9000000' }));
  const provider = createFeeStatsProvider({ server, maxFeeStroops: 50_000 });

  assert.deepEqual(await provider.getBaseFee(), {
    feeStroops: 50_000,
    source: 'fee_stats',
    p75Stroops: 6_500_000,
    clamped: 'max',
  });
});

test('floor: a response below the network minimum is raised to it', async () => {
  const server = feeStatsServer({ fee_charged: { p70: '10', p80: '20' } });
  const provider = createFeeStatsProvider({ server });
  const fee = await provider.getBaseFee();
  assert.equal(fee.feeStroops, 100);
  assert.equal(fee.clamped, 'min');
});

test('fallback: a Horizon error gives the configured base fee, not an exception', async () => {
  const server = feeStatsServer(new Error('Request failed with status code 503'));
  const provider = createFeeStatsProvider({ server, baseFeeStroops: 300, maxFeeStroops: 100_000 });

  assert.deepEqual(await provider.getBaseFee(), {
    feeStroops: 300,
    source: 'fallback',
    p75Stroops: null,
    clamped: 'none',
    reason: 'request_failed',
  });
});

test('fallback: an empty or malformed response, or a server that cannot be asked, falls back too', async () => {
  for (const [server, reason] of [
    [feeStatsServer({}), 'empty_response'],
    [feeStatsServer({ fee_charged: { p70: 'n/a' } }), 'empty_response'],
    [feeStatsServer(null), 'empty_response'],
    [{}, 'fee_stats_unavailable'],
    [null, 'fee_stats_unavailable'],
  ]) {
    const fee = await createFeeStatsProvider({ server }).getBaseFee();
    assert.deepEqual([fee.feeStroops, fee.source, fee.reason], [100, 'fallback', reason]);
  }
});

test('fallback: the configured base fee is itself held inside the bounds', async () => {
  const down = () => feeStatsServer(new Error('down'));
  assert.equal((await createFeeStatsProvider({ server: down(), baseFeeStroops: 5, maxFeeStroops: 1000 }).getBaseFee()).feeStroops, 100);
  assert.equal((await createFeeStatsProvider({ server: down(), baseFeeStroops: 99_999, maxFeeStroops: 1000 }).getBaseFee()).feeStroops, 1000);
});

test('fallback: Horizon\'s plain base fee is used before the configured one when it can still be read', async () => {
  const server = { ...feeStatsServer(new Error('fee_stats down')), fetchBaseFee: async () => '250' };
  const fee = await createFeeStatsProvider({ server, baseFeeStroops: 100, maxFeeStroops: 200 }).getBaseFee();
  // And it is clamped like everything else.
  assert.deepEqual([fee.feeStroops, fee.source, fee.clamped], [200, 'base_fee', 'max']);
});

test('with no percentile but a last-ledger base fee, that fee is used', async () => {
  const server = feeStatsServer({ last_ledger_base_fee: '300' });
  const fee = await createFeeStatsProvider({ server }).getBaseFee();
  assert.deepEqual([fee.feeStroops, fee.source, fee.p75Stroops], [300, 'fee_stats', null]);
});

test('cache: Horizon is asked once per 15 seconds, and again the moment the window ends', async () => {
  const time = clock();
  const server = feeStatsServer(feeStatsResponse({ p70: '200', p80: '200' }), feeStatsResponse({ p70: '900', p80: '900' }));
  const provider = createFeeStatsProvider({ server, now: time.now });
  assert.equal(DEFAULT_FEE_STATS_CACHE_TTL_MS, 15_000);

  assert.equal((await provider.getBaseFee()).source, 'fee_stats');
  time.advance(14_999);
  const cached = await provider.getBaseFee();
  assert.deepEqual([cached.feeStroops, cached.source], [200, 'cache']);
  assert.equal(server.calls, 1);

  time.advance(1);
  const fresh = await provider.getBaseFee();
  assert.deepEqual([fresh.feeStroops, fresh.source], [900, 'fee_stats']);
  assert.equal(server.calls, 2);
});

test('cache: concurrent callers share one request', async () => {
  let release;
  const server = {
    calls: 0,
    feeStats: () => {
      server.calls += 1;
      return new Promise((resolve) => { release = () => resolve(feeStatsResponse({ p70: '400', p80: '400' })); });
    },
  };
  const provider = createFeeStatsProvider({ server });

  const pending = [provider.getBaseFee(), provider.getBaseFee(), provider.getBaseFee()];
  release();
  const fees = await Promise.all(pending);

  assert.equal(server.calls, 1);
  assert.deepEqual(fees.map((f) => f.feeStroops), [400, 400, 400]);
});

test('cache: a failure is not cached, so recovery is seen on the next call', async () => {
  const time = clock();
  const server = feeStatsServer(new Error('timeout'), feeStatsResponse({ p70: '700', p80: '700' }));
  const provider = createFeeStatsProvider({ server, now: time.now });

  assert.equal((await provider.getBaseFee()).source, 'fallback');
  // No time has passed.
  const recovered = await provider.getBaseFee();
  assert.deepEqual([recovered.feeStroops, recovered.source], [700, 'fee_stats']);
  assert.equal(server.calls, 2);
});

test('cache: a failure after the window does not serve the stale surge price', async () => {
  const time = clock();
  const server = feeStatsServer(feeStatsResponse({ p70: '80000', p80: '80000' }), new Error('down'));
  const provider = createFeeStatsProvider({ server, baseFeeStroops: 100, now: time.now });

  assert.equal((await provider.getBaseFee()).feeStroops, 80_000);
  time.advance(15_000);
  const after = await provider.getBaseFee();
  assert.deepEqual([after.feeStroops, after.source], [100, 'fallback']);
});

test('cache: invalidate() forces the next call to ask Horizon', async () => {
  const server = feeStatsServer(feeStatsResponse({ p70: '200', p80: '200' }), feeStatsResponse({ p70: '600', p80: '600' }));
  const provider = createFeeStatsProvider({ server });
  await provider.getBaseFee();
  provider.invalidate();
  assert.equal((await provider.getBaseFee()).feeStroops, 600);
  assert.equal(server.calls, 2);
});

test('resolveFeeSettings reads the ceiling and the base fee from the environment', () => {
  assert.deepEqual(resolveFeeSettings({}), { baseFeeStroops: 100, maxFeeStroops: DEFAULT_MAX_FEE_CAP_STROOPS });
  assert.deepEqual(
    resolveFeeSettings({ STELLAR_BASE_FEE_STROOPS: '250', STELLAR_FEE_BUMP_MAX_FEE_STROOPS: '40000' }),
    { baseFeeStroops: 250, maxFeeStroops: 40_000 },
  );
  // Nonsense is ignored, a base fee above the ceiling is held at it, and neither goes below the minimum.
  assert.deepEqual(
    resolveFeeSettings({ STELLAR_BASE_FEE_STROOPS: 'lots', STELLAR_FEE_BUMP_MAX_FEE_STROOPS: '-1' }),
    { baseFeeStroops: 100, maxFeeStroops: DEFAULT_MAX_FEE_CAP_STROOPS },
  );
  assert.deepEqual(
    resolveFeeSettings({ STELLAR_BASE_FEE_STROOPS: '9000', STELLAR_FEE_BUMP_MAX_FEE_STROOPS: '500' }),
    { baseFeeStroops: 500, maxFeeStroops: 500 },
  );
  assert.deepEqual(
    resolveFeeSettings({ STELLAR_BASE_FEE_STROOPS: '1', STELLAR_FEE_BUMP_MAX_FEE_STROOPS: '1' }),
    { baseFeeStroops: 100, maxFeeStroops: 100 },
  );
});

/** A Horizon stub for a whole submitWithFeeBump run: the first submission stalls, the bump confirms. */
const stallingServer = (feeStats) => {
  let ledger = 9000;
  const submitted = [];
  return {
    submitted,
    tick: () => { ledger += 1; },
    feeStats,
    ledgers: () => ({ order: () => ({ limit: () => ({ call: async () => ({ records: [{ sequence: ledger }] }) }) }) }),
    transactions: () => ({
      transaction: () => ({
        call: async () => {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        },
      }),
    }),
    submitTransaction: async (envelope) => {
      submitted.push(envelope);
      if (submitted.length === 1) {
        const err = new Error('Gateway Timeout 504');
        err.response = { status: 504 };
        throw err;
      }
      return { hash: envelope.hash().toString('hex'), ledger: ledger + 1, successful: true };
    },
  };
};

const bumpWith = async (feeStats, options = {}) => {
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const server = stallingServer(feeStats);
  const manager = new FeeBumpManager({
    server,
    networkPassphrase: NETWORK_PASSPHRASE,
    pollIntervalMs: 1,
    sleep: async () => server.tick(),
    ...options,
  });
  const result = await manager.submitWithFeeBump({ transaction: tx, feeSourceKeypair: StellarSdk.Keypair.random() });
  return { result, outerFee: Number(server.submitted[1].fee) };
};

test('fee bump, normal traffic: the outer max fee is built from the p75', async () => {
  const { result, outerFee } = await bumpWith(async () => feeStatsResponse({ p70: '400', p80: '600' }));
  // p75 500 per operation, one inner operation plus the wrapper, times the 2x multiplier.
  assert.equal(outerFee, 2000);
  assert.equal(result.finalFeeStroops, 2000);
  assert.equal(result.bumpCount, 1);
});

test('fee bump, surge above the ceiling: the outer max fee is exactly the ceiling', async () => {
  const { result, outerFee } = await bumpWith(
    async () => feeStatsResponse({ p70: '3000000', p80: '5000000' }),
    { maxFeeCapStroops: 60_000 },
  );
  assert.equal(outerFee, 60_000);
  assert.equal(result.finalFeeStroops, 60_000);
});

test('fee bump, Horizon fee stats down: the bump still goes out, at the configured base fee', async () => {
  const { result, outerFee } = await bumpWith(
    async () => { throw new Error('ECONNRESET'); },
    { baseFeeStroops: 150 },
  );
  // 150 per operation x 2 x the 2x multiplier.
  assert.equal(outerFee, 600);
  assert.equal(result.status, 'confirmed');
});

test('fee bump: the outer max fee is always inside [MIN_FEE x (ops + 1), ceiling]', async () => {
  const cases = [
    [async () => feeStatsResponse({}), {}],
    [async () => feeStatsResponse({ p70: '1', p80: '1' }), {}],
    [async () => feeStatsResponse({ p70: '77777', p80: '99999' }), { maxFeeCapStroops: 5000 }],
    [async () => { throw new Error('down'); }, { maxFeeCapStroops: 300 }],
    [async () => ({}), { baseFeeStroops: 999_999_999, maxFeeCapStroops: 4321 }],
  ];
  for (const [feeStats, options] of cases) {
    const ceiling = options.maxFeeCapStroops ?? DEFAULT_MAX_FEE_CAP_STROOPS;
    const { outerFee } = await bumpWith(feeStats, options);
    assert.ok(outerFee >= MIN_FEE_STROOPS * 2, `${outerFee} is below the network minimum for a wrapped one-operation transaction`);
    assert.ok(outerFee <= ceiling, `${outerFee} is above the ceiling ${ceiling}`);
  }
});

test('fee bump: fee stats are asked once for bumps inside the cache window', async () => {
  let calls = 0;
  const { tx } = buildSignedPaymentTx({ fee: '100' });
  const server = stallingServer(async () => { calls += 1; return feeStatsResponse({ p70: '300', p80: '300' }); });
  // Never confirms: every submission stalls, so every attempt needs a fee.
  server.submitTransaction = async (envelope) => {
    server.submitted.push(envelope);
    const err = new Error('Gateway Timeout 504');
    err.response = { status: 504 };
    throw err;
  };
  const manager = new FeeBumpManager({
    server,
    networkPassphrase: NETWORK_PASSPHRASE,
    pollIntervalMs: 1,
    maxBumpAttempts: 3,
    sleep: async () => server.tick(),
    now: () => 5_000, // the clock does not move: every bump is inside one window
  });
  await assert.rejects(
    manager.submitWithFeeBump({ transaction: tx, feeSourceKeypair: StellarSdk.Keypair.random() }),
    FeeBumpExhaustedError,
  );
  assert.ok(server.submitted.length >= 3);
  assert.equal(calls, 1);
});
