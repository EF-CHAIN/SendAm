'use strict';

// Guard for #1313: `requireAdmin` is a factory (`requireAdmin('compliance.read')`
// returns the middleware chain). Registering it uncalled makes Express run it as
// `requireAdmin(req, res, next)`, which returns an array and never answers, so
// the request hangs. These tests fail if any router in apps/api/src does that.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-1234567890';

const SRC = path.resolve(__dirname, '../src');

function sourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// `requireAdmin` used as a value (followed by `,` or `)`) instead of called.
// Comments are stripped first so prose that names it does not count.
const BARE_USE = /\brequireAdmin\s*[,)]/g;

function bareUses(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return [...code.matchAll(BARE_USE)].length;
}

test('no source file passes requireAdmin to a router uncalled', () => {
  const offenders = sourceFiles(SRC)
    .filter((file) => !file.endsWith(path.join('middlewares', 'requireAdmin.js')))
    .filter((file) => bareUses(fs.readFileSync(file, 'utf8')) > 0)
    .map((file) => path.relative(SRC, file));
  assert.deepEqual(offenders, []);
});

test('the scan catches the bug it guards against', () => {
  assert.equal(bareUses("router.get('/kyc/:phone',\n  requireAdmin,\n  handler)"), 1);
  assert.equal(bareUses("router.get('/x', requireAdmin)"), 1);
  assert.equal(bareUses("router.get('/x', requireAdmin('compliance.read'), h)"), 0);
  assert.equal(bareUses('// requireAdmin, in a comment\nconst x = 1;'), 0);
});

// Every layer handle, including the middlewares inside each route.
function layerHandles(router) {
  const handles = [];
  for (const layer of router.stack || []) {
    handles.push(layer.handle);
    if (layer.route) for (const inner of layer.route.stack) handles.push(inner.handle);
  }
  return handles;
}

// The real requireAdmin, with its two collaborators stubbed: tokens map to admins,
// and audit writes are dropped.
const adminAuthPath = require.resolve('../src/services/adminAuth.service');
const auditPath = require.resolve('../src/common/audit.service');
const requireAdminPath = require.resolve('../src/middlewares/requireAdmin');
const routesPath = require.resolve('../src/compliance/compliance.routes');
const controllerPath = require.resolve('../src/compliance/compliance.controller');

const ADMINS = {
  'reader-token': { id: 'a1', permissions: ['admin.read'] },
  'compliance-token': { id: 'a2', permissions: ['admin.read', 'compliance.read', 'compliance.write'] },
};

function stub(modulePath, exports) {
  require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
}

function loadComplianceRouter() {
  stub(adminAuthPath, {
    verifyToken: async (token) => ADMINS[token] || null,
    hasPermission: (admin, permission) =>
      Boolean(admin?.permissions?.includes('*') || admin?.permissions?.includes(permission)),
  });
  stub(auditPath, { writeAuditLog: async () => null });
  // Every other compliance handler answers 200; only getProfile matters here.
  const getProfile = (req, res) =>
    res.status(404).json({ success: false, message: `No KYC profile for ${req.params.phone}` });
  const okHandler = (_req, res) => res.json({});
  stub(controllerPath, new Proxy({}, { get: (_t, name) => (name === 'getProfile' ? getProfile : okHandler) }));
  delete require.cache[requireAdminPath];
  delete require.cache[routesPath];
  const requireAdmin = require(requireAdminPath);
  const router = require(routesPath);
  return { requireAdmin, router };
}

async function request(router, urlPath, headers = {}) {
  const app = express();
  app.use(express.json());
  app.use('/api/compliance', router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ message: err.message }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    // A hang is the bug: give up after 2s instead of waiting for the runner's timeout.
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { headers, signal: AbortSignal.timeout(2000) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the compliance router never registers the bare requireAdmin factory', () => {
  const { requireAdmin, router } = loadComplianceRouter();
  assert.ok(!layerHandles(router).includes(requireAdmin));
});

test('GET /api/compliance/kyc/:phone answers 401 without a token instead of hanging', async () => {
  const { router } = loadComplianceRouter();
  const res = await request(router, '/api/compliance/kyc/2348012345678');
  assert.equal(res.status, 401);
});

test('GET /api/compliance/kyc/:phone answers 403 for an admin without compliance.read', async () => {
  const { router } = loadComplianceRouter();
  const res = await request(router, '/api/compliance/kyc/2348012345678', { authorization: 'Bearer reader-token' });
  assert.equal(res.status, 403);
});

test('GET /api/compliance/kyc/:phone reaches the controller for a compliance admin', async () => {
  const { router } = loadComplianceRouter();
  const res = await request(router, '/api/compliance/kyc/2348012345678', { authorization: 'Bearer compliance-token' });
  assert.equal(res.status, 404);
  assert.match(res.body.message, /2348012345678/);
});
