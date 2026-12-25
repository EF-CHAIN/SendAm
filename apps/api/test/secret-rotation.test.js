const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const srcRoot = path.resolve(__dirname, '../src');

const injectMock = (relFromSrc, factory) => {
  const abs = path.resolve(srcRoot, `${relFromSrc}.js`);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports: factory() };
};

let rotations = [];
injectMock('common/prisma', () => ({
  secretRotation: {
    create: async (data) => {
      const row = { id: `rot-${Date.now()}`, ...data.data };
      rotations.push(row);
      return row;
    },
    findMany: async () => rotations,
  },
}));
injectMock('common/audit.service', () => ({ writeAuditLog: async () => {} }));

const {
  SECRET_CATEGORIES,
  ROTATION_CADENCE_DAYS,
  ROTATION_OWNERS,
  generateSecretValue,
  getSecretHash,
  getRotationDueDate,
  isRotationExpiringSoon,
  rotateSecret,
  getRotationStatus,
} = require('../src/services/secret-rotation.service');

describe('secret-rotation.service', () => {
  beforeEach(() => {
    rotations = [];
  });

  test('SECRET_CATEGORIES lists all supported categories', () => {
    assert.ok(Object.keys(SECRET_CATEGORIES).length > 0);
    assert.ok(SECRET_CATEGORIES.ENCRYPTION_KEY);
    assert.ok(SECRET_CATEGORIES.JWT_SECRET);
  });

  test('ROTATION_CADENCE_DAYS has an entry for every category', () => {
    for (const cat of Object.keys(SECRET_CATEGORIES)) {
      assert.ok(ROTATION_CADENCE_DAYS[cat], `Missing cadence for ${cat}`);
    }
  });

  test('ROTATION_OWNERS has an owner for every category', () => {
    for (const cat of Object.keys(SECRET_CATEGORIES)) {
      assert.ok(ROTATION_OWNERS[cat], `Missing owner for ${cat}`);
    }
  });

  test('generateSecretValue returns a hex string', () => {
    const val = generateSecretValue();
    assert.ok(/^[0-9a-f]+$/.test(val));
    assert.ok(val.length > 0);
  });

  test('getSecretHash returns a stable 16-char hex', () => {
    const h1 = getSecretHash('my-secret');
    const h2 = getSecretHash('my-secret');
    assert.strictEqual(h1, h2);
    assert.strictEqual(h1.length, 16);
  });

  test('getRotationDueDate returns future date for recently rotated secret', () => {
    const rotatedAt = new Date();
    const due = getRotationDueDate('ENCRYPTION_KEY', rotatedAt);
    assert.ok(due > new Date(), `due ${due.toISOString()} should be after now`);
  });

  test('getRotationDueDate returns future date even for old rotation', () => {
    const rotatedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const due = getRotationDueDate('ENCRYPTION_KEY', rotatedAt);
    assert.ok(due > new Date(), `due ${due.toISOString()} should be after now`);
  });

  test('isRotationExpiringSoon returns true for dates within warning window', () => {
    const soon = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
    assert.strictEqual(isRotationExpiringSoon(soon, 30), true);
  });

  test('isRotationExpiringSoon returns false for distant dates', () => {
    const far = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
    assert.strictEqual(isRotationExpiringSoon(far, 30), false);
  });

  test('rotateSecret creates a rotation record', async () => {
    const result = await rotateSecret({ category: 'ENCRYPTION_KEY', newValue: 'new-secret-value', rotatedBy: 'admin-1' });
    assert.strictEqual(result.category, 'ENCRYPTION_KEY');
    assert.ok(result.hash);
    assert.ok(result.expiresAt);
  });

  test('rotateSecret throws for unknown category', async () => {
    await assert.rejects(() => rotateSecret({ category: 'UNKNOWN', newValue: 'x', rotatedBy: 'system' }), { statusCode: 400 });
  });

  test('getRotationStatus returns rotations and health', async () => {
    await rotateSecret({ category: 'ENCRYPTION_KEY', newValue: 'secret-1', rotatedBy: 'system' });
    const status = await getRotationStatus();
    assert.ok(Array.isArray(status.rotations));
    assert.strictEqual(status.rotations.length, 1);
    assert.ok(Array.isArray(status.health));
  });
});

describe('secret-rotation job wiring (#1234)', () => {
  const savedCache = new Map();
  const mockPaths = [
    'queues/queue.service',
    'jobs/secret-rotation.job',
    'jobs/index',
    'jobs/whatsapp.jobs',
    'jobs/deposits.jobs',
    'jobs/audit.jobs',
    'jobs/reconcileLedger.job',
    'payment/recurringPayments',
    'whatsapp/pendingClaim',
    'services/whatsapp.service',
    'jobs/purgeQueueHistory.job',
    'jobs/messaging.jobs',
    'jobs/sep24Poll.job',
    'observability/alertDeliveryTest.service',
    'jobs/generateReceipt.job',
    'services/partnerWebhooks',
    'payment/batchSettlement',
    'payment/refundEngine',
    'jobs/keyRotation.job',
    'config/env',
  ];

  const absOf = (relFromSrc) => path.resolve(srcRoot, `${relFromSrc}.js`);

  const setMock = (relFromSrc, exports) => {
    const abs = absOf(relFromSrc);
    if (!savedCache.has(abs)) savedCache.set(abs, require.cache[abs]);
    require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
  };

  afterEach(() => {
    for (const rel of mockPaths) {
      const abs = absOf(rel);
      if (savedCache.has(abs)) {
        const orig = savedCache.get(abs);
        if (orig) require.cache[abs] = orig;
        else delete require.cache[abs];
      } else {
        delete require.cache[abs];
      }
    }
    savedCache.clear();
  });

  const loadJobsWithFakes = ({ lockDurationMs = 30000 } = {}) => {
    const processors = new Map();
    const enqueued = [];
    let healthChecks = 0;
    const rotateCalls = [];

    setMock('queues/queue.service', {
      enqueue: async (queueName, jobName, data, opts) => {
        enqueued.push({ queueName, jobName, data, opts });
        return { id: opts?.jobId };
      },
      registerProcessor: (queueName, handler) => {
        processors.set(queueName, handler);
        return { name: queueName };
      },
    });
    setMock('jobs/secret-rotation.job', {
      JOB_NAME: 'secret-rotation-health-check',
      runRotationHealthCheck: async () => {
        healthChecks += 1;
        return { checked: 2, critical: 0, warning: 0, results: [] };
      },
      rotateCategorySecret: async (payload) => {
        rotateCalls.push(payload);
        return { category: payload.category };
      },
    });
    setMock('jobs/keyRotation.job', {
      KEY_ROTATION_JOB_NAME: 'wallet-key-rotation',
      registerKeyRotationJob: (register) => register('wallet-key-rotation', async () => ({})),
    });
    setMock('config/env', {
      worker: { lockDurationMs },
      alertDeliveryTest: { intervalMs: 0 },
      stellar: { sep24PollIntervalMs: 0 },
    });

    const noopPoller = () => ({ stop: () => {} });
    setMock('jobs/whatsapp.jobs', { registerWhatsAppJobs: () => ({}) });
    setMock('jobs/deposits.jobs', { startDepositPoller: noopPoller });
    setMock('jobs/audit.jobs', { startAuditPoller: noopPoller });
    setMock('jobs/reconcileLedger.job', { startLedgerReconciliationScheduler: noopPoller });
    setMock('payment/recurringPayments', { startRecurringPaymentScheduler: noopPoller });
    setMock('whatsapp/pendingClaim', { startClaimNotificationScheduler: noopPoller });
    setMock('services/whatsapp.service', { sendTextMessage: async () => {} });
    setMock('jobs/purgeQueueHistory.job', { startQueueHistoryPurge: noopPoller });
    setMock('jobs/messaging.jobs', { startWebhookInboxDrain: noopPoller, startOutboxReconciler: noopPoller });
    setMock('jobs/sep24Poll.job', { startSep24Poller: noopPoller });
    setMock('observability/alertDeliveryTest.service', { startAlertDeliveryTestPoller: noopPoller });
    setMock('jobs/generateReceipt.job', { processReceiptJob: async () => {}, QUEUE_NAME: 'receipts' });
    setMock('services/partnerWebhooks', { processPartnerWebhookJob: async () => {}, QUEUE_NAME: 'partner-webhooks' });
    setMock('payment/batchSettlement', { processBatchSettlementJob: async () => {}, QUEUE_NAME: 'batch-settlements' });
    setMock('payment/refundEngine', { processPaymentReversalJob: async () => {}, QUEUE_NAME: 'payment-reversals' });

    delete require.cache[absOf('jobs/index')];
    const jobsModule = require('../src/jobs/index');
    return {
      jobsModule,
      processors,
      enqueued,
      getHealthChecks: () => healthChecks,
      rotateCalls,
    };
  };

  test('scheduled health-check job routes to the registered processor and runs runRotationHealthCheck', async () => {
    const { jobsModule, processors, enqueued, getHealthChecks } = loadJobsWithFakes({ lockDurationMs: 15000 });
    const { startRotationScheduler } = jobsModule.registerSecretRotationJobs();

    await startRotationScheduler();

    assert.strictEqual(enqueued.length, 1);
    const job = enqueued[0];
    assert.strictEqual(job.queueName, 'secret-rotation-health-check');
    assert.ok(processors.has(job.queueName), 'queue must have a registered processor');
    assert.deepStrictEqual(job.opts.repeat, { every: 30000 });

    const handler = processors.get(job.queueName);
    const result = await handler({ name: job.jobName, data: job.data });
    assert.strictEqual(getHealthChecks(), 1);
    assert.strictEqual(result.checked, 2);
  });

  test('processor dispatches rotate by data.action, falls back to job.name, and rejects unknown actions', async () => {
    const { jobsModule, processors, getHealthChecks, rotateCalls } = loadJobsWithFakes();
    jobsModule.registerSecretRotationJobs();
    const handler = processors.get('secret-rotation-health-check');

    await handler({ name: 'secret-rotation-health-check', data: { action: 'rotate', category: 'JWT_SECRET', rotatedBy: 'admin' } });
    assert.deepStrictEqual(rotateCalls, [{ category: 'JWT_SECRET', rotatedBy: 'admin' }]);

    await handler({ name: 'health-check', data: {} });
    assert.strictEqual(getHealthChecks(), 1);

    await assert.rejects(
      () => handler({ name: 'secret-rotation-health-check', data: { action: 'invalid' } }),
      /Unknown secret rotation job action: invalid/,
    );
  });

  test('starting scheduler across multiple workers uses a single fixed repeatable jobId', async () => {
    const { jobsModule, enqueued } = loadJobsWithFakes({ lockDurationMs: 30000 });
    const workerA = jobsModule.registerSecretRotationJobs();
    const workerB = jobsModule.registerSecretRotationJobs();

    await workerA.startRotationScheduler();
    await workerB.startRotationScheduler();

    assert.strictEqual(enqueued.length, 2);
    const ids = new Set(enqueued.map((j) => j.opts.jobId));
    assert.strictEqual(ids.size, 1);
    assert.strictEqual(enqueued[0].opts.jobId, jobsModule.ROTATION_HEALTH_JOB_ID);
    assert.deepStrictEqual(enqueued[0].opts.repeat, enqueued[1].opts.repeat);
    assert.deepStrictEqual(enqueued[0].opts.repeat, { every: 60000 });
  });

  test('KNOWN_QUEUES and registerJobs processorNames include both rotation queues', () => {
    const { KNOWN_QUEUES } = require('../src/observability/queueMetrics');
    assert.ok(KNOWN_QUEUES.includes('secret-rotation-health-check'));
    assert.ok(KNOWN_QUEUES.includes('wallet-key-rotation'));

    const { jobsModule } = loadJobsWithFakes();
    const runtime = jobsModule.registerJobs();
    assert.ok(runtime.processorNames.includes('secret-rotation-health-check'));
    assert.ok(runtime.processorNames.includes('wallet-key-rotation'));
    return runtime.stop();
  });
});
