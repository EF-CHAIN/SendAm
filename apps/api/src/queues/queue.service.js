const config = require('../config/env');
const logger = require('../utils/logger');
const { getContext, runWithContext, correlationIdFrom } = require('../observability/context');
const { increment, observeDuration, setGauge } = require('../observability/metrics');
const { captureException } = require('../observability/errors');
const {
  TRACE_CONTEXT_FIELD,
  TRACE_HEADERS_FIELD,
  extractJobTraceContext,
  injectTraceContext,
  normalizeTraceCarrier,
  parseTraceparent,
  withSpan,
} = require('../observability/tracing');
const { SpanKind } = require('@opentelemetry/api');
const {
  getRedisConnection,
  getRedisStatus,
  redisIsAvailable,
  resetRedisConnection,
  bullPrefix,
} = require('../config/redis');

// Hash-tagged prefix when running against Redis Cluster; undefined otherwise.
const queuePrefix = bullPrefix(config.redis);
const prefixOpts = queuePrefix ? { prefix: queuePrefix } : {};

let Queue;
let Worker;
let connection;

try {
  ({ Queue, Worker } = require('bullmq'));
  // The connection is shared process-wide with a single configured policy
  // (TLS, reconnect backoff, command timeouts, Sentinel topology) and drives
  // disconnect/failover/recovery metrics. See src/config/redis.js.
  connection = getRedisConnection(config);
} catch (_error) {
  logger.warn('BullMQ is not installed; webhook jobs will run inline in development.');
}

const inlineProcessors = new Map();
const queues = new Map();
const workers = new Map();
// Jobs currently executing in this process (queue worker or inline fallback).
// Graceful shutdown waits for this to reach zero before closing connections.
const inFlight = new Map();

const trackInFlight = (name, delta) => {
  const next = Math.max(0, (inFlight.get(name) || 0) + delta);
  if (next === 0) inFlight.delete(name);
  else inFlight.set(name, next);
};

const getInFlightCount = (name) => (name
  ? inFlight.get(name) || 0
  : [...inFlight.values()].reduce((sum, count) => sum + count, 0));

const getQueue = (name) => {
  if (!Queue || !connection) return null;
  if (!queues.has(name)) queues.set(name, new Queue(name, { connection, ...prefixOpts }));
  return queues.get(name);
};

const { handleExhaustedJob } = require('./dlqManager');
const { bullBackoffStrategy, FULL_JITTER_BACKOFF_TYPE } = require('./retryStrategy');

const registerProcessor = (name, processor, { concurrency, lockDuration } = {}) => {
  setGauge('sendam_worker_last_successful_processing_timestamp_seconds', 0, { queue: name });
  const observedProcessor = async (job, token) => {
    const correlationId = correlationIdFrom(job.data?.correlationId || String(job.id || ''));
    const jobCarrier = normalizeTraceCarrier(job?.headers || job?.opts?.headers || job?.data) || {};
    const jobTraceId = parseTraceparent(jobCarrier.traceparent)?.traceId;
    trackInFlight(name, 1);
    return runWithContext({
      correlationId,
      jobId: job.id,
      queue: name,
      ...(jobTraceId ? { traceId: jobTraceId } : {}),
      ...(jobCarrier.traceparent ? { traceparent: jobCarrier.traceparent } : {}),
      ...(jobCarrier.tracestate ? { tracestate: jobCarrier.tracestate } : {}),
    }, async () => {
      const started = process.hrtime.bigint();
      increment('sendam_queue_jobs_total', { queue: name, status: 'active' });
      const enqueuedAt = Number(job.timestamp);
      if (Number.isFinite(enqueuedAt)) {
        const waitSeconds = Math.max(0, (Date.now() - enqueuedAt) / 1000);
        observeDuration('sendam_queue_job_age_seconds', { queue: name }, waitSeconds);
        observeDuration('bullmq_job_wait_seconds', { queue: name }, waitSeconds);
      }
      try {
        // Continue the trace that enqueued the job, so the worker span is a
        // child of the originating webhook request.
        const result = await withSpan(
          `queue.process ${name}`,
          () => processor(job, token),
          {
            kind: SpanKind.CONSUMER,
            parent: extractJobTraceContext(job),
            attributes: { 'messaging.system': 'bullmq', 'messaging.destination.name': name, 'messaging.message.id': String(job.id ?? '') },
          },
        );
        increment('sendam_queue_jobs_total', { queue: name, status: 'completed' });
        setGauge('sendam_worker_last_successful_processing_timestamp_seconds', Date.now() / 1000, { queue: name });
        return result;
      } catch (error) {
        increment('sendam_queue_jobs_total', { queue: name, status: 'failed' });
        logger.error('queue_job_failed', { queue: name, jobId: job.id, error });
        captureException(error, { source: 'worker', queue: name, jobId: job.id });

        const maxAttempts = job?.opts?.attempts || 3;
        if (job && (job.attemptsMade || 1) >= maxAttempts) {
          handleExhaustedJob(job, error, { queueName: name }).catch((dlqErr) => {
            logger.error('dlq_move_failed', { queue: name, jobId: job.id, error: dlqErr.message });
          });
        }
        throw error;
      } finally {
        trackInFlight(name, -1);
        const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
        observeDuration('sendam_queue_job_duration_seconds', { queue: name }, durationSeconds);
        observeDuration('bullmq_job_duration_seconds', { queue: name }, durationSeconds);
      }
    });
  };
  inlineProcessors.set(name, observedProcessor);
  if (Queue && Worker && connection) {
    if (workers.has(name)) return workers.get(name);
    const worker = new Worker(name, observedProcessor, {
      connection,
      ...prefixOpts,
      // Per-queue overrides isolate a slow queue (e.g. payments) from the rest.
      concurrency: concurrency || config.worker.concurrency,
      lockDuration: lockDuration || config.worker.lockDurationMs,
      // Full-jitter retry delays (see retryStrategy.js) so retries during a
      // Horizon 429 / outage spread out instead of arriving together.
      settings: { backoffStrategy: bullBackoffStrategy },
    });
    worker.on('completed', (job) => logger.info('queue_job_completed', {
      queue: name,
      jobId: job.id,
      jobName: job.name,
    }));
    worker.on('failed', (job, error) => {
      logger.error('queue_job_failed', {
        queue: name,
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        message: error.message,
      });
      const maxAttempts = job?.opts?.attempts || 3;
      if (job && (job.attemptsMade || 1) >= maxAttempts) {
        handleExhaustedJob(job, error, { queueName: name }).catch((dlqErr) => {
          logger.error('dlq_move_failed', { queue: name, jobId: job?.id, error: dlqErr.message });
        });
      }
    });
    worker.on('stalled', (jobId) => {
      increment('sendam_queue_stalled_jobs_total', { queue: name });
      logger.error('queue_job_stalled', { queue: name, jobId });
    });
    worker.on('error', (error) => {
      logger.error('queue_worker_error', { queue: name, error });
      captureException(error, { source: 'worker_runtime', queue: name });
    });
    workers.set(name, worker);
    return worker;
  }
  return null;
};

const enqueue = async (name, jobName, data, options = {}) => {
  const queue = getQueue(name);
  const correlationId = getContext().correlationId || correlationIdFrom(options.jobId);
  const traceContext = injectTraceContext({});
  const hasTrace = Object.keys(traceContext).length > 0;
  const mergedHeaders = hasTrace ? { ...(data?.[TRACE_HEADERS_FIELD] || {}), ...traceContext } : data?.[TRACE_HEADERS_FIELD];
  const correlatedData = {
    ...data,
    correlationId,
    ...(mergedHeaders ? { [TRACE_HEADERS_FIELD]: mergedHeaders } : {}),
    ...(hasTrace ? { [TRACE_CONTEXT_FIELD]: traceContext } : {}),
  };
  if (queue) {
    const job = await queue.add(jobName, correlatedData, {
      attempts: 3,
      backoff: { type: FULL_JITTER_BACKOFF_TYPE, delay: 5000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
      ...options,
    });
    increment('sendam_queue_jobs_total', { queue: name, status: 'enqueued' });
    return job;
  }

  const processor = inlineProcessors.get(name);
  if (processor) {
    // Safeguard: reaching here means Redis is not configured (or is down) and
    // the job is being executed in-process rather than durably queued. That is
    // fine for local development, but an operator must not mistake it for a
    // durable enqueue — so we raise an explicit metric + alert instead of
    // silently degrading. Production is protected by validateEnv (rediss://
    // required) and enqueue() throwing when nothing can process the job.
    increment('sendam_queue_inline_fallback_total', { queue: name });
    logger.warn('queue_inline_fallback', {
      queue: name,
      reason: connection ? 'redis-not-ready' : 'redis-unconfigured',
      status: getRedisStatus().status,
    });
    setImmediate(() => processor({
      name: jobName,
      data: correlatedData,
      headers: mergedHeaders || {},
      id: options.jobId,
    }).catch((error) => {
      logger.error('inline_queue_job_failed', { queue: name, jobName, error });
    }));
    return { id: options.jobId || `inline-${Date.now()}` };
  }
  increment('sendam_queue_jobs_total', { queue: name, status: 'failed' });
  throw new Error(`Queue "${name}" is unavailable: configure REDIS_URL and run the worker process`);
};

const getWorkers = () => [...workers.entries()].map(([name, worker]) => ({ name, worker }));

const closeQueues = async () => {
  await Promise.all([...workers.values()].map((worker) => worker.pause()));
  await Promise.all([...workers.values()].map((worker) => worker.close()));
  await Promise.all([...queues.values()].map((queue) => queue.close()));
  workers.clear();
  queues.clear();
  inlineProcessors.clear();
  await resetRedisConnection();
};

const pingRedis = async (timeoutMs = 1000) => {
  if (!connection) throw new Error('Redis connection is unavailable');
  if (!redisIsAvailable()) {
    throw new Error(`Redis is not ready (status=${getRedisStatus().status})`);
  }
  await Promise.race([
    connection.ping(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Redis health check timed out')), timeoutMs)),
  ]);
};

const getQueueReadiness = async () => {
  try {
    await pingRedis();
    return { ok: true, status: getRedisStatus().status };
  } catch (_error) {
    return { ok: false, status: getRedisStatus().status || 'disconnected' };
  }
};

const getRegisteredProcessors = () => [...inlineProcessors.keys()];

/** Queue handle for observability readers; null when Redis/BullMQ is unavailable. */
const getQueueHandle = (name) => getQueue(name);

/** Redis INFO for memory metrics; null when Redis is unavailable. */
const getRedisInfo = async (section = 'memory') => {
  if (!connection || !redisIsAvailable()) return null;
  return connection.info(section);
};

const collectQueueMetrics = async () => {
  await require('../observability/queueMetrics').collectBullmqMetrics().catch(() => {});
  for (const name of getRegisteredProcessors()) {
    const queue = getQueue(name);
    if (!queue) continue;
    const counts = await queue.getJobCounts('waiting', 'active', 'failed', 'delayed');
    setGauge('sendam_queue_jobs', counts.waiting || 0, { queue: name, status: 'waiting' });
    setGauge('sendam_queue_jobs', counts.active || 0, { queue: name, status: 'active' });
    setGauge('sendam_queue_jobs', counts.failed || 0, { queue: name, status: 'failed' });
    setGauge('sendam_queue_jobs', counts.delayed || 0, { queue: name, status: 'delayed' });
    const [oldest] = await queue.getJobs(['waiting', 'delayed'], 0, 0, true);
    const lagSeconds = oldest?.timestamp ? Math.max(0, (Date.now() - oldest.timestamp) / 1000) : 0;
    setGauge('sendam_queue_oldest_job_age_seconds', lagSeconds, { queue: name });
  }
};

module.exports = {
  enqueue,
  getQueue,
  registerProcessor,
  closeQueues,
  getWorkers,
  getInFlightCount,
  pingRedis,
  getQueueReadiness,
  getRegisteredProcessors,
  getQueueHandle,
  getRedisInfo,
  collectQueueMetrics,
};
