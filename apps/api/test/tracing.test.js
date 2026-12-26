const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { context, propagation, trace, SpanKind } = require('@opentelemetry/api');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const { W3CTraceContextPropagator } = require('@opentelemetry/core');
const { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');

const {
  extractTraceContext,
  injectTraceContext,
  instrumentStellarServerTracing,
  isTracingEnabled,
  startTracing,
  withSpan,
} = require('../src/observability/tracing');

const exporter = new InMemorySpanExporter();
let provider;
let contextManager;

before(() => {
  contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  trace.setGlobalTracerProvider(provider);
});

after(async () => {
  await provider.shutdown();
  trace.disable();
  propagation.disable();
  context.disable();
});

beforeEach(() => exporter.reset());

const spansByName = () => Object.fromEntries(exporter.getFinishedSpans().map((span) => [span.name, span]));
const parentIdOf = (span) => span.parentSpanContext?.spanId ?? span.parentSpanId;

test('tracing is opt-in and respects explicit disable flags', () => {
  assert.equal(isTracingEnabled({}), false);
  assert.equal(isTracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' }), true);
  assert.equal(isTracingEnabled({ OTEL_TRACING_ENABLED: 'true' }), true);
  assert.equal(isTracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c', OTEL_TRACING_ENABLED: 'false' }), false);
  assert.equal(isTracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c', OTEL_SDK_DISABLED: 'true' }), false);
});

test('startTracing does nothing when disabled and never throws when the SDK fails', async () => {
  let built = false;
  const off = startTracing({ env: {}, sdkFactory: () => { built = true; } });
  assert.equal(off.enabled, false);
  assert.equal(built, false);

  const broken = startTracing({
    env: { OTEL_TRACING_ENABLED: 'true' },
    sdkFactory: () => { throw new Error('collector misconfigured'); },
  });
  assert.equal(broken.enabled, false);
  await broken.shutdown();
});

test('startTracing starts the SDK once when enabled', async () => {
  const calls = [];
  const sdk = { start: () => calls.push('start'), shutdown: async () => { calls.push('shutdown'); } };
  const first = startTracing({ env: { OTEL_TRACING_ENABLED: 'true' }, serviceName: 'svc', sdkFactory: () => sdk });
  const second = startTracing({ env: { OTEL_TRACING_ENABLED: 'true' }, sdkFactory: () => { throw new Error('should not rebuild'); } });
  assert.equal(first.enabled, true);
  assert.equal(second.enabled, true);
  await first.shutdown();
  assert.deepEqual(calls, ['start', 'shutdown']);
  process.removeAllListeners('SIGTERM');
});

test('trace context survives enqueue -> worker as one trace via traceparent', async () => {
  let carrier;
  await withSpan('POST /webhook', async () => {
    carrier = injectTraceContext({});
  }, { kind: SpanKind.SERVER });

  assert.match(carrier.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);

  await withSpan('queue.process whatsapp-inbound', async () => {}, {
    kind: SpanKind.CONSUMER,
    parent: extractTraceContext(carrier),
  });

  const spans = spansByName();
  const webhook = spans['POST /webhook'];
  const worker = spans['queue.process whatsapp-inbound'];
  assert.equal(worker.spanContext().traceId, webhook.spanContext().traceId);
  assert.equal(parentIdOf(worker), webhook.spanContext().spanId);
});

test('missing or invalid carriers fall back to the active context', async () => {
  assert.equal(extractTraceContext(undefined), context.active());
  assert.equal(extractTraceContext('nope'), context.active());
});

test('withSpan records errors, redacts secrets, and rethrows the original error', async () => {
  const error = new Error('failed with token=super-secret');
  await assert.rejects(() => withSpan('op', async () => { throw error; }), (thrown) => thrown === error);
  const [span] = exporter.getFinishedSpans();
  assert.equal(span.status.code, 2);
  assert.doesNotMatch(JSON.stringify(span.status) + JSON.stringify(span.events), /super-secret/);
});

test('Horizon submission is traced end to end with ledger and hash on the span', async () => {
  const server = instrumentStellarServerTracing({
    submitTransaction: async () => ({ hash: 'deadbeef', ledger: 5123, successful: true }),
    fetchBaseFee: async () => '100',
  });

  await withSpan('queue.process whatsapp-inbound', async () => {
    assert.equal(await server.fetchBaseFee(), '100');
    const response = await server.submitTransaction({});
    assert.equal(response.hash, 'deadbeef');
  });

  const spans = spansByName();
  const submit = spans['stellar.submit_transaction'];
  assert.equal(submit.attributes['stellar.tx.hash'], 'deadbeef');
  assert.equal(submit.attributes['stellar.ledger'], 5123);
  assert.equal(submit.attributes['stellar.tx.successful'], true);
  assert.equal(spans['stellar.fetch_base_fee'].attributes['stellar.base_fee_stroops'], 100);
  assert.equal(submit.spanContext().traceId, spans['queue.process whatsapp-inbound'].spanContext().traceId);
});

test('a failed Horizon submission marks the span as an error', async () => {
  const server = instrumentStellarServerTracing({
    submitTransaction: async () => { throw new Error('tx_bad_auth'); },
  });
  await assert.rejects(() => server.submitTransaction({}), /tx_bad_auth/);
  assert.equal(spansByName()['stellar.submit_transaction'].status.code, 2);
});

test('the shared Horizon server is instrumented for tracing', () => {
  const { server } = require('../src/config/stellar');
  assert.equal(server.__stellarTracingInstrumented, true);
});

test('queue enqueue carries traceparent and the processor span joins the same trace', async () => {
  const { enqueue, registerProcessor } = require('../src/queues/queue.service');
  let seenData;
  const done = new Promise((resolve) => {
    registerProcessor('trace-test-queue', async (job) => { seenData = job.data; resolve(); });
  });

  await withSpan('POST /webhook', async () => {
    await enqueue('trace-test-queue', 'job', { hello: 'world' }, { jobId: 'trace-job-1' });
  }, { kind: SpanKind.SERVER });
  await done;
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(seenData.traceContext.traceparent, /^00-/);
  const spans = spansByName();
  const consumer = spans['queue.process trace-test-queue'];
  assert.equal(consumer.spanContext().traceId, spans['POST /webhook'].spanContext().traceId);
  assert.equal(parentIdOf(consumer), spans['POST /webhook'].spanContext().spanId);
});


test('end-to-end W3C traceparent propagation across HTTP -> BullMQ -> Outbox -> Partner Webhooks', async () => {
  const { correlationMiddleware, getContext, outboundHeaders } = require('../src/observability/context');
  const { enqueue, registerProcessor } = require('../src/queues/queue.service');
  const outbox = require('../src/services/notificationOutbox.service');
  const pw = require('../src/services/partnerWebhooks');

  const inboundTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const inboundSpanId = '00f067aa0ba902b7';
  const inboundTraceparent = `00-${inboundTraceId}-${inboundSpanId}-01`;
  const inboundTracestate = 'vendor=sendam';

  const outboxRows = new Map();
  const fakeOutboxDb = {
    notification: {
      create: async ({ data }) => {
        const row = { id: 'notif_e2e_1', ...data };
        outboxRows.set(row.id, row);
        return row;
      },
    },
  };

  const partnerPosts = [];
  const fakeCrypto = { encrypt: (s) => `enc:${s}`, decrypt: (s) => s.replace(/^enc:/, '') };
  const partnerRow = {
    id: 'partner_1',
    status: 'active',
    config: {
      webhook: pw.buildWebhookConfig(
        { url: 'https://partner.example/hooks', secret: 'super-secret-signing-key' },
        { cryptoService: fakeCrypto },
      ),
    },
  };

  let capturedBullJob;
  let capturedOutboxRow;
  let outboxOutboundHeaders;

  const partnerDone = new Promise((resolve, reject) => {
    registerProcessor('e2e-partner-webhooks', async (job) => {
      try {
        await pw.processPartnerWebhookJob(job, {
          db: { partner: { findUnique: async () => partnerRow } },
          httpClient: {
            post: async (url, body, opts) => {
              partnerPosts.push({ url, body, headers: opts.headers });
              return { status: 200 };
            },
          },
          audit: async () => {},
          cryptoService: fakeCrypto,
          allowInsecure: false,
        });
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });

  const workerDone = new Promise((resolve, reject) => {
    registerProcessor('e2e-payment-worker', async (job) => {
      try {
        capturedBullJob = job;
        capturedOutboxRow = await outbox.reserveOutboundNotification(fakeOutboxDb, {
          notification: { userId: 'u1', type: 'transaction_receipt', referenceType: 'transaction', referenceId: 'tx_1' },
          to: '+2348000000001',
          body: 'Payment settled',
        });
        await pw.dispatchPartnerWebhook({
          partnerId: 'partner_1',
          eventType: 'payment.settled',
          payload: { transactionId: 'tx_1' },
          deliveryId: 'whd_e2e_1',
          enqueue: ( _q, jobName, data, opts) => enqueue('e2e-partner-webhooks', jobName, data, opts),
        });
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });

  const req = {
    method: 'POST',
    path: '/api/webhook/whatsapp',
    headers: {
      'x-correlation-id': 'corr-e2e-1166',
      traceparent: inboundTraceparent,
      tracestate: inboundTracestate,
    },
  };
  const resHeaders = {};
  const res = { set: (k, v) => { resHeaders[k] = v; } };

  await new Promise((resolve, reject) => {
    correlationMiddleware(req, res, () => {
      withSpan('POST /api/webhook/whatsapp', async () => {
        assert.equal(getContext().traceId, inboundTraceId);
        await enqueue('e2e-payment-worker', 'payment.settle', { txId: 'tx_1' }, { jobId: 'e2e-job-1' });
      }, { kind: SpanKind.SERVER }).then(resolve, reject);
    });
  });

  await workerDone;
  await partnerDone;

  // Simulate separate outbox drain process reading only the persisted DB row (detached from active request context).
  await outbox.withOutboxTrace(capturedOutboxRow, 'outbox.deliver whatsapp', async () => {
    outboxOutboundHeaders = outboundHeaders();
  });
  await new Promise((resolve) => setImmediate(resolve));

  // 1. BullMQ job headers & traceContext carry originating traceId
  assert.match(capturedBullJob.data.headers.traceparent, new RegExp(`^00-${inboundTraceId}-[0-9a-f]{16}-01$`));
  assert.equal(capturedBullJob.data.headers.tracestate, inboundTracestate);

  // 2. Notification outbox DB row persisted W3C traceparent & tracestate, and detached drain span links back
  assert.match(capturedOutboxRow.traceparent, new RegExp(`^00-${inboundTraceId}-[0-9a-f]{16}-01$`));
  assert.equal(capturedOutboxRow.tracestate, inboundTracestate);
  assert.match(outboxOutboundHeaders.traceparent, new RegExp(`^00-${inboundTraceId}-[0-9a-f]{16}-01$`));

  // 3. Outbound partner webhook HTTP headers carry W3C traceparent, tracestate, and x-correlation-id
  assert.equal(partnerPosts.length, 1);
  assert.equal(partnerPosts[0].headers['x-correlation-id'], 'corr-e2e-1166');
  assert.equal(partnerPosts[0].headers.tracestate, inboundTracestate);
  assert.match(partnerPosts[0].headers.traceparent, new RegExp(`^00-${inboundTraceId}-[0-9a-f]{16}-01$`));

  // 4. Every span in the distributed chain shares the exact originating HTTP webhook traceId
  const spans = spansByName();
  const httpSpan = spans['POST /api/webhook/whatsapp'];
  const paymentWorkerSpan = spans['queue.process e2e-payment-worker'];
  const outboxDrainSpan = spans['outbox.deliver whatsapp'];
  const partnerQueueSpan = spans['queue.process e2e-partner-webhooks'];
  const partnerHttpSpan = spans['partner_webhook.deliver'];

  assert.equal(httpSpan.spanContext().traceId, inboundTraceId);
  assert.equal(parentIdOf(httpSpan), inboundSpanId);
  assert.equal(paymentWorkerSpan.spanContext().traceId, inboundTraceId);
  assert.equal(parentIdOf(paymentWorkerSpan), httpSpan.spanContext().spanId);
  assert.equal(outboxDrainSpan.spanContext().traceId, inboundTraceId);
  assert.equal(parentIdOf(outboxDrainSpan), paymentWorkerSpan.spanContext().spanId);
  assert.equal(partnerQueueSpan.spanContext().traceId, inboundTraceId);
  assert.equal(parentIdOf(partnerQueueSpan), paymentWorkerSpan.spanContext().spanId);
  assert.equal(partnerHttpSpan.spanContext().traceId, inboundTraceId);
  assert.equal(parentIdOf(partnerHttpSpan), partnerQueueSpan.spanContext().spanId);
});


test('parseTraceparent and formatTraceparent enforce W3C Trace Context v00 rules', () => {
  const { formatTraceparent, parseTraceparent } = require('../src/observability/tracing');
  const valid = parseTraceparent('00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01');
  assert.deepEqual(valid, {
    version: '00',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    traceFlags: 1,
  });
  assert.equal(formatTraceparent(valid), '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
  assert.equal(parseTraceparent(`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`), null);
  assert.equal(parseTraceparent(`00-4bf92f3577b34da6a3ce929d0e0e4736-${'0'.repeat(16)}-01`), null);
  assert.equal(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), null);
  assert.equal(parseTraceparent('invalid-header'), null);
});
