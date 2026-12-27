const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const config = require('../src/config/env');
const {
  fetchAggregatedRate,
  fetchBinanceP2p,
  PROVIDERS,
  median,
  disagreementBps,
  filterOutliers,
  isCircuitOpen,
  resetFxAggregatorState,
  FxAggregatorError,
  FX_ERROR_CODES,
} = require('../src/pricing/fxAggregator');

const originalPricing = { ...config.pricing };

const provider = (name, impl) => ({ name, fetch: impl });

beforeEach(() => {
  resetFxAggregatorState();
  Object.assign(config.pricing, {
    fxMaxRateAgeMs: 60000,
    fxMinProviders: 1,
    fxMaxDisagreementBps: 10000,
    maxSpreadBps: null,
    fxAlertWebhookUrl: null,
    fxAlertCooldownMs: 0,
    maxRetries: 0,
    circuitThreshold: 3,
    circuitCooldownMs: 30000,
    staleCacheMaxAgeMs: 300000,
  });
});

afterEach(() => {
  Object.assign(config.pricing, originalPricing);
});

// Load the real config in isolation, independent of the developer's local .env.
function exclusions(value) {
  const env = { ...process.env, DOTENV_CONFIG_QUIET: 'true', DOTENV_CONFIG_PATH: 'no-local-env' };
  if (value === undefined) delete env.PRICING_P2P_EXCLUDED_CURRENCIES;
  else env.PRICING_P2P_EXCLUDED_CURRENCIES = value;
  const output = execFileSync(process.execPath, ['-e',
    "process.stdout.write(JSON.stringify(require('../src/config/env').pricing.p2pExcludedCurrencies))",
  ], { cwd: __dirname, env, encoding: 'utf8' });
  return JSON.parse(output);
}

test('default NGN exclusion skips both directions and keeps only eligible providers in provenance', async () => {
  config.pricing.binanceP2pEnabled = true;
  config.pricing.p2pExcludedCurrencies = exclusions();
  const now = new Date();
  let calls = 0;
  const post = () => { calls += 1; };
  for (const [sourceCurrency, targetCurrency] of [['ngn', 'USDC'], ['GHS', 'NGN']]) {
    const quote = await fetchAggregatedRate({
      sourceCurrency, targetCurrency, now, post,
      providers: [
        provider('exchange', async () => ({ provider: 'exchange', rate: '2', fetchedAt: now })),
        provider(PROVIDERS.BINANCE_P2P, fetchBinanceP2p),
      ],
    });
    assert.deepEqual(quote.providers.map((p) => p.provider), ['exchange']);
    assert.deepEqual(quote.raw.providers.map((p) => p.provider), ['exchange']);
    assert.equal(quote.providerCount, 1);
  }
  assert.equal(calls, 0);
});

test('P2P still quotes GHS and respects custom exclusions, empty overrides and the global switch', async () => {
  const seen = [];
  const post = async (_url, { fiat }) => {
    seen.push(fiat);
    return { data: { data: [{ adv: { price: '2' } }] } };
  };
  const fetchPair = (sourceCurrency, targetCurrency) =>
    fetchBinanceP2p({ sourceCurrency, targetCurrency, post });
  config.pricing.binanceP2pEnabled = true;
  config.pricing.p2pExcludedCurrencies = exclusions();
  assert.equal((await fetchPair('GHS', 'USDC')).provider, PROVIDERS.BINANCE_P2P);
  assert.deepEqual(seen, ['GHS', 'USD']);
  config.pricing.p2pExcludedCurrencies = exclusions(' kes, ,gHs ');
  assert.equal(await fetchPair('GHS', 'USDC'), null);
  assert.equal(await fetchPair('EUR', 'KES'), null);
  assert.equal(seen.length, 2);
  config.pricing.p2pExcludedCurrencies = exclusions('');
  assert.equal((await fetchPair('NGN', 'USDC')).provider, PROVIDERS.BINANCE_P2P);
  assert.deepEqual(seen, ['GHS', 'USD', 'NGN', 'USD']);
  config.pricing.binanceP2pEnabled = false;
  assert.equal(await fetchPair('NGN', 'USDC'), null);
  assert.equal(seen.length, 4);
});

test('median handles odd and even samples and ignores invalid values', () => {
  assert.equal(median([1, 3, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([0, -1, NaN, Infinity]), null);
  assert.equal(disagreementBps([100, 101, 102]), 200);
});

test('queries every provider in parallel and returns the median rate', async () => {
  const seen = [];
  const now = new Date();
  const make = (name, rate) => provider(name, async () => {
    seen.push(name);
    return { provider: name, rate: String(rate), fetchedAt: now, sourceTimestamp: now };
  });

  const quote = await fetchAggregatedRate({
    sourceCurrency: 'ngn',
    targetCurrency: 'usdc',
    providers: [make('exchange', 0.0006), make('coingecko', 0.0007), make('binance', 5)],
    now,
  });

  assert.deepEqual(seen.sort(), ['binance', 'coingecko', 'exchange']);
  assert.equal(quote.rate, '0.0007');
  assert.equal(quote.providerCount, 3);
  assert.equal(quote.stale, false);
  assert.equal(quote.sourceCurrency, 'NGN');
  assert.match(quote.provider, /^median:/);
});

test('falls back seamlessly when a provider fails', async () => {
  const now = new Date();
  const quote = await fetchAggregatedRate({
    sourceCurrency: 'USD',
    targetCurrency: 'EUR',
    providers: [
      provider('down', async () => { throw new Error('provider down'); }),
      provider('a', async () => ({ provider: 'a', rate: '0.9', fetchedAt: now, sourceTimestamp: now })),
      provider('b', async () => ({ provider: 'b', rate: '0.92', fetchedAt: now, sourceTimestamp: now })),
    ],
    now,
  });

  assert.equal(quote.rate, '0.91');
  assert.equal(quote.providerCount, 2);
});

test('rejects feeds older than the freshness window and alerts operators', async () => {
  const now = new Date('2026-11-24T12:00:00Z');
  const alerts = [];
  config.pricing.fxAlertWebhookUrl = 'https://ops.example/webhook';
  config.pricing.fxAlertCooldownMs = 0;

  const quote = await fetchAggregatedRate({
    sourceCurrency: 'NGN',
    targetCurrency: 'USDC',
    providers: [
      provider('fresh', async () => ({
        provider: 'fresh', rate: '0.00065', fetchedAt: now, sourceTimestamp: now,
      })),
      provider('stale', async () => ({
        provider: 'stale',
        rate: '0.00060',
        fetchedAt: new Date(now.getTime() - 120000),
        sourceTimestamp: new Date(now.getTime() - 120000),
      })),
    ],
    post: async (url, body) => { alerts.push(body); },
    now,
  });

  assert.equal(quote.rate, '0.00065');
  assert.equal(quote.providerCount, 1);
  assert.ok(alerts.some((alert) => alert.event === 'fx.stale_feed_rejected'));
});

test('rejects every stale feed instead of pricing from them', async () => {
  const now = new Date('2026-11-24T12:00:00Z');
  await assert.rejects(
    () => fetchAggregatedRate({
      sourceCurrency: 'NGN',
      targetCurrency: 'USDC',
      providers: [
        provider('stale', async () => ({
          provider: 'stale',
          rate: '0.0006',
          fetchedAt: new Date(now.getTime() - 61000),
          sourceTimestamp: new Date(now.getTime() - 61000),
        })),
      ],
      now,
    }),
    { code: FX_ERROR_CODES.NO_FRESH_RATE }
  );
});

test('opens a per-provider circuit and keeps serving from the remaining feeds', async () => {
  const now = new Date();
  let failingCalls = 0;
  const failing = provider('flaky', async () => {
    failingCalls += 1;
    throw new Error('timeout');
  });
  const healthy = provider('healthy', async () => ({
    provider: 'healthy', rate: '0.9', fetchedAt: now, sourceTimestamp: now,
  }));

  config.pricing.circuitThreshold = 1;
  const first = await fetchAggregatedRate({
    sourceCurrency: 'USD', targetCurrency: 'EUR', providers: [failing, healthy], now,
  });
  assert.equal(first.rate, '0.9');
  assert.equal(failingCalls, 1);

  const second = await fetchAggregatedRate({
    sourceCurrency: 'USD', targetCurrency: 'EUR', providers: [failing, healthy], now,
  });
  assert.equal(second.rate, '0.9');
  assert.equal(failingCalls, 1, 'open circuit must skip the failing provider');
});

test('raises FX_ALL_PROVIDERS_FAILED and serves a stale cached quote during a total outage', async () => {
  const now = new Date();
  const healthy = provider('healthy', async () => ({
    provider: 'healthy', rate: '0.8', fetchedAt: now, sourceTimestamp: now,
  }));
  const first = await fetchAggregatedRate({
    sourceCurrency: 'GBP', targetCurrency: 'USD', providers: [healthy], now,
  });
  assert.equal(first.rate, '0.8');

  config.pricing.circuitThreshold = 10;
  await assert.rejects(
    () => fetchAggregatedRate({
      sourceCurrency: 'AUD',
      targetCurrency: 'USD',
      providers: [provider('down', async () => { throw new Error('down'); })],
      now,
    }),
    { code: FX_ERROR_CODES.ALL_PROVIDERS_FAILED }
  );

  const fallback = await fetchAggregatedRate({
    sourceCurrency: 'GBP',
    targetCurrency: 'USD',
    providers: [provider('down', async () => { throw new Error('down'); })],
    now,
  });
  assert.equal(fallback.rate, '0.8');
  assert.equal(fallback.stale, true);
});

test('reports FX_OPEN_CIRCUIT when every provider circuit is open', async () => {
  config.pricing.circuitThreshold = 1;
  const failing = provider('down', async () => { throw new Error('unavailable'); });

  await assert.rejects(
    () => fetchAggregatedRate({ sourceCurrency: 'USD', targetCurrency: 'EUR', providers: [failing] }),
    (error) => error instanceof FxAggregatorError && error.code === FX_ERROR_CODES.ALL_PROVIDERS_FAILED
  );
  await assert.rejects(
    () => fetchAggregatedRate({ sourceCurrency: 'USD', targetCurrency: 'EUR', providers: [failing] }),
    { code: FX_ERROR_CODES.OPEN_CIRCUIT }
  );
});

test('discards a 10x corrupted outlier exceeding maxSpreadBps and trips its breaker after repeated outliers', async () => {
  const now = new Date();
  config.pricing.circuitThreshold = 2;
  let corruptedCalls = 0;

  const makeProviders = () => [
    provider('exchange', async () => ({ provider: 'exchange', rate: '1600', fetchedAt: now, sourceTimestamp: now })),
    provider('coingecko', async () => ({ provider: 'coingecko', rate: '1608', fetchedAt: now, sourceTimestamp: now })),
    provider('corrupted', async () => {
      corruptedCalls += 1;
      return { provider: 'corrupted', rate: '16000', fetchedAt: now, sourceTimestamp: now };
    }),
  ];

  const first = await fetchAggregatedRate({
    sourceCurrency: 'USD',
    targetCurrency: 'NGN',
    providers: makeProviders(),
    maxSpreadBps: 200,
    now,
  });

  assert.equal(first.rate, '1604');
  assert.equal(first.providerCount, 2);
  assert.equal(first.discardedOutliers.length, 1);
  assert.equal(first.discardedOutliers[0].provider, 'corrupted');
  assert.equal(isCircuitOpen('corrupted'), false);

  // Second consecutive outlier trips the circuit breaker for the corrupted provider
  const second = await fetchAggregatedRate({
    sourceCurrency: 'USD',
    targetCurrency: 'NGN',
    providers: makeProviders(),
    maxSpreadBps: 200,
    now,
  });
  assert.equal(second.rate, '1604');
  assert.equal(isCircuitOpen('corrupted'), true);
  assert.equal(corruptedCalls, 2);

  // Third call skips the tripped provider completely while degrading cleanly on the 2 healthy providers
  const third = await fetchAggregatedRate({
    sourceCurrency: 'USD',
    targetCurrency: 'NGN',
    providers: makeProviders(),
    maxSpreadBps: 200,
    now,
  });
  assert.equal(third.rate, '1604');
  assert.equal(third.providerCount, 2);
  assert.equal(corruptedCalls, 2, 'tripped outlier provider must be skipped while circuit is open');
});

test('rejects quotes with FX_SPREAD_DIVERGENCE when all providers diverge beyond maxSpreadBps', async () => {
  const now = new Date();

  // All 3 providers disagree widely (100 vs 150 vs 220)
  await assert.rejects(
    () => fetchAggregatedRate({
      sourceCurrency: 'USD',
      targetCurrency: 'NGN',
      providers: [
        provider('p1', async () => ({ provider: 'p1', rate: '100', fetchedAt: now, sourceTimestamp: now })),
        provider('p2', async () => ({ provider: 'p2', rate: '150', fetchedAt: now, sourceTimestamp: now })),
        provider('p3', async () => ({ provider: 'p3', rate: '220', fetchedAt: now, sourceTimestamp: now })),
      ],
      maxSpreadBps: 200,
      now,
    }),
    (err) => err instanceof FxAggregatorError && err.code === FX_ERROR_CODES.SPREAD_DIVERGENCE
  );

  // 1 of 3 fails and the remaining 2 disagree beyond maxSpreadBps
  await assert.rejects(
    () => fetchAggregatedRate({
      sourceCurrency: 'USD',
      targetCurrency: 'GHS',
      providers: [
        provider('down', async () => { throw new Error('timeout'); }),
        provider('p1', async () => ({ provider: 'p1', rate: '12.0', fetchedAt: now, sourceTimestamp: now })),
        provider('p2', async () => ({ provider: 'p2', rate: '15.0', fetchedAt: now, sourceTimestamp: now })),
      ],
      maxSpreadBps: 200,
      now,
    }),
    { code: FX_ERROR_CODES.SPREAD_DIVERGENCE }
  );
});

test('degrades cleanly when 1 of 3 providers fails and remaining 2 agree within maxSpreadBps', async () => {
  const now = new Date();
  const quote = await fetchAggregatedRate({
    sourceCurrency: 'USD',
    targetCurrency: 'KES',
    providers: [
      provider('down', async () => { throw new Error('network error'); }),
      provider('p1', async () => ({ provider: 'p1', rate: '129.0', fetchedAt: now, sourceTimestamp: now })),
      provider('p2', async () => ({ provider: 'p2', rate: '130.0', fetchedAt: now, sourceTimestamp: now })),
    ],
    maxSpreadBps: 200,
    now,
  });

  assert.equal(quote.rate, '129.5');
  assert.equal(quote.providerCount, 2);
  assert.equal(quote.discardedOutliers.length, 0);
  assert.ok(quote.disagreementBps <= 200);
});

test('filterOutliers returns clean diagnostics for agreeing and diverging sets', () => {
  const clean = filterOutliers(
    [{ provider: 'a', rate: '100' }, { provider: 'b', rate: '100.5' }, { provider: 'c', rate: '900' }],
    150
  );
  assert.equal(clean.diverged, false);
  assert.equal(clean.inliers.length, 2);
  assert.equal(clean.outliers.length, 1);
  assert.equal(clean.outliers[0].provider, 'c');
});
