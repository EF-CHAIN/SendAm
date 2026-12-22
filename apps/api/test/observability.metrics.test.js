const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const {
  increment,
  observeDuration,
  setGauge,
  renderMetrics,
  metricsHandler,
  resetMetrics,
} = require('../src/observability/metrics');

beforeEach(() => resetMetrics());

test('renders Prometheus counters and histograms with bounded labels', () => {
  increment('sendam_http_requests_total', { method: 'GET', route: '/health', status_code: 200 });
  observeDuration('sendam_http_request_duration_seconds', { method: 'GET', route: '/health', status_code: 200 }, 0.2);
  setGauge('sendam_test_gauge', 7, { process: 'worker' });
  const body = renderMetrics();
  assert.match(body, /sendam_http_requests_total\{method="GET",route="\/health",status_code="200"\} 1/);
  assert.match(body, /sendam_http_request_duration_seconds_count.* 1/);
  assert.match(body, /sendam_process_resident_memory_bytes/);
  assert.match(body, /sendam_test_gauge\{process="worker"\} 7/);
});

test('metrics endpoint requires the dedicated bearer token', () => {
  process.env.METRICS_TOKEN = 'metrics-token-at-least-32-characters';
  const makeResponse = () => ({
    statusCode: null,
    body: null,
    sendStatus(code) { this.statusCode = code; return this; },
    type() { return this; },
    send(body) { this.statusCode = 200; this.body = body; return this; },
  });
  const denied = makeResponse();
  metricsHandler({ get: () => 'Bearer wrong' }, denied);
  assert.equal(denied.statusCode, 403);

  const allowed = makeResponse();
  metricsHandler({ get: () => `Bearer ${process.env.METRICS_TOKEN}` }, allowed);
  assert.equal(allowed.statusCode, 200);
  assert.match(allowed.body, /sendam_process_uptime_seconds/);
  delete process.env.METRICS_TOKEN;
});

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const API_SRC_ROOT = path.resolve(__dirname, '..', 'src');
const PROM_RULES_PATH = path.join(REPO_ROOT, 'observability', 'prometheus-rules.yml');
const GRAFANA_DASHBOARD_PATH = path.join(REPO_ROOT, 'observability', 'grafana-dashboard.json');

const METRIC_REFERENCE = /\b(?:sendam|stellar|bullmq)_[a-z][a-z0-9_]*\b/g;
const METRIC_CALL = /\b(?:increment|observeDuration|setGauge)\(\s*['"`]((?:sendam|stellar|bullmq)_[a-z0-9_]+)['"`]/g;
const METRIC_CONSTANT = /\b(?:const|let|var)\s+[A-Z][A-Z0-9_]*\s*=\s*['"`]((?:sendam|stellar|bullmq)_[a-z0-9_]+)['"`]/g;

const listSourceFiles = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const fullPath = path.join(directory, entry.name);
  if (entry.isDirectory()) return listSourceFiles(fullPath);
  return path.extname(entry.name) === '.js' ? [fullPath] : [];
});

const registeredMetricNames = () => {
  const names = new Set();
  for (const file of listSourceFiles(API_SRC_ROOT)) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(METRIC_CALL)) names.add(match[1]);
    for (const match of source.matchAll(METRIC_CONSTANT)) names.add(match[1]);
  }
  for (const match of renderMetrics().matchAll(/^# TYPE ((?:sendam|stellar|bullmq)_[a-z0-9_]+)/gm)) {
    names.add(match[1]);
  }
  return names;
};

const isRegisteredMetric = (name, names) => {
  if (names.has(name)) return true;
  for (const suffix of ['_bucket', '_sum', '_count']) {
    if (name.endsWith(suffix)) return names.has(name.slice(0, -suffix.length));
  }
  return false;
};

const metricReferences = (expressions) => {
  const references = new Set();
  for (const expression of expressions) {
    for (const match of expression.matchAll(METRIC_REFERENCE)) references.add(match[0]);
  }
  return references;
};

const parsePrometheusExpressions = () => {
  const document = yaml.load(fs.readFileSync(PROM_RULES_PATH, 'utf8'));
  assert.ok(Array.isArray(document?.groups), 'Prometheus rules must define groups');
  assert.ok(document.groups.length > 0, 'Prometheus rules must define at least one group');
  const expressions = [];
  for (const group of document.groups) {
    assert.ok(typeof group.name === 'string' && group.name.length > 0, 'each rule group must have a name');
    assert.ok(Array.isArray(group.rules), `rule group ${group.name} must define rules`);
    for (const rule of group.rules) {
      assert.equal(typeof rule.expr, 'string', `rule ${rule.alert || '(unnamed)'} must define expr`);
      expressions.push(rule.expr);
    }
  }
  return expressions;
};

const parseGrafanaExpressions = () => {
  const dashboard = JSON.parse(fs.readFileSync(GRAFANA_DASHBOARD_PATH, 'utf8'));
  assert.ok(Array.isArray(dashboard?.panels), 'Grafana dashboard must define panels');
  assert.ok(dashboard.panels.length > 0, 'Grafana dashboard must define at least one panel');
  const expressions = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'expr' && typeof value === 'string') expressions.push(value);
      else visit(value);
    }
  };
  visit(dashboard);
  return expressions;
};

test('Prometheus rules YAML parses and every rule has an expression', () => {
  const expressions = parsePrometheusExpressions();
  assert.ok(expressions.length > 0, 'Prometheus rules must contain at least one rule expression');
});

test('Prometheus rules reference only metrics defined in apps/api/src', () => {
  const expressions = parsePrometheusExpressions();
  const registered = registeredMetricNames();
  const missing = [...metricReferences(expressions)]
    .filter((name) => !isRegisteredMetric(name, registered))
    .sort();
  assert.deepEqual(missing, [], `Prometheus rules reference undefined metrics: ${missing.join(', ')}`);
});

test('Grafana dashboard JSON parses and has at least one panel', () => {
  const dashboard = JSON.parse(fs.readFileSync(GRAFANA_DASHBOARD_PATH, 'utf8'));
  assert.ok(Array.isArray(dashboard.panels) && dashboard.panels.length > 0);
});

test('Grafana dashboard references only metrics defined in apps/api/src', () => {
  const expressions = parseGrafanaExpressions();
  const registered = registeredMetricNames();
  const missing = [...metricReferences(expressions)]
    .filter((name) => !isRegisteredMetric(name, registered))
    .sort();
  assert.deepEqual(missing, [], `Grafana dashboard references undefined metrics: ${missing.join(', ')}`);
});
