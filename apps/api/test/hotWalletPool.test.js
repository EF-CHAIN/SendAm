'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const StellarSdk = require('@stellar/stellar-sdk');

const {
  HotWalletPool,
  BalanceCapExceededError,
  LowLiquidityAlertError,
} = require('../src/wallet/hotWalletPool');

const NETWORK_PASSPHRASE = StellarSdk.Networks.TESTNET;

test('HotWalletPool - initialization and balance cap enforcement', () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();
  const coldSigner3 = StellarSdk.Keypair.random();

  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2, coldSigner3],
    coldStorageThreshold: 2,
    poolSize: 3,
    maxBalanceXlm: 500.0,
    targetReplenishXlm: 200.0,
  });

  const status = pool.getStatus();
  assert.equal(status.poolSize, 3);
  assert.equal(status.maxBalanceCapXlm, 500.0);
  assert.equal(status.activeWallets.length, 3);

  // Every wallet must strictly adhere to the < 500 XLM cap
  for (const wallet of status.activeWallets) {
    assert.ok(wallet.balanceXlm <= 500.0, `Wallet balance ${wallet.balanceXlm} must be <= 500 XLM`);
    assert.equal(wallet.balanceXlm, 200.0);
  }

  // Reject initializing a wallet that exceeds the max balance cap
  assert.throws(
    () => {
      new HotWalletPool({
        coldStoragePublicKey: coldSigner1.publicKey(),
        coldStorageSigners: [coldSigner1, coldSigner2],
        maxBalanceXlm: 500.0,
        initialWallets: [
          { secret: StellarSdk.Keypair.random().secret(), balanceXlm: 550.0 },
        ],
      });
    },
    BalanceCapExceededError
  );
});

test('HotWalletPool - automated alert on low liquidity', async () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();

  const alerts = [];
  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    minBalanceXlm: 50.0,
    targetReplenishXlm: 150.0,
    onAlert: (alert) => alerts.push(alert),
    initialWallets: [
      { secret: StellarSdk.Keypair.random().secret(), balanceXlm: 100.0 },
    ],
  });

  // Acquire the wallet
  const leased = await pool.acquireWallet({ minAmountXlm: 60.0 });
  assert.equal(leased.balanceXlm, 100.0);

  // Release with 60 XLM deducted, leaving 40 XLM (< 50 XLM safety threshold)
  await pool.releaseWallet(leased.id, { amountDeductedXlm: 60.0 });

  // Verify that an automated low-liquidity alert fired!
  const lowLiquidityAlert = alerts.find((a) => a.type === 'low_liquidity');
  assert.ok(lowLiquidityAlert, 'Low liquidity alert must fire when balance drops below 50 XLM');
  assert.equal(lowLiquidityAlert.payload.walletId, leased.id);
  assert.equal(lowLiquidityAlert.payload.thresholdXlm, 50.0);

  // Verify automated replenishment brought it back to target
  const status = pool.getStatus();
  const wallet = status.activeWallets.find((w) => w.id === leased.id);
  assert.equal(wallet.balanceXlm, 150.0);
  assert.ok(status.replenishmentsCount >= 1);
});

test('HotWalletPool - multi-sig replenishment from cold storage (2-of-3 threshold)', async () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();
  const coldSigner3 = StellarSdk.Keypair.random();

  let submittedTransaction = null;
  const mockServer = {
    loadAccount: async (publicKey) => {
      const acc = new StellarSdk.Account(publicKey, '1000');
      acc.balances = [{ asset_type: 'native', balance: '10000.0000000' }];
      return acc;
    },
    submitTransaction: async (tx) => {
      submittedTransaction = tx;
      return { hash: tx.hash().toString('hex') };
    },
  };

  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2, coldSigner3],
    coldStorageThreshold: 2,
    server: mockServer,
    networkPassphrase: NETWORK_PASSPHRASE,
    minBalanceXlm: 50.0,
    targetReplenishXlm: 250.0,
    maxBalanceXlm: 500.0,
    initialWallets: [
      { secret: StellarSdk.Keypair.random().secret(), balanceXlm: 20.0 }, // Starts below 50 XLM
    ],
  });

  const statusBefore = pool.getStatus();
  const walletId = statusBefore.activeWallets[0].id;

  // Replenish wallet
  const result = await pool.replenishWallet(walletId);
  assert.equal(result.replenished, true);
  assert.equal(result.amountXlm, 230.0); // 20 + 230 = 250
  assert.equal(result.newBalanceXlm, 250.0);

  // Assert multi-sig transaction was submitted with at least 2 signatures
  assert.ok(submittedTransaction, 'Transaction must have been submitted to server');
  assert.ok(submittedTransaction.signatures.length >= 2, 'Must have at least 2 signatures for 2-of-3 quorum');

  // Verify capped at maxBalanceXlm
  assert.ok(result.newBalanceXlm <= 500.0, 'Balance must remain <= 500 XLM');
});

test('HotWalletPool - rotation of ephemeral hot wallets', async () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();

  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    poolSize: 2,
    targetReplenishXlm: 100.0,
  });

  const initialStatus = pool.getStatus();
  const walletToRotate = initialStatus.activeWallets[0];

  const rotated = await pool.rotateWallet(walletToRotate.id);
  assert.notEqual(rotated.id, walletToRotate.id);
  assert.notEqual(rotated.publicKey, walletToRotate.publicKey);
  assert.equal(rotated.balanceXlm, 100.0);

  const updatedStatus = pool.getStatus();
  assert.equal(updatedStatus.activeWallets.length, 2);
  const foundOld = updatedStatus.activeWallets.find((w) => w.id === walletToRotate.id);
  assert.equal(foundOld, undefined, 'Retired wallet must not be in active wallets');
});

test('HotWalletPool - checkPoolHealth triggers alerts and replenishes low wallets', async () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();

  const alerts = [];
  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    minBalanceXlm: 50.0,
    targetReplenishXlm: 200.0,
    onAlert: (alert) => alerts.push(alert),
    initialWallets: [
      { secret: StellarSdk.Keypair.random().secret(), balanceXlm: 30.0 }, // low
      { secret: StellarSdk.Keypair.random().secret(), balanceXlm: 150.0 }, // healthy
      { secret: StellarSdk.Keypair.random().secret(), balanceXlm: 10.0 }, // low
    ],
  });

  const health = await pool.checkPoolHealth();
  assert.equal(health.totalWallets, 3);
  assert.equal(health.lowLiquidityWallets.length, 2);
  assert.equal(health.replenishedCount, 2);

  // Check alerts fired for each low wallet
  const lowAlerts = alerts.filter((a) => a.type === 'low_liquidity');
  assert.equal(lowAlerts.length, 2);

  // Check all wallets now healthy
  const status = pool.getStatus();
  for (const w of status.activeWallets) {
    assert.ok(w.balanceXlm >= 50.0, 'All wallets should now have balance >= 50 XLM');
    assert.ok(w.balanceXlm <= 500.0, 'All wallets must remain <= 500 XLM');
  }
});

// ── Balance-aware weighted selection & low-water sweep alerts (#1379) ────

test('HotWalletPool - balanced pool distributes weighted USDC selection evenly across healthy wallets', () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();

  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    minXlmReserve: 5.0,
    minUsdcBalance: 100.0,
    initialWallets: [
      { id: 'w-1', balanceXlm: 50.0, balanceUsdc: 500.0 },
      { id: 'w-2', balanceXlm: 50.0, balanceUsdc: 500.0 },
      { id: 'w-3', balanceXlm: 50.0, balanceUsdc: 500.0 },
    ],
  });

  const draws = [0.05, 0.5, 0.95];
  const pickedIds = draws.map((r) =>
    pool.selectWeightedWallet({ payoutAmount: 100.0, asset: 'USDC', random: () => r }).wallet.id,
  );
  assert.deepEqual(pickedIds, ['w-1', 'w-2', 'w-3']);

  const sample = pool.selectWeightedWallet({ payoutAmount: 100.0, asset: 'USDC', random: () => 0.1 });
  assert.equal(sample.eligibleCount, 3);
  assert.equal(sample.skippedCount, 0);
  assert.ok(Math.abs(sample.probability - (1 / 3)) < 1e-6);
});

test('HotWalletPool - skewed pool skips under-funded or reserve-short wallets and prefers highest headroom', async () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();

  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    minXlmReserve: 5.0,
    minUsdcBalance: 100.0,
    initialWallets: [
      { id: 'w-empty-usdc', balanceXlm: 100.0, balanceUsdc: 40.0 },    // below 250 USDC payout -> skipped
      { id: 'w-low-xlm', balanceXlm: 3.0, balanceUsdc: 1000.0 },       // below 5 XLM reserve -> skipped
      { id: 'w-modest', balanceXlm: 20.0, balanceUsdc: 300.0 },        // eligible, small headroom (50 USDC)
      { id: 'w-ample', balanceXlm: 100.0, balanceUsdc: 2000.0 },       // eligible, huge headroom (1750 USDC)
    ],
  });

  // 95% of probability mass goes to w-ample; skippedCount must be 2
  const selection = pool.selectWeightedWallet({
    payoutAmount: 250.0,
    asset: 'USDC',
    random: () => 0.5,
  });
  assert.equal(selection.wallet.id, 'w-ample');
  assert.equal(selection.eligibleCount, 2);
  assert.equal(selection.skippedCount, 2);
  assert.ok(selection.probability > 0.9, `expected ample wallet to dominate weight, got ${selection.probability}`);

  // Acquiring for a large 500 USDC payout skips all 3 other wallets and picks w-ample
  const acquired = await pool.acquireWallet({ payoutAmount: 500.0, asset: 'USDC' });
  assert.equal(acquired.id, 'w-ample');
  assert.equal(acquired.skippedCount, 3);

  // Also skips XLM wallets below payoutAmount + minXlmReserve
  const xlmPool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    minXlmReserve: 5.0,
    initialWallets: [
      { id: 'xlm-exact-no-reserve', balanceXlm: 50.0 }, // 50 < 50 + 5 reserve -> skipped!
      { id: 'xlm-with-reserve', balanceXlm: 60.0 },     // 60 >= 55 -> selected!
    ],
  });
  const xlmAcquired = await xlmPool.acquireWallet({ minAmountXlm: 50.0 });
  assert.equal(xlmAcquired.id, 'xlm-with-reserve');
});

test('HotWalletPool - depleted pool rejects payout and emits low_water_rebalance alerts', async () => {
  const coldSigner1 = StellarSdk.Keypair.random();
  const coldSigner2 = StellarSdk.Keypair.random();
  const alerts = [];

  const pool = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    minXlmReserve: 5.0,
    minBalanceXlm: 50.0,
    minUsdcBalance: 200.0,
    onAlert: (alert) => alerts.push(alert),
    initialWallets: [
      { id: 'w-low-1', balanceXlm: 30.0, balanceUsdc: 50.0 },
      { id: 'w-low-2', balanceXlm: 4.0, balanceUsdc: 500.0 }, // XLM below reserve
    ],
  });

  await assert.rejects(
    () => pool.acquireWallet({ payoutAmount: 200.0, asset: 'USDC' }),
    LowLiquidityAlertError,
  );
  assert.ok(alerts.some((a) => a.type === 'low_water_rebalance'), 'must emit low_water_rebalance on depletion');

  // Sweep emits low_water_rebalance for every wallet below XLM or USDC threshold
  alerts.length = 0;
  const sweep = pool.checkLowWaterSweep();
  assert.equal(sweep.lowWaterWallets.length, 2);
  assert.equal(sweep.alertsEmitted, 2);
  assert.equal(alerts.filter((a) => a.type === 'low_water_rebalance').length, 2);

  // Deducting USDC below minUsdcBalance during releaseWallet also emits low_water_rebalance
  const usdcAlerts = [];
  const pool2 = new HotWalletPool({
    coldStoragePublicKey: coldSigner1.publicKey(),
    coldStorageSigners: [coldSigner1, coldSigner2],
    minBalanceXlm: 20.0,
    minUsdcBalance: 100.0,
    onAlert: (alert) => usdcAlerts.push(alert),
    initialWallets: [
      { id: 'w-usdc', balanceXlm: 100.0, balanceUsdc: 150.0 },
    ],
  });
  const leased = await pool2.acquireWallet({ payoutAmount: 80.0, asset: 'USDC' });
  await pool2.releaseWallet(leased.id, { amountDeductedUsdc: 80.0 });
  const rebalanceAlert = usdcAlerts.find((a) => a.type === 'low_water_rebalance');
  assert.ok(rebalanceAlert, 'releasing below minUsdcBalance must fire low_water_rebalance');
  assert.equal(rebalanceAlert.payload.lowUsdc, true);
  assert.equal(rebalanceAlert.payload.balanceUsdc, 70.0);
});
