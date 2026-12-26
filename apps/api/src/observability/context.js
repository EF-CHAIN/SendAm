'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const { context: otelContext } = require('@opentelemetry/api');

const storage = new AsyncLocalStorage();
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const correlationIdFrom = (candidate) => (
  typeof candidate === 'string' && SAFE_ID.test(candidate) ? candidate : randomUUID()
);

const runWithContext = (ctx, callback) => {
  const prev = storage.getStore() || {};
  return storage.run(Object.freeze({ ...prev, ...ctx }), callback);
};

const getContext = () => storage.getStore() || {};

const getTracing = () => require('./tracing');

// Headers to attach to outbound provider requests so the current request's
// correlation ID travels end-to-end (API -> provider) and can be matched in
// provider logs. Empty object when no correlation ID is in flight.
const outboundHeaders = () => {
  const store = storage.getStore() || {};
  const headers = store.correlationId ? { 'x-correlation-id': store.correlationId } : {};
  const traceCarrier = getTracing().injectTraceContext({});
  if (traceCarrier.traceparent) {
    headers.traceparent = traceCarrier.traceparent;
    if (traceCarrier.tracestate) headers.tracestate = traceCarrier.tracestate;
  } else if (store.traceparent) {
    headers.traceparent = store.traceparent;
    if (store.tracestate) headers.tracestate = store.tracestate;
  }
  return headers;
};

const readHeader = (req, name) => {
  if (typeof req?.get === 'function') return req.get(name);
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  const lower = name.toLowerCase();
  const key = Object.keys(headers).find((k) => k.toLowerCase() === lower);
  return key ? headers[key] : undefined;
};

const correlationMiddleware = (req, res, next) => {
  const correlationId = correlationIdFrom(readHeader(req, 'x-correlation-id') || readHeader(req, 'x-request-id'));
  res.set('x-correlation-id', correlationId);

  const tracing = getTracing();
  const rawTp = readHeader(req, 'traceparent');
  const rawTs = readHeader(req, 'tracestate');
  const parsed = tracing.parseTraceparent(rawTp);
  const activeCarrier = tracing.injectTraceContext({});
  const traceparent = parsed ? tracing.formatTraceparent(parsed) : (activeCarrier.traceparent || undefined);
  const tracestate = typeof rawTs === 'string' && rawTs.trim() ? rawTs.trim() : (activeCarrier.tracestate || undefined);
  const traceId = parsed ? parsed.traceId : tracing.parseTraceparent(traceparent)?.traceId;

  const store = {
    correlationId,
    requestId: correlationId,
    method: req.method,
    path: req.path,
    ...(traceId ? { traceId } : {}),
    ...(traceparent ? { traceparent } : {}),
    ...(tracestate ? { tracestate } : {}),
  };

  if (parsed) {
    const extracted = tracing.extractTraceContext({ traceparent, ...(tracestate ? { tracestate } : {}) });
    return otelContext.with(extracted, () => runWithContext(store, next));
  }
  return runWithContext(store, next);
};

module.exports = {
  correlationMiddleware,
  correlationIdFrom,
  runWithContext,
  getContext,
  outboundHeaders,
};
