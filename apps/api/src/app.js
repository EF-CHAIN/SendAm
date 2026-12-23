const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');

const webhookRoutes = require('./routes/webhook.routes');
const walletRoutes = require('./routes/wallet.routes');
const adminRoutes = require('./routes/admin.routes');
const complianceRoutes = require('./compliance/compliance.routes');
const pricingRoutes = require('./pricing/pricing.routes');
const simRoutes = require('./routes/sim.routes');
const authRoutes = require('./routes/auth.routes');
const sep24Routes = require('./routes/sep24.routes');
const receiptRoutes = require('./routes/receipt.routes');
const retentionRoutes = require('./routes/retention.routes');
const federationRoutes = require('./routes/federation.routes');
const healthRoutes = require('./routes/health.routes');
const wellKnownRoutes = require('./routes/wellKnown.routes');

const errorHandler = require('./middlewares/errorHandler');
const notFound = require('./middlewares/notFound');
const PostgresRateStore = require('./middlewares/postgresRateStore');
const config = require('./config/env');
const { getTrustProxySetting, sanitizeForwardingHeaders } = require('./config/proxy');
const { describeNetworkProfile } = require('./config/networkProfiles');
const logger = require('./utils/logger');
const { redactPii, redactedUrlToken } = require('./middlewares/redactPii');
const prisma = require('./common/prisma');
const { AppError } = require('./errors');
const { correlationMiddleware, getContext } = require('./observability/context');
const { requestMetrics, getMetricSnapshot, increment } = require('./observability/metrics');
const { createQueueMetricsHandler } = require('./observability/queueMetrics');
const { pingRedis } = require('./queues/queue.service');

const app = express();
let startupComplete = false;

app.set('trust proxy', getTrustProxySetting());
app.use((req, _res, next) => {
  sanitizeForwardingHeaders(req);
  next();
});

// Middlewares
app.use(correlationMiddleware);
app.use(requestMetrics);
// Security Middlewares
const cspDirectives = config.isProduction ? {
  defaultSrc: ["'none'"],
  frameAncestors: ["'none'"],
  baseUri: ["'none'"],
  formAction: ["'none'"]
} : {
  defaultSrc: ["'self'"],
  frameAncestors: ["'none'"],
};

app.use(helmet({
  contentSecurityPolicy: { directives: cspDirectives },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));
app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

// SEP-1 Stellar Ecosystem Discovery (Issue #941).
// The /.well-known/stellar.toml specification mandates that CORS must be enabled
// for all origins (Access-Control-Allow-Origin: *). Mounted before the restricted
// application CORS middleware so external wallets and ecosystem scanners can read it.
app.use(wellKnownRoutes);

// CORS: explicitly define origin allowlists by environment. 
// Cross-origin access strictly requires configuration.
const corsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests (e.g. server-to-server, webhook)
    if (!origin) {
      return callback(null, true);
    }
    
    if (origin === 'null') {
      increment('sendam_cors_rejected_total', { reason: 'null_origin' });
      const err = new Error('CORS error: null origin not allowed');
      err.name = 'CorsError';
      return callback(err);
    }
    
    if (config.corsOrigins.includes(origin)) {
      return callback(null, true);
    }
    
    increment('sendam_cors_rejected_total', { reason: 'unapproved_origin' });
    const err = new Error('Not allowed by CORS');
    err.name = 'CorsError';
    return callback(err);
  },
  credentials: true,
};

app.use(cors(corsOptions));
app.use((err, req, res, next) => {
  if (err.name === 'CorsError' || err.message.includes('CORS')) {
    logger.warn('CORS request rejected', { origin: req.headers.origin, error: err.message });
    return res.status(403).json({ success: false, message: err.message });
  }
  next(err);
});

// JSON and form bodies. The webhook, SEP-24 and auth routers mount their own
// parsers (signature capture, their own limits), so they are left alone here.
const ROUTES_WITH_OWN_PARSER = ['/webhook', '/api/sep24', '/auth', '/api/auth'];
const jsonParser = express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } });
const urlencodedParser = express.urlencoded({ extended: true, limit: '100kb' });
app.use((req, res, next) => {
  const ownsParsing = ROUTES_WITH_OWN_PARSER.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`));
  if (ownsParsing) return next();
  return jsonParser(req, res, (err) => (err ? next(err) : urlencodedParser(req, res, next)));
});

// Access logs: the verbose, colorized 'dev' format is great locally but unfit
// for production log aggregation. Use the standard Apache 'combined' format in
// production so hosted log drains get parseable, complete request lines.
// The :url token is overridden so PII and credentials in query strings are
// redacted before morgan writes the line.
morgan.token('url', redactedUrlToken);
app.use(redactPii);
app.use(morgan(config.isProduction ? 'combined' : 'dev'));
app.use(requestMetrics);

// Body limit breaches are safe and observable.
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    increment('sendam_body_limit_exceeded_total', { route: req.path });
    if (!res.headersSent) {
      return res.status(413).json({ error: 'payload_too_large' });
    }
  }
  next(err);
});

// Rate limiting (REST). PostgreSQL-backed store so the per-IP window is shared
// across instances. The WhatsApp webhook is throttled separately, per sender,
// in its controller — Meta proxies all events through a few IPS, so an IP
// limiter there would throttle every user together.
const limiter = rateLimit({
  windowMs: config.rateLimit.apiWindowMs,
  max: config.rateLimit.apiMax,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PostgresRateStore(),
  // 429s flow through the standard error envelope so clients get a stable
  // `rate_limited` code instead of the express-rate-limit default shape.
  handler: (_req, _res, next) => next(new AppError('rate_limited')),
});
app.use('/api/', limiter);

// Prometheus scrape endpoint. It is deliberately outside the API limiter so a
// traffic spike cannot blind monitoring, and protected by a dedicated token.
app.get('/metrics', createQueueMetricsHandler());

app.use(healthRoutes);

app.get('/health/live', (_req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

app.get('/health/startup', (_req, res) => {
  res.status(startupComplete ? 200 : 503).json({ status: startupComplete ? 'ok' : 'starting' });
});

// Which Stellar network this instance is actually bound to (#284). Operators
// need to be able to confirm a deployment is on the network they think it is
// without reading its environment. Only public network identifiers are
// exposed — no keys, endpoints with credentials, or secrets.
app.get('/health/network', (_req, res) => {
  res.status(200).json(describeNetworkProfile(config.stellar.networkProfile));
});

app.get(['/health', '/health/ready'], async (req, res) => {
  const correlationId = getContext().correlationId || null;
  try {
    await Promise.race([
      Promise.all([prisma.$queryRaw`SELECT 1`, pingRedis(config.health.timeoutMs)]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Readiness check timed out')), config.health.timeoutMs)),
    ]);
    increment('sendam_health_checks_total', { status: 'ok' });
    res.status(200).json({ status: 'ok', db: 'connected', redis: 'connected', uptime: process.uptime(), correlationId });
  } catch (error) {
    increment('sendam_health_checks_total', { status: 'degraded' });
    logger.error('readiness_check_failed', error);
    res.status(503).json({ status: 'degraded', db: 'unknown', redis: 'unknown', uptime: process.uptime(), correlationId });
  }
});

app.get('/metrics', (_req, res) => {
  res.status(200).json(getMetricSnapshot());
});

// Routes
app.use('/federation', federationRoutes);
app.use('/webhook', webhookRoutes);
app.use('/auth', authRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/sep24', sep24Routes);
app.use('/api/receipts', receiptRoutes);

// The REST wallet API requires a SEP-10 application session. The feature flag
// remains an operational rollout and incident-response kill switch.
if (config.features.walletRestApi) {
  if (config.isProduction) {
    logger.info('Authenticated REST wallet API enabled in production.');
  }
  app.use('/api/wallet', walletRoutes);
} else {
  logger.info('REST wallet API (/api/wallet) is disabled. Set ENABLE_WALLET_REST_API=true to enable.');
}

app.use('/api/admin', adminRoutes);
app.use('/api/admin/retention', retentionRoutes);
app.use('/api/compliance', complianceRoutes);
app.use('/api/pricing', pricingRoutes);

// The chat simulator (/api/sim/*) is an unauthenticated dev/test harness and
// must not be reachable in production by accident. Gated by ENABLE_CHAT_SIM,
// defaulting off in production — same pattern as the REST wallet API above.
if (config.features.chatSim) {
  if (config.isProduction) {
    logger.warn('ENABLE_CHAT_SIM=true in production — the unauthenticated /api/sim routes are exposed.');
  }
  app.use('/api/sim', simRoutes);
} else {
  logger.info('Chat simulator (/api/sim) is disabled. Set enable_CHAT_SIM=true to enable.');
}

// Error Handling
app.use(notFound);
app.use(errorHandler);

app.markStartupComplete = () => { startupComplete = true; };

module.exports = app;