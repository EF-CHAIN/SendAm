const crypto = require('crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AnchorRegistry, ANCHOR_STATUS, computeAnchorHealthScore } = require('../src/services/anchorRegistry.service');
const { createAnchorMockServer } = require('./mocks/anchorServer');

test('AnchorRegistry checks GET /info and marks degraded anchors inactive', async () => {
  const mockAnchor = createAnchorMockServer();
  const baseUrl = await mockAnchor.start();

  try {
    const registry = new AnchorRegistry({ failureThreshold: 1 });
    registry.registerAnchor({
      id: 'primary-ngn',
      baseUrl,
      corridors: ['NGN:USDC'],
      priority: 10,
      rail: 'sep24',
    });

    const healthy = await registry.checkAnchorHealth('primary-ngn');
    assert.equal(healthy.status, ANCHOR_STATUS.ACTIVE);
    assert.equal(healthy.consecutiveFailures, 0);
    assert.equal(healthy.capabilities.sep24, true);

    mockAnchor.setHealthy(false);
    const failed = await registry.checkAnchorHealth('primary-ngn');
    assert.equal(failed.status, ANCHOR_STATUS.INACTIVE);
    assert.equal(failed.consecutiveFailures, 1);
    assert.ok(failed.lastError);
  } finally {
    await mockAnchor.stop();
  }
});

test('AnchorRegistry routes corridors away from inactive anchors to secondary anchor or fallback rail', async () => {
  const httpClient = {
    get: async (url) => {
      if (url.includes('anchor-a')) {
        throw new Error('ECONNREFUSED');
      }
      return { status: 200, data: { status: 'ok', capabilities: { sep31: true } } };
    },
  };

  const registry = new AnchorRegistry({ httpClient, failureThreshold: 1 });
  registry.registerAnchor({
    id: 'anchor-a',
    baseUrl: 'https://anchor-a.example',
    corridors: ['USD:NGN'],
    priority: 10,
    rail: 'sep31',
  });
  registry.registerAnchor({
    id: 'anchor-b',
    baseUrl: 'https://anchor-b.example',
    corridors: ['USD:NGN'],
    priority: 20,
    rail: 'sep24',
  });

  await registry.checkAllAnchors();

  assert.equal(registry.getAnchor('anchor-a').status, ANCHOR_STATUS.INACTIVE);
  assert.equal(registry.getAnchor('anchor-b').status, ANCHOR_STATUS.ACTIVE);

  const routed = registry.selectAnchorForPayment({ sourceAsset: 'USD', destinationAsset: 'NGN' });
  assert.equal(routed.available, true);
  assert.equal(routed.fallbackUsed, false);
  assert.equal(routed.anchor.id, 'anchor-b');
  assert.equal(routed.rail, 'sep24');

  // If secondary anchor also goes inactive, fall back to secondary rail
  registry.registerAnchor({
    id: 'anchor-b',
    baseUrl: 'https://anchor-b.example',
    corridors: ['USD:NGN'],
    priority: 20,
    rail: 'sep24',
    status: ANCHOR_STATUS.INACTIVE,
  });

  const fallback = registry.resolveCorridor('USD:NGN', { fallbackRail: 'stellar' });
  assert.equal(fallback.available, true);
  assert.equal(fallback.fallbackUsed, true);
  assert.equal(fallback.rail, 'stellar');
  assert.equal(fallback.reason, 'primary_anchors_inactive');

  // If no fallback rail is allowed, inform caller before payment attempt
  const unavailable = registry.resolveCorridor('USD:NGN', { fallbackRail: null });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.reason, 'primary_anchors_inactive');
  assert.match(unavailable.message, /currently unavailable/i);
});

// ── Automated health scoring & dynamic routing deprioritization (#1383) ───

test('computes deterministic 0–100 health scores from rolling success rate, p95 latency, and TOML freshness', () => {
  let nowMs = Date.parse('2026-12-20T00:00:00.000Z');
  const registry = new AnchorRegistry({
    now: () => nowMs,
    telemetryWindowMs: 10 * 60 * 1000,
    targetP95LatencyMs: 2000,
    maxP95LatencyMs: 30000,
    tomlFreshnessTtlMs: 30 * 60 * 1000,
  });

  const validToml = 'VERSION="2.0.0"\nTRANSFER_SERVER="https://anchor.example"\n';
  const expectedHash = crypto.createHash('sha256').update(validToml).digest('hex');

  registry.registerAnchor({
    id: 'anchor-scored',
    baseUrl: 'https://anchor.example',
    corridors: ['USD:NGN'],
    priority: 10,
    expectedTomlHash: expectedHash,
  });

  // Before TOML probe with a pinned expected hash, anchor fails closed (score 0, not routable).
  const unprobed = registry.getAnchorHealthScore('anchor-scored');
  assert.equal(unprobed.score, 0);
  assert.equal(unprobed.eligibleForRouting, false);
  assert.equal(unprobed.eligibilityReason, 'toml_hash_verification_failed');

  // Record valid fresh TOML probe + 20 fast successful outcomes -> perfect 100.
  registry.recordTomlProbe('anchor-scored', { rawToml: validToml, timestamp: nowMs });
  for (let i = 0; i < 20; i += 1) {
    registry.recordSettlementOutcome('anchor-scored', { success: true, latencyMs: 800, timestamp: nowMs });
  }
  const perfect = registry.getAnchorHealthScore('anchor-scored');
  assert.equal(perfect.score, 100);
  assert.equal(perfect.successRate, 1);
  assert.equal(perfect.p95LatencyMs, 800);
  assert.equal(perfect.degraded, false);

  // Inject failures + slow latency in the same window -> deterministic score drop.
  for (let i = 0; i < 10; i += 1) {
    registry.recordSettlementOutcome('anchor-scored', {
      success: false,
      latencyMs: 20000,
      errorCode: 'sep31_timeout',
      timestamp: nowMs,
    });
  }
  const degraded = registry.getAnchorHealthScore('anchor-scored');
  // 20/30 success (36.67) + p95=20000ms (30 * (1 - 18000/28000) = 10.71) + fresh TOML (15) = 62
  assert.equal(degraded.score, 62);
  assert.equal(degraded.p95LatencyMs, 20000);
  assert.equal(degraded.sampleCount, 30);

  // Advance clock past telemetry window (15m) and past TOML freshness TTL (45m -> half-stale TOML, 0 old samples)
  nowMs += 45 * 60 * 1000;
  const aged = registry.getAnchorHealthScore('anchor-scored');
  assert.equal(aged.sampleCount, 0);
  // 55 (baseline success) + 30 (baseline latency) + 15*(1 - 15m/60m)=11.25 -> 96
  assert.equal(aged.score, 96);

  // Pure function determinism check on identical snapshot
  const snapA = computeAnchorHealthScore({
    status: ANCHOR_STATUS.ACTIVE,
    telemetrySamples: [
      { success: true, latencyMs: 1000, timestamp: nowMs },
      { success: false, latencyMs: 30000, timestamp: nowMs },
    ],
    tomlLastProbedAt: nowMs,
    tomlHashValid: true,
  }, { nowMs });
  const snapB = computeAnchorHealthScore({
    status: ANCHOR_STATUS.ACTIVE,
    telemetrySamples: [
      { success: true, latencyMs: 1000, timestamp: nowMs },
      { success: false, latencyMs: 30000, timestamp: nowMs },
    ],
    tomlLastProbedAt: nowMs,
    tomlHashValid: true,
  }, { nowMs });
  assert.deepEqual(snapA, snapB);
  assert.ok(snapA.score >= 0 && snapA.score <= 100);
});

test('automatically deprioritizes degraded anchors while preserving manual operator overrides', () => {
  const nowMs = Date.parse('2026-12-20T01:00:00.000Z');
  const registry = new AnchorRegistry({ now: () => nowMs });

  registry.registerAnchor({
    id: 'anchor-primary',
    baseUrl: 'https://primary.example',
    corridors: ['USD:NGN'],
    priority: 10,
    rail: 'sep31',
  });
  registry.registerAnchor({
    id: 'anchor-secondary',
    baseUrl: 'https://secondary.example',
    corridors: ['USD:NGN'],
    priority: 20,
    rail: 'sep31',
  });

  // Baseline: both score 100 -> static priority selects anchor-primary.
  assert.equal(registry.resolveCorridor('USD:NGN').anchor.id, 'anchor-primary');

  // Primary suffers elevated SEP-31 errors and high settlement latency.
  for (let i = 0; i < 6; i += 1) {
    registry.recordSettlementOutcome('anchor-primary', { success: false, latencyMs: 25000, errorCode: 'sep31_502' });
  }
  for (let i = 0; i < 4; i += 1) {
    registry.recordSettlementOutcome('anchor-primary', { success: true, latencyMs: 18000 });
  }
  for (let i = 0; i < 10; i += 1) {
    registry.recordSettlementOutcome('anchor-secondary', { success: true, latencyMs: 1200 });
  }

  const dynamicRoute = registry.resolveCorridor('USD:NGN');
  assert.equal(dynamicRoute.anchor.id, 'anchor-secondary');
  assert.equal(dynamicRoute.alternatives[0].id, 'anchor-primary');
  assert.equal(dynamicRoute.alternatives[0].degraded, true);

  // Manual operator override pins anchor-primary to priority 1 -> honoured while still eligible.
  registry.setOperatorOverride('anchor-primary', {
    pinnedPriority: 1,
    reason: 'contractual_settlement_window',
    updatedBy: 'ops-admin',
  });
  const pinnedRoute = registry.resolveCorridor('USD:NGN');
  assert.equal(pinnedRoute.anchor.id, 'anchor-primary');
  assert.equal(pinnedRoute.anchor.operatorOverride.pinnedPriority, 1);

  // Clearing operator override immediately returns traffic to the healthier secondary anchor.
  registry.clearOperatorOverride('anchor-primary');
  assert.equal(registry.resolveCorridor('USD:NGN').anchor.id, 'anchor-secondary');
});

test('never routes to SUSPENDED anchors or anchors failing TOML hash verification (even with operator priority pin)', async () => {
  const validToml = 'VERSION="2.0.0"\nSIGNING_KEY="GABC"\n';
  const tamperedToml = 'VERSION="2.0.0"\nSIGNING_KEY="GEVIL"\n';
  const expectedHash = crypto.createHash('sha256').update(validToml).digest('hex');

  const httpClient = {
    get: async (url) => {
      if (url.includes('tampered.example/.well-known/stellar.toml')) {
        return { status: 200, data: tamperedToml };
      }
      if (url.includes('healthy.example/.well-known/stellar.toml')) {
        return { status: 200, data: validToml };
      }
      return { status: 200, data: { status: 'ok' } };
    },
  };

  const registry = new AnchorRegistry({ httpClient });

  // 1. Suspended anchor (even if /info passes and operator pins priority 1)
  registry.registerAnchor({
    id: 'anchor-suspended',
    baseUrl: 'https://suspended.example',
    corridors: ['USD:KES'],
    priority: 1,
    status: 'SUSPENDED',
  });
  registry.setOperatorOverride('anchor-suspended', { pinnedPriority: 1, status: 'SUSPENDED' });
  await registry.checkAnchorHealth('anchor-suspended');
  assert.equal(registry.getAnchor('anchor-suspended').status, ANCHOR_STATUS.SUSPENDED);
  assert.equal(registry.getAnchor('anchor-suspended').healthScore, 0);
  assert.equal(registry.getAnchor('anchor-suspended').eligibleForRouting, false);

  // 2. Anchor whose TOML hash verification fails (even with priority pin)
  registry.registerAnchor({
    id: 'anchor-tampered',
    baseUrl: 'https://tampered.example',
    corridors: ['USD:KES'],
    priority: 2,
    expectedTomlHash: expectedHash,
  });
  registry.setOperatorOverride('anchor-tampered', { pinnedPriority: 2 });
  const tamperedSnap = await registry.verifyAnchorToml('anchor-tampered');
  assert.equal(tamperedSnap.toml.hashValid, false);
  assert.equal(tamperedSnap.healthScore, 0);
  assert.equal(tamperedSnap.eligibleForRouting, false);

  // 3. Healthy verified anchor at lower static priority 50
  registry.registerAnchor({
    id: 'anchor-healthy',
    baseUrl: 'https://healthy.example',
    corridors: ['USD:KES'],
    priority: 50,
    expectedTomlHash: expectedHash,
  });
  const healthySnap = await registry.verifyAnchorToml('anchor-healthy');
  assert.equal(healthySnap.toml.hashValid, true);
  assert.equal(healthySnap.healthScore, 100);

  const route = registry.resolveCorridor('USD:KES');
  assert.equal(route.available, true);
  assert.equal(route.fallbackUsed, false);
  assert.equal(route.anchor.id, 'anchor-healthy');
  assert.deepEqual(route.alternatives, []);

  // If the only healthy anchor is suspended too, corridor falls back to secondary rail — NEVER to suspended/tampered!
  registry.setOperatorOverride('anchor-healthy', { status: 'SUSPENDED', reason: 'compliance_hold' });
  const fallback = registry.resolveCorridor('USD:KES', { fallbackRail: 'stellar' });
  assert.equal(fallback.fallbackUsed, true);
  assert.equal(fallback.anchor, null);
  assert.equal(fallback.rail, 'stellar');
});
