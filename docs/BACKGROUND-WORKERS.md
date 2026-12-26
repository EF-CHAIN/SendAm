# Background worker deployment

SendAm has two independently managed process types:

- `npm start --workspace=apps/api` runs the HTTP API. It validates webhooks and
  enqueues jobs, but never imports or starts a processor or poller.
- `npm run start:worker --workspace=apps/api` runs BullMQ processors and
  scheduled pollers. It binds a worker-only probe and metrics port (3003 by
  default); this is not the public API port.

The root `Procfile` provides matching `web` and `worker` process declarations
for platforms that support Procfiles.

## Configuration

Both processes need the normal API secrets and `DATABASE_URL`. Both must use
the same `REDIS_URL` or `UPSTASH_REDIS_URL`; production Redis must require
authentication and TLS. Worker-specific settings are:

```text
WORKER_CONCURRENCY=5
WORKER_LOCK_DURATION_MS=30000
WORKER_DRAIN_TIMEOUT_MS=30000
WORKER_SHUTDOWN_TIMEOUT_MS=45000
WORKER_HEARTBEAT_INTERVAL_MS=60000
WORKER_HEARTBEAT_FRESHNESS_MS=90000
WORKER_HEALTH_PORT=3003
WORKER_METRICS_INTERVAL_MS=15000
# Optional; defaults to hostname:pid and must be unique per replica.
WORKER_INSTANCE_ID=sendam-worker-0
PROCESS_TYPE=worker
DATABASE_POOL_MAX=5
DATABASE_CONNECTION_TIMEOUT_MS=5000
DATABASE_POOL_TIMEOUT_MS=10000
```

`WORKER_CONCURRENCY` controls parallel WhatsApp jobs per worker instance.
Increase it only after measuring database, provider, and Stellar limits. The
lock duration must exceed normal processing time so BullMQ does not classify a
healthy job as stalled.

### Graceful shutdown

On `SIGTERM`/`SIGINT` the worker pauses queue intake immediately (no new jobs are
picked up), then waits up to `WORKER_DRAIN_TIMEOUT_MS` (default 30s) for active
jobs, including in-flight payments, to finish before closing workers, queues and
Redis. `WORKER_SHUTDOWN_TIMEOUT_MS` is the hard process deadline and must be
larger than the drain timeout. A job still running at the drain timeout is not
killed by the manager; its lock expires and BullMQ's stalled-job check lets a
resumed worker pick it up, so payment processors must remain idempotent.
`registerProcessor(name, fn, { concurrency, lockDuration })` allows a per-queue
concurrency override to isolate slow queues.

Local development must start both entry points when exercising webhooks. Tests
and explicit local harnesses can still register an inline processor, preserving
the old no-Redis testing path. The API now fails queue submission with `503`
when neither Redis nor an explicit inline processor exists; silently accepting
and losing the command is no longer supported.

## Reliability and idempotency

Inbound WhatsApp IDs are used as BullMQ job IDs, so repeated Meta deliveries
and enqueue retries resolve to the same durable job. Jobs use three attempts
with exponential backoff. The API records its database deduplication claim
before enqueue, but does not acknowledge Meta until Redis accepts the job. If
enqueue fails, it removes that claim and returns `503`, allowing Meta to retry.

BullMQ provides at-least-once delivery. A worker can finish an external action
and die before recording job completion, so processors must remain idempotent.
The payment path retains its database-backed message deduplication and atomic
payment claim; new processors that create financial effects must use a stable
provider idempotency key plus a unique database operation key. Never disable
retries to hide a non-idempotent processor.

Graceful shutdown pauses new work by closing BullMQ workers, stops pollers,
closes queue connections, then disconnects PostgreSQL. The platform termination
grace period must be greater than `WORKER_SHUTDOWN_TIMEOUT_MS`.

## Rollout

1. Provision shared Redis and configure identical Redis/database/provider
   secrets on API and worker services.
2. Deploy at least one worker using `start:worker`; wait for `worker_started`,
   `WhatsApp queue processor registered`, and recurring `worker_heartbeat`.
3. Deploy the API using `start`; verify `api_started`.
4. Send a controlled webhook and verify `queue_job_completed` with the same job
   ID. Confirm the conversation response and any resulting transaction once.
5. Scale workers independently. Do not scale the worker to zero while the API
   accepts traffic.

For a no-loss transition from the legacy combined process, start the new worker
before deploying the API-only release. A brief overlap is safe because BullMQ
coordinates consumers and job IDs are stable.

## Monitoring and recovery

Scrape every worker replica directly at `GET :3003/metrics` with
`Authorization: Bearer <METRICS_TOKEN>`. Preserve Prometheus's `instance` and
Kubernetes `pod` labels; do not scrape through a load balancer that hides
individual replicas. Configure liveness as `GET :3003/live` and readiness as
`GET :3003/ready`. Readiness returns 503 when PostgreSQL or Redis is unavailable,
the WhatsApp processor is missing, the heartbeat is stale, or shutdown starts.

Worker metrics include per-queue waiting/active/failed counts, oldest-job age,
stalled-job events, last successful processing time, deposit-sweep age, and
heartbeat/readiness gauges. `worker_id` distinguishes replicas; monitoring
should aggregate queue totals while retaining `instance`/`worker_id` for
diagnosis. Load `observability/prometheus-rules.yml` so API-up cannot mask a
worker-down, stale-sweep, or queue-lag alert.

Alert on:

- missing `worker_heartbeat` for two heartbeat intervals;
- `queue_worker_error`, sustained `queue_job_failed`, or a growing failed set;
- oldest waiting-job age above the user-response objective;
- Redis connection, memory, eviction, or persistence alarms;
- worker restart loops, stalled jobs, or shutdown timeouts.
- `SendAmAlertDeliveryTestMissed` or `SendAmAlertDeliveryTestFailing` — see [Alert delivery test](#alert-delivery-test-poller) below.

## Alert delivery test poller

The worker runs a continuous synthetic end-to-end alert-delivery test
(`startAlertDeliveryTestPoller` in `src/observability/alertDeliveryTest.service.js`).
It fires immediately on startup and then on every `ALERT_DELIVERY_TEST_INTERVAL_MS`
interval (default: 15 minutes).

**What it does:**
Each scheduled run generates a unique test ID, sends a clearly-marked synthetic
message through every configured alert route, records the result in the
`AlertDeliveryTest` Postgres table, and emits Prometheus gauges.

**Alert routes exercised:**

| Route | Condition | How it's identified as synthetic |
|-------|-----------|----------------------------------|
| WhatsApp (Meta) | `MESSAGE_TRANSPORT=meta` and `ALERT_DELIVERY_TEST_PHONE` is set | `Notification.type = synthetic_delivery_test`, no `userId` |
| Operator webhook | `ERROR_MONITOR_WEBHOOK_URL` is configured | JSON payload includes `"type": "synthetic_delivery_test"` |

**Fallback behaviour:** When the primary (WhatsApp) route fails, the operator
webhook is automatically attempted. Result is `fallback_success` if the webhook
succeeds. If both routes fail the overall result is `failure` and both per-route
errors are logged and persisted.

**Preventing customer impact:** Synthetic tests always use `ALERT_DELIVERY_TEST_PHONE`
(an operator or test number, never a customer number) and are clearly labeled so
they cannot be mistaken for real customer-facing incidents.

**Configuration:**

```text
# Required to exercise the WhatsApp route
ALERT_DELIVERY_TEST_PHONE=+15550001234

# Optional tuning (these are the defaults)
ALERT_DELIVERY_TEST_INTERVAL_MS=900000    # 15 minutes
ALERT_DELIVERY_TEST_TIMEOUT_MS=10000      # 10 seconds per route
ALERT_DELIVERY_TEST_MISSED_FACTOR=2       # flag as 'missed' after 2× interval
```

Set `ALERT_DELIVERY_TEST_INTERVAL_MS=0` to disable the poller entirely (e.g.
in environments with no alert routes configured).

**Operator visibility:**

- `GET /api/admin/system-health` — the `alertDelivery` field shows `status`,
  `lastTestAt`, `lastSuccessAt`, per-route results, and the current test ID.
- `GET /metrics` — `sendam_alert_delivery_test_last_success_timestamp_seconds`
  and `sendam_alert_delivery_test_last_run_timestamp_seconds` gauges for Prometheus rules.
- Structured logs: `alert_delivery_test_completed` (info on success, error on failure).

**Prometheus alert rules** (`observability/prometheus-rules.yml`):

- `SendAmAlertDeliveryTestMissed` — fires (critical) when no successful test
  has run in the past 30 minutes.
- `SendAmAlertDeliveryTestFailing` — fires (warning) when more than 2 test
  failures occur in a 30-minute window.

**Investigating failures:**

1. Check `GET /api/admin/system-health` for `alertDelivery.lastResult` and per-route errors.
2. Search logs for `alert_delivery_test_completed` events near the failure time.
3. WhatsApp failures: verify `ALERT_DELIVERY_TEST_PHONE`, `WHATSAPP_TOKEN`, and Meta API reachability.
4. Webhook failures: verify `ERROR_MONITOR_WEBHOOK_URL` endpoint availability and TLS.
5. To trigger a test immediately, restart the worker (the poller runs on startup).
6. If all routes fail persistently, the alerting pipeline has no verified delivery path — escalate.

Platform Engineering owns Redis, process scaling, alerts, and deploy drains.
Backend owners own processor idempotency and failed-job diagnosis. Compliance
and Payments owners approve replay of any job that may have crossed an external
financial boundary.

If workers fail, keep the API running only while Redis remains durable and queue
age stays within the recovery objective; restore workers and let BullMQ drain.
For poison jobs, inspect the redacted error and job ID, fix the processor, then
retry through BullMQ tooling. Never copy sensitive job payloads into tickets.
Before replaying a payment-related job, reconcile its database transaction and
provider idempotency key.

## Rollback

Roll back API and worker images together. To return temporarily to the legacy
combined deployment, first stop new worker instances, drain active jobs, then
deploy the previous API image. Never run both a legacy poller and the new poller
for longer than the controlled overlap. Redis jobs are forward-compatible
because queue and job names are unchanged; do not delete Redis or failed jobs
during rollback.

## Queue backup and restore drills

Redis-backed BullMQ state is part of the disaster-recovery plan because accepted
webhooks may be waiting, delayed, failed, or stalled when PostgreSQL is restored.
Platform Engineering owns Redis backup/PITR settings and validates them during
the **Verify restore drill** workflow. Backend owners own safe replay guidance,
and Compliance plus Payments must approve replay for jobs that may have crossed
an external financial boundary.

Queue recovery objectives are:

- **Redis queue-state RPO:** latest durable Redis snapshot or provider restore
  point must be no older than 30 minutes for BullMQ wait/delayed/failed sets.
- **Queue recovery RTO:** Redis restore and worker drain validation must fit
  inside the 60-minute application RTO.

During a drill, restore Redis into an isolated target and set
`RESTORE_DRILL_REDIS_URL`. The verifier summarizes BullMQ wait, delayed, and
failed counts without logging job payloads. If Redis cannot be restored, record
that dependency gap in the evidence and keep the PostgreSQL drill failed until a
queue recovery plan is proven.

After an incident restore, start workers only after PostgreSQL validation and
key access checks pass. Inspect failed or waiting jobs by redacted job ID, avoid
copying payloads into tickets, reconcile any payment-related transaction before
replay, and document the final queue depth in the incident evidence.

## Job priorities, partner webhooks, PDF receipts and queue metrics

**Priorities (`src/queues/priorityQueues.js`).** BullMQ serves lower numbers
first within a queue: 1 payment submission, 2 webhook intake, 3 receipts,
4 bulk messaging. Priority only orders jobs that share a queue, so producers
that must compete fairly enqueue to the same queue with
`enqueuePrioritized()` / `withPriority()`. Inbound WhatsApp webhook jobs use
priority 2 and PDF receipt jobs priority 3.

**Partner webhooks (`src/services/partnerWebhooks.js`).** Queue
`partner-webhooks`. Endpoint and encrypted signing secret live in
`Partner.config.webhook` (build it with `buildWebhookConfig`). Requests carry
`X-SendAm-Timestamp` and `X-SendAm-Signature: sha256=<hex>` where the MAC is
HMAC-SHA256 over `<timestamp>.<raw body>`; receivers should use the exported
`verifySignature` logic and reject timestamps older than 5 minutes. Any non-2xx
or network error is retried with exponential backoff (2s base) up to 5 times
(6 attempts total) before the job is dead-lettered. Each attempt is written to
the audit log (`partner_webhook.delivery`) with status and latency in ms.

**PDF receipts (`src/jobs/generateReceipt.job.js`).** Queue `receipts`. Set
`S3_RECEIPTS_BUCKET` (and optionally `AWS_REGION`, `RECEIPT_URL_TTL_SECONDS`,
default 86400) to enable. The worker renders the PDF with PDFKit, uploads it
privately with SSE to S3 and sends a 24h presigned URL over WhatsApp. The
worker's IAM role needs `s3:PutObject` and `s3:GetObject` on the bucket prefix
`receipts/`.

**Queue metrics (`src/observability/queueMetrics.js`).** `/metrics` (API and
worker) exports `bullmq_waiting_jobs_count`, `bullmq_active_jobs_count` and
`bullmq_redis_memory_used_bytes` gauges per queue, plus the
`bullmq_job_duration_seconds` and `bullmq_job_wait_seconds` histograms
(recorded in the worker process). `observability/grafana-dashboard.json`
includes queue depth, active jobs, duration p95, wait p95 and Redis memory panels.

**One-off cleanup of orphaned `sendam-jobs` entries.** Earlier releases
enqueued `secret-rotation-health-check` jobs onto `sendam-jobs`, which had no
worker. Those jobs are safe to discard once upgraded workers are running with
the repeatable schedule on `secret-rotation-health-check`:

```bash
node -e "
const { Queue } = require('bullmq');
const { getRedisConnection, bullPrefix } = require('./apps/api/src/config/redis');
const config = require('./apps/api/src/config/env');
(async () => {
  const prefix = bullPrefix(config.redis);
  const q = new Queue('sendam-jobs', { connection: getRedisConnection(config), ...(prefix ? { prefix } : {}) });
  console.log('Before:', await q.getJobCounts());
  await q.drain(true);
  await q.clean(0, 10000, 'failed');
  await q.clean(0, 10000, 'completed');
  console.log('After:', await q.getJobCounts());
  await q.close();
  process.exit(0);
})();
"
```
## Redis topology, retries and the dead-letter queue

**Topology.** `REDIS_URL` (standalone), `REDIS_SENTINEL_HOSTS` +
`REDIS_SENTINEL_MASTER_NAME` (Sentinel failover) or `REDIS_CLUSTER_NODES`
(Cluster, which takes precedence; BullMQ keys then use the `{bull}` hash-tag
prefix). A `READONLY` reply from a demoted master makes the client reconnect to
the promoted master and resend the command. A heartbeat `PING`
(`REDIS_HEARTBEAT_INTERVAL_MS`, `REDIS_HEARTBEAT_TIMEOUT_MS`,
`REDIS_HEARTBEAT_MAX_FAILURES`) force-reconnects a connection that is open but
unresponsive. Switching an existing deployment to Cluster changes the queue key
prefix: drain the queues first.

**Retries.** Queue jobs use full-jitter backoff
(`sleep = rand(0, min(max, base * 2^attempt))`, `RETRY_BASE_BACKOFF_MS`,
`RETRY_MAX_BACKOFF_MS`) and honour `Retry-After` on Horizon `429` responses.

**Dead-letter queue.** A job that exhausts its retries is stored once in the DLQ
and an alert (redacted error and stack trace, no payload) is posted to
`DLQ_ALERT_WEBHOOK_URL` (falls back to `ERROR_MONITOR_WEBHOOK_URL`; Slack,
Discord and generic JSON endpoints are detected from the URL). Operators inspect
and re-queue with:

```
node scripts/whatsapp-dlq.js list --status pending
node scripts/whatsapp-dlq.js inspect <dlqId>
node scripts/whatsapp-dlq.js replay <dlqId>
node scripts/whatsapp-dlq.js replay-all
node scripts/whatsapp-dlq.js discard <dlqId>
```

`POST /api/admin/dlq/:id/replay` does the same from the admin API.

**Deposit cursor.** The Horizon paging cursor is saved in the same database
transaction as the deposit outbox row and only ever moves forward, so a worker
restart resumes exactly where it stopped and a replayed or stale poll cannot
rewind it or create a second record for the same payment.
