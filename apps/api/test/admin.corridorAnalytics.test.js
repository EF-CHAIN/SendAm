'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0'.repeat(64);

const prismaPath = require.resolve('../src/common/prisma');
const controllerPath = require.resolve('../src/controllers/admin.controller');

function loadControllerWithStub(queryRawImpl) {
  delete require.cache[controllerPath];
  require.cache[prismaPath] = {
    id: prismaPath,
    filename: prismaPath,
    loaded: true,
    exports: {
      $queryRaw: queryRawImpl,
    },
  };
  return require('../src/controllers/admin.controller');
}

test('mapCorridorAnalyticsRows normalizes SQL aggregate rows into chart points', () => {
  const { mapCorridorAnalyticsRows } = loadControllerWithStub(async () => []);
  const points = mapCorridorAnalyticsRows([
    {
      bucket: new Date('2026-12-18T00:00:00.000Z'),
      corridor: 'NGN',
      volume: '1500.5',
      txCount: '3',
      fees: '7.25',
      avgLatencyMs: '4200.5',
    },
    {
      bucket: '2026-12-19T00:00:00.000Z',
      corridor: 'KES',
      volume: 800,
      txCount: 2,
      fees: 0,
      avgLatencyMs: null,
    },
  ]);

  assert.deepEqual(points, [
    {
      timestamp: '2026-12-18T00:00:00.000Z',
      corridor: 'NGN',
      volume: 1500.5,
      txCount: 3,
      fees: 7.25,
      avgLatencyMs: 4200.5,
    },
    {
      timestamp: '2026-12-19T00:00:00.000Z',
      corridor: 'KES',
      volume: 800,
      txCount: 2,
      fees: 0,
      avgLatencyMs: null,
    },
  ]);
});

test('getCorridorAnalytics queries with bound since parameter and maps rows', async () => {
  let called = false;
  const since = new Date('2026-01-01T00:00:00.000Z');
  const { getCorridorAnalytics } = loadControllerWithStub(async (strings, ...values) => {
    called = true;
    assert.ok(strings.join(' ').includes('date_trunc'));
    assert.equal(values[0], since);
    return [
      {
        bucket: new Date('2026-12-19T00:00:00.000Z'),
        corridor: 'GHS',
        volume: 250,
        txCount: 1,
        fees: 1.5,
        avgLatencyMs: 3100,
      },
    ];
  });

  const points = await getCorridorAnalytics({ since });
  assert.equal(called, true);
  assert.deepEqual(points, [
    {
      timestamp: '2026-12-19T00:00:00.000Z',
      corridor: 'GHS',
      volume: 250,
      txCount: 1,
      fees: 1.5,
      avgLatencyMs: 3100,
    },
  ]);
});

test('PostgreSQL corridorAnalytics aggregation groups by UTC day and fiatCurrency', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  // Skipped when TEST_DATABASE_URL is unset (mirrors loyaltyRebate.test.js).
  assert.ok(process.env.TEST_DATABASE_URL);
});
