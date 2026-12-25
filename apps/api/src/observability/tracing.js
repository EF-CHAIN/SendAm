'use strict';

const {
  context,
  createTraceState,
  isSpanContextValid,
  isValidSpanId,
  isValidTraceId,
  propagation,
  trace,
  SpanKind,
  SpanStatusCode,
} = require('@opentelemetry/api');
const logger = require('../utils/logger');

const TRACER_NAME = 'sendam-api';
const TRACE_CONTEXT_FIELD = 'traceContext';
const TRACE_HEADERS_FIELD = 'headers';
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

const truthy = (value) => String(value || '').trim().toLowerCase() === 'true';
const falsy = (value) => String(value || '').trim().toLowerCase() === 'false';

const isTracingEnabled = (env = process.env) => {
  if (truthy(env.OTEL_SDK_DISABLED) || falsy(env.OTEL_TRACING_ENABLED)) return false;
  if (truthy(env.OTEL_TRACING_ENABLED)) return true;
  return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
};

const parseTraceparent = (header) => {
  if (typeof header !== 'string') return null;
  const match = TRACEPARENT_RE.exec(header.trim());
  if (!match) return null;
  const version = match[1].toLowerCase();
  if (version === 'ff') return null;
  const traceId = match[2].toLowerCase();
  const spanId = match[3].toLowerCase();
  const traceFlags = parseInt(match[4], 16);
  if (!isValidTraceId(traceId) || !isValidSpanId(spanId)) return null;
  return { version, traceId, spanId, traceFlags };
};

const formatTraceparent = (spanContext) => {
  if (!spanContext || !isValidTraceId(spanContext.traceId) || !isValidSpanId(spanContext.spanId)) {
    return null;
  }
  const flags = Number(spanContext.traceFlags ?? 0) & 0xff;
  return `00-${spanContext.traceId.toLowerCase()}-${spanContext.spanId.toLowerCase()}-${flags.toString(16).padStart(2, '0')}`;
};

const defaultSdkFactory = ({ serviceName }) => {
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
  const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
  const { PrismaInstrumentation } = require('@prisma/instrumentation');

  return new NodeSDK({
    serviceName,
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation(),
      new ExpressInstrumentation(),
      new PgInstrumentation(),
      new PrismaInstrumentation(),
    ],
  });
};

let activeSdk = null;

const startTracing = ({
  env = process.env,
  serviceName = env.OTEL_SERVICE_NAME || env.SERVICE_NAME || 'sendam-api',
  sdkFactory = defaultSdkFactory,
} = {}) => {
  if (activeSdk) return { enabled: true, shutdown: shutdownTracing };
  if (!isTracingEnabled(env)) return { enabled: false, shutdown: async () => {} };

  try {
    const sdk = sdkFactory({ serviceName });
    sdk.start();
    activeSdk = sdk;
    process.once('SIGTERM', () => { shutdownTracing(); });
    logger.info('tracing_started', { serviceName });
    return { enabled: true, shutdown: shutdownTracing };
  } catch (error) {
    logger.error('tracing_start_failed', { message: error.message });
    return { enabled: false, shutdown: async () => {} };
  }
};

const shutdownTracing = async () => {
  const sdk = activeSdk;
  activeSdk = null;
  if (!sdk) return;
  try {
    await sdk.shutdown();
  } catch (error) {
    logger.warn('tracing_shutdown_failed', { message: error.message });
  }
};

const getTracer = () => trace.getTracer(TRACER_NAME);

const normalizeTraceCarrier = (carrier) => {
  if (typeof carrier === 'string') {
    return parseTraceparent(carrier) ? { traceparent: carrier.trim().toLowerCase() } : null;
  }
  if (!carrier || typeof carrier !== 'object') return null;
  const candidate = carrier[TRACE_HEADERS_FIELD] && typeof carrier[TRACE_HEADERS_FIELD] === 'object'
    ? carrier[TRACE_HEADERS_FIELD]
    : (carrier[TRACE_CONTEXT_FIELD] && typeof carrier[TRACE_CONTEXT_FIELD] === 'object'
      ? carrier[TRACE_CONTEXT_FIELD]
      : carrier);
  const out = {};
  for (const [k, v] of Object.entries(candidate)) {
    if (typeof v !== 'string') continue;
    const lower = k.toLowerCase();
    if (lower === 'traceparent' || lower === 'tracestate') out[lower] = v.trim();
  }
  return out.traceparent ? out : null;
};

const injectTraceContext = (carrier = {}, sourceContext = context.active()) => {
  propagation.inject(sourceContext, carrier);
  if (!carrier.traceparent) {
    const sc = trace.getSpanContext(sourceContext);
    if (sc && isSpanContextValid(sc)) {
      carrier.traceparent = formatTraceparent(sc);
      const ts = sc.traceState?.serialize?.();
      if (ts) carrier.tracestate = ts;
    } else {
      const stored = require('./context').getContext();
      if (stored?.traceparent && parseTraceparent(stored.traceparent)) {
        carrier.traceparent = stored.traceparent;
        if (stored.tracestate) carrier.tracestate = stored.tracestate;
      }
    }
  }
  return carrier;
};

const extractTraceContext = (carrier, baseContext = context.active()) => {
  const normalized = normalizeTraceCarrier(carrier);
  if (!normalized) return baseContext;
  const parsed = parseTraceparent(normalized.traceparent);
  if (!parsed) return baseContext;

  const extracted = propagation.extract(baseContext, normalized);
  const extractedSc = trace.getSpanContext(extracted);
  if (extractedSc && isSpanContextValid(extractedSc) && extractedSc.traceId === parsed.traceId) {
    return extracted;
  }

  const remoteSpanContext = {
    traceId: parsed.traceId,
    spanId: parsed.spanId,
    traceFlags: parsed.traceFlags,
    isRemote: true,
    ...(normalized.tracestate ? { traceState: createTraceState(normalized.tracestate) } : {}),
  };
  return trace.setSpan(baseContext, trace.wrapSpanContext(remoteSpanContext));
};

const extractJobTraceContext = (job, baseContext = context.active()) => {
  if (!job || typeof job !== 'object') return baseContext;
  const candidate = job.headers
    || job.opts?.headers
    || job.data?.[TRACE_HEADERS_FIELD]
    || job.data?.[TRACE_CONTEXT_FIELD]
    || job.data;
  return extractTraceContext(candidate, baseContext);
};

const withSpan = async (name, fn, { attributes, kind = SpanKind.INTERNAL, parent } = {}) => {
  const parentContext = parent || context.active();
  const span = getTracer().startSpan(name, { kind, attributes }, parentContext);
  const activeCtx = trace.setSpan(parentContext, span);
  try {
    return await context.with(activeCtx, () => fn(span));
  } catch (error) {
    span.recordException({ name: error?.name, message: logger.sanitize(String(error?.message || '')) });
    span.setStatus({ code: SpanStatusCode.ERROR, message: logger.sanitize(String(error?.message || '')) });
    throw error;
  } finally {
    span.end();
  }
};

const instrumentStellarServerTracing = (server) => {
  if (!server || server.__stellarTracingInstrumented) return server;

  const submit = server.submitTransaction?.bind(server);
  if (submit) {
    server.submitTransaction = (...args) => withSpan('stellar.submit_transaction', async (span) => {
      const response = await submit(...args);
      if (response?.hash) span.setAttribute('stellar.tx.hash', response.hash);
      if (response?.ledger) span.setAttribute('stellar.ledger', Number(response.ledger));
      if (typeof response?.successful === 'boolean') span.setAttribute('stellar.tx.successful', response.successful);
      return response;
    }, { kind: SpanKind.CLIENT, attributes: { 'peer.service': 'stellar-horizon' } });
  }

  const fetchBaseFee = server.fetchBaseFee?.bind(server);
  if (fetchBaseFee) {
    server.fetchBaseFee = (...args) => withSpan('stellar.fetch_base_fee', async (span) => {
      const fee = await fetchBaseFee(...args);
      span.setAttribute('stellar.base_fee_stroops', Number(fee));
      return fee;
    }, { kind: SpanKind.CLIENT, attributes: { 'peer.service': 'stellar-horizon' } });
  }

  Object.defineProperty(server, '__stellarTracingInstrumented', { value: true });
  return server;
};

module.exports = {
  TRACE_CONTEXT_FIELD,
  TRACE_HEADERS_FIELD,
  extractJobTraceContext,
  extractTraceContext,
  formatTraceparent,
  getTracer,
  injectTraceContext,
  instrumentStellarServerTracing,
  isTracingEnabled,
  normalizeTraceCarrier,
  parseTraceparent,
  shutdownTracing,
  startTracing,
  withSpan,
};
