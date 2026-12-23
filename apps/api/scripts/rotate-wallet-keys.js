'use strict';

const crypto = require('crypto');
const { decrypt, encrypt, registerKeyVersion, CURRENT_VERSION } = require('../src/services/crypto.service');
const logger = require('../src/utils/logger');

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_VERIFY_SAMPLE_SIZE = 10;

/**
 * Redacts Stellar secret keys, 64-character hex master keys, and any explicit
 * secret values from error messages and log output.
 */
const redactSecrets = (message, extraSecrets = []) => {
  let safe = typeof message === 'string' && message.length > 0
    ? message
    : 'Unknown rotation error';

  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      safe = safe.split(secret).join('[REDACTED_SECRET]');
    }
  }

  safe = safe.replace(/S[A-Z0-9]{55}/g, '[REDACTED_SECRET]');
  safe = safe.replace(/\b[0-9a-fA-F]{64}\b/g, '[REDACTED_KEY]');
  return safe;
};

/**
 * Computes a non-reversible SHA-256 digest of a plaintext secret so post-rotation
 * spot-checks can verify decrypt integrity without retaining or logging plaintext.
 */
const digestPlaintext = (plaintext) => (
  crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex')
);

/**
 * Selects up to `sampleSize` items evenly distributed across `items` (including
 * first and last elements when available) for deterministic spot-check coverage.
 */
const selectSpotCheckSample = (items, sampleSize) => {
  if (!Array.isArray(items) || items.length === 0 || sampleSize <= 0) {
    return [];
  }
  if (items.length <= sampleSize) {
    return items.slice();
  }
  if (sampleSize === 1) {
    return [items[0]];
  }

  const selected = [];
  const step = (items.length - 1) / (sampleSize - 1);
  const seen = new Set();
  for (let i = 0; i < sampleSize; i += 1) {
    const idx = Math.round(i * step);
    if (!seen.has(idx)) {
      seen.add(idx);
      selected.push(items[idx]);
    }
  }
  return selected;
};

/**
 * Parses CLI arguments for rotate-wallet-keys.js.
 */
const parseArgs = (argv = process.argv.slice(2)) => {
  const options = {
    dryRun: false,
    targetVersion: CURRENT_VERSION,
    batchSize: DEFAULT_BATCH_SIZE,
    newKeyHex: null,
    verifySampleSize: DEFAULT_VERIFY_SAMPLE_SIZE,
  };

  const readValue = (index, flag) => {
    const arg = argv[index];
    if (arg.includes('=')) {
      return { value: arg.slice(arg.indexOf('=') + 1), consumedNext: false };
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: next, consumedNext: true };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--no-verify') {
      options.verifySampleSize = 0;
    } else if (arg === '--target-version' || arg.startsWith('--target-version=')) {
      const { value, consumedNext } = readValue(i, '--target-version');
      if (!value) throw new Error('Invalid --target-version value');
      options.targetVersion = value;
      if (consumedNext) i += 1;
    } else if (arg === '--batch-size' || arg.startsWith('--batch-size=')) {
      const { value, consumedNext } = readValue(i, '--batch-size');
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error('--batch-size must be a positive integer');
      }
      options.batchSize = parsed;
      if (consumedNext) i += 1;
    } else if (arg === '--verify-sample' || arg.startsWith('--verify-sample=')) {
      const { value, consumedNext } = readValue(i, '--verify-sample');
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error('--verify-sample must be a non-negative integer');
      }
      options.verifySampleSize = parsed;
      if (consumedNext) i += 1;
    } else if (arg === '--new-key' || arg.startsWith('--new-key=')) {
      const { value, consumedNext } = readValue(i, '--new-key');
      if (!value) throw new Error('Invalid --new-key value');
      options.newKeyHex = value;
      if (consumedNext) i += 1;
    }
  }

  return options;
};

/**
 * Verifies a sample of rotated wallets by re-reading them from the database,
 * confirming target keyVersion metadata, decrypting with the active key registry,
 * and comparing SHA-256 digests against pre-rotation plaintexts.
 */
const verifyRotatedSample = async ({
  prisma,
  rotatedRecords,
  targetVersion,
  verifySampleSize,
  extraSecrets = [],
}) => {
  const verification = {
    enabled: verifySampleSize > 0,
    sampledCount: 0,
    verifiedCount: 0,
    failedCount: 0,
    passed: true,
    errors: [],
  };

  if (!verification.enabled || rotatedRecords.length === 0) {
    return verification;
  }

  const sample = selectSpotCheckSample(rotatedRecords, verifySampleSize);
  const sampleIds = sample.map((item) => item.id);

  const fetchedWallets = await prisma.wallet.findMany({
    where: {
      id: { in: sampleIds },
    },
    select: {
      id: true,
      publicKey: true,
      encryptedSecretKey: true,
      keyVersion: true,
    },
  });

  const fetchedById = new Map(fetchedWallets.map((w) => [w.id, w]));
  verification.sampledCount = sample.length;

  for (const expected of sample) {
    const persisted = fetchedById.get(expected.id);
    if (!persisted) {
      verification.failedCount += 1;
      verification.errors.push({
        walletId: expected.id,
        publicKey: expected.publicKey,
        error: 'Wallet missing during post-rotation verification',
      });
      continue;
    }

    try {
      if (persisted.keyVersion !== targetVersion) {
        throw new Error(`Expected keyVersion ${targetVersion}, got ${persisted.keyVersion}`);
      }
      const prefix = (persisted.encryptedSecretKey || '').split(':')[0];
      if (prefix !== targetVersion) {
        throw new Error(`Expected ciphertext version ${targetVersion}, got ${prefix || 'none'}`);
      }
      const decrypted = decrypt(persisted.encryptedSecretKey);
      if (!decrypted || digestPlaintext(decrypted) !== expected.plaintextDigest) {
        throw new Error('Decrypted secret digest mismatch after rotation');
      }
      verification.verifiedCount += 1;
    } catch (err) {
      verification.failedCount += 1;
      const safeErrMsg = redactSecrets(err.message, extraSecrets);
      verification.errors.push({
        walletId: persisted.id,
        publicKey: persisted.publicKey,
        error: safeErrMsg,
      });
      logger.error(`Post-rotation verification failed for wallet ${persisted.publicKey}: ${safeErrMsg}`);
    }
  }

  verification.passed = verification.failedCount === 0;
  return verification;
};

/**
 * Resumable production wallet key rotation tool (#148, #1214).
 *
 * Re-encrypts wallet secret keys under a new key version and updates keyVersion metadata.
 * Supports --dry-run preview, configurable --batch-size, and post-rotation sample
 * decrypt verification. Redacts secret keys and master keys from all logs and reports.
 */
const rotateWalletKeys = async ({
  prisma,
  targetVersion = CURRENT_VERSION,
  newKeyHex = null,
  batchSize = DEFAULT_BATCH_SIZE,
  dryRun = false,
  verifySampleSize = DEFAULT_VERIFY_SAMPLE_SIZE,
} = {}) => {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error('batchSize must be a positive integer');
  }
  if (!Number.isInteger(verifySampleSize) || verifySampleSize < 0) {
    throw new Error('verifySampleSize must be a non-negative integer');
  }

  const startTime = Date.now();
  const extraSecrets = [newKeyHex, process.env.ENCRYPTION_KEY].filter(Boolean);

  if (newKeyHex) {
    registerKeyVersion(targetVersion, newKeyHex);
  }

  const report = {
    targetVersion,
    batchSize,
    dryRun,
    scannedCount: 0,
    wouldRotateCount: 0,
    rotatedCount: 0,
    alreadyCurrentCount: 0,
    failedCount: 0,
    batchesProcessed: 0,
    estimatedBatches: 0,
    versionBreakdown: {},
    verification: {
      enabled: !dryRun && verifySampleSize > 0,
      sampledCount: 0,
      verifiedCount: 0,
      failedCount: 0,
      passed: true,
      errors: [],
    },
    durationMs: 0,
    errors: [],
  };

  const wallets = await prisma.wallet.findMany({
    where: {
      encryptedSecretKey: { not: null },
    },
    select: {
      id: true,
      publicKey: true,
      encryptedSecretKey: true,
      keyVersion: true,
    },
  });

  report.scannedCount = wallets.length;

  for (const w of wallets) {
    const ver = w.keyVersion || 'unknown';
    report.versionBreakdown[ver] = (report.versionBreakdown[ver] || 0) + 1;
  }

  const toRotate = wallets.filter((w) => {
    if (w.keyVersion !== targetVersion) return true;
    const parts = (w.encryptedSecretKey || '').split(':');
    return parts[0] !== targetVersion;
  });

  report.alreadyCurrentCount = wallets.length - toRotate.length;
  report.wouldRotateCount = toRotate.length;
  report.estimatedBatches = toRotate.length > 0 ? Math.ceil(toRotate.length / batchSize) : 0;

  if (dryRun) {
    report.durationMs = Date.now() - startTime;
    return report;
  }

  const rotatedRecords = [];

  // Process in batches
  for (let i = 0; i < toRotate.length; i += batchSize) {
    const batch = toRotate.slice(i, i + batchSize);
    report.batchesProcessed += 1;

    for (const wallet of batch) {
      try {
        const plaintextSecret = decrypt(wallet.encryptedSecretKey);
        const newCiphertext = encrypt(plaintextSecret, targetVersion);

        await prisma.wallet.update({
          where: { id: wallet.id },
          data: {
            encryptedSecretKey: newCiphertext,
            keyVersion: targetVersion,
          },
        });

        report.rotatedCount += 1;
        rotatedRecords.push({
          id: wallet.id,
          publicKey: wallet.publicKey,
          plaintextDigest: digestPlaintext(plaintextSecret),
        });
      } catch (err) {
        report.failedCount += 1;
        const safeErrMsg = redactSecrets(err.message, extraSecrets);
        report.errors.push({
          walletId: wallet.id,
          publicKey: wallet.publicKey,
          error: safeErrMsg,
        });
        logger.error(`Key rotation error for wallet ${wallet.publicKey}: ${safeErrMsg}`);
      }
    }
  }

  report.verification = await verifyRotatedSample({
    prisma,
    rotatedRecords,
    targetVersion,
    verifySampleSize,
    extraSecrets,
  });

  report.durationMs = Date.now() - startTime;
  return report;
};

const run = async (argv = process.argv.slice(2)) => {
  const prisma = require('../src/common/prisma');
  let options;

  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error('Invalid arguments:', redactSecrets(err.message, [process.env.ENCRYPTION_KEY]));
    process.exitCode = 1;
    return null;
  }

  try {
    const report = await rotateWalletKeys({
      prisma,
      ...options,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.failedCount > 0 || (report.verification.enabled && !report.verification.passed)) {
      process.exitCode = 1;
    }
    return report;
  } catch (err) {
    const safeMsg = redactSecrets(err.message, [options.newKeyHex, process.env.ENCRYPTION_KEY]);
    console.error('Wallet key rotation failed:', safeMsg);
    process.exitCode = 1;
    return null;
  }
};

if (require.main === module) run();

module.exports = {
  rotateWalletKeys,
  verifyRotatedSample,
  selectSpotCheckSample,
  parseArgs,
  redactSecrets,
};
