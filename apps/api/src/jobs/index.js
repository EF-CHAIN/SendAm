const { registerWhatsAppJobs } = require('./whatsapp.jobs');
const { startDepositPoller } = require('./deposits.jobs');
const { startAuditPoller } = require('./audit.jobs');
const { JOB_NAME, runRotationHealthCheck, rotateCategorySecret } = require('./secret-rotation.job');
const { KEY_ROTATION_JOB_NAME, registerKeyRotationJob } = require('./keyRotation.job');
const { startLedgerReconciliationScheduler } = require('./reconcileLedger.job');
const { startRecurringPaymentScheduler } = require('../payment/recurringPayments');
const { startClaimNotificationScheduler } = require('../whatsapp/pendingClaim');
const { sendTextMessage } = require('../services/whatsapp.service');
const { startQueueHistoryPurge } = require('./purgeQueueHistory.job');
const { startWebhookInboxDrain, startOutboxReconciler } = require('./messaging.jobs');
const { startSep24Poller } = require('./sep24Poll.job');
const { startAlertDeliveryTestPoller } = require('../observability/alertDeliveryTest.service');
const { processReceiptJob, QUEUE_NAME: RECEIPT_QUEUE } = require('./generateReceipt.job');
const { processPartnerWebhookJob, QUEUE_NAME: PARTNER_WEBHOOK_QUEUE } = require('../services/partnerWebhooks');
const { processBatchSettlementJob, QUEUE_NAME: BATCH_SETTLEMENT_QUEUE } = require('../payment/batchSettlement');
const { processPaymentReversalJob, QUEUE_NAME: REVERSAL_QUEUE } = require('../payment/refundEngine');
const { enqueue, registerProcessor } = require('../queues/queue.service');
const config = require('../config/env');
const prisma = require('../common/prisma');
const logger = require('../utils/logger');

const ROTATION_HEALTH_JOB_ID = 'secret-rotation-health-check-repeatable';

const registerSecretRotationJobs = () => {
  registerProcessor(JOB_NAME, async (job, _token) => {
    const action = job?.data?.action || job?.name;
    if (action === 'health-check') {
      return runRotationHealthCheck();
    }
    if (action === 'rotate') {
      const { category, rotatedBy } = job.data || {};
      return rotateCategorySecret({ category, rotatedBy });
    }
    throw new Error(`Unknown secret rotation job action: ${action}`);
  });

  const startRotationScheduler = async () => {
    const intervalMs = (config.worker?.lockDurationMs || 30000) * 2;
    try {
      await enqueue(
        JOB_NAME,
        JOB_NAME,
        { action: 'health-check' },
        { jobId: ROTATION_HEALTH_JOB_ID, repeat: { every: intervalMs } },
      );
      logger.info('secret_rotation_scheduler_started', { intervalMs, queue: JOB_NAME, jobId: ROTATION_HEALTH_JOB_ID });
    } catch (error) {
      logger.warn('secret_rotation_schedule_failed', { error: error.message });
    }
  };

  return { startRotationScheduler };
};

const registerPartnerWebhookJobs = () => registerProcessor(PARTNER_WEBHOOK_QUEUE, (job) => processPartnerWebhookJob(job));

const registerReceiptJobs = () => registerProcessor(RECEIPT_QUEUE, (job) => processReceiptJob(job));

const registerBatchSettlementJobs = () => registerProcessor(BATCH_SETTLEMENT_QUEUE, (job) => processBatchSettlementJob(job));
const registerPaymentReversalJobs = () => registerProcessor(REVERSAL_QUEUE, (job) => processPaymentReversalJob(job));

const registerJobs = () => {
  const whatsappWorker = registerWhatsAppJobs();
  const depositPoller = startDepositPoller();
  const auditPoller = startAuditPoller();
  const rotationJobs = registerSecretRotationJobs();
  registerKeyRotationJob(registerProcessor);
  const inboxDrain = startWebhookInboxDrain();
  const outboxReconciler = startOutboxReconciler();
  const queueHistoryPurge = startQueueHistoryPurge();

  // Only start the alert delivery test poller when at least one route is
  // configured. An interval of 0 is an explicit disable signal.
  let alertDeliveryPoller = null;
  if (config.alertDeliveryTest?.intervalMs > 0) {
    alertDeliveryPoller = startAlertDeliveryTestPoller({ db: prisma, config });
  } else {
    logger.info('alert_delivery_test_poller_disabled', { reason: 'ALERT_DELIVERY_TEST_INTERVAL_MS=0' });
  }

  let sep24Poller = null;
  const sep24PollIntervalMs = Number(config.stellar?.sep24PollIntervalMs ?? 15000);
  if (sep24PollIntervalMs > 0) {
    sep24Poller = startSep24Poller({ intervalMs: sep24PollIntervalMs });
  } else {
    logger.info('sep24_poller_disabled', { reason: 'SEP24_POLL_INTERVAL_MS=0' });
  }

  registerPartnerWebhookJobs();
  registerReceiptJobs();
  registerBatchSettlementJobs();
  registerPaymentReversalJobs();
  const ledgerReconciler = startLedgerReconciliationScheduler();
  const recurringPayments = startRecurringPaymentScheduler();
  const claimNotifications = startClaimNotificationScheduler({ prisma, notify: sendTextMessage });
  return {
    whatsappWorker,
    depositPoller,
    auditPoller,
    rotationJobs,
    inboxDrain,
    outboxReconciler,
    queueHistoryPurge,
    alertDeliveryPoller,
    sep24Poller,
    ledgerReconciler,
    recurringPayments,
    claimNotifications,
    processorNames: [
      'whatsapp-inbound',
      PARTNER_WEBHOOK_QUEUE,
      RECEIPT_QUEUE,
      BATCH_SETTLEMENT_QUEUE,
      REVERSAL_QUEUE,
      JOB_NAME,
      KEY_ROTATION_JOB_NAME,
    ],
    stop: async () => {
      depositPoller.stop();
      auditPoller.stop();
      inboxDrain.stop();
      outboxReconciler.stop();
      queueHistoryPurge.stop();
      alertDeliveryPoller?.stop();
      sep24Poller?.stop();
      ledgerReconciler.stop();
      recurringPayments.stop();
      claimNotifications.stop();
    },
  };
};

module.exports = {
  ROTATION_HEALTH_JOB_ID,
  registerSecretRotationJobs,
  registerJobs,
};
