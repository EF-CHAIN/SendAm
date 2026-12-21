'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-1234567890';

const prismaPath = require.resolve('../src/common/prisma');
const requireAdminPath = require.resolve('../src/middlewares/requireAdmin');
const auditPath = require.resolve('../src/common/audit.service');
const controllerPath = require.resolve('../src/compliance/compliance.controller');
const privacyControllerPath = require.resolve('../src/compliance/privacy.controller');
const routesPath = require.resolve('../src/compliance/compliance.routes');

function loadComplianceApp({ prismaStub, adminFromReq }) {
  delete require.cache[controllerPath];
  delete require.cache[routesPath];

  require.cache[prismaPath] = {
    id: prismaPath,
    filename: prismaPath,
    loaded: true,
    exports: prismaStub,
  };

  require.cache[privacyControllerPath] = {
    id: privacyControllerPath,
    filename: privacyControllerPath,
    loaded: true,
    exports: {
      exportOwnData: (_req, res) => res.json({}),
      requestOwnErasure: (_req, res) => res.json({}),
    },
  };

  require.cache[auditPath] = {
    id: auditPath,
    filename: auditPath,
    loaded: true,
    exports: {
      writeAuditLog: async () => null,
    },
  };

  require.cache[requireAdminPath] = {
    id: requireAdminPath,
    filename: requireAdminPath,
    loaded: true,
    exports: (permission) => (req, res, next) => {
      const admin = adminFromReq(req);
      if (!admin) return res.status(401).json({ success: false, message: 'Unauthorized' });
      if (permission && !admin.permissions.includes(permission) && !admin.permissions.includes('*')) {
        return res.status(403).json({ success: false, message: 'Forbidden' });
      }
      req.admin = admin;
      next();
    },
  };

  const router = require('../src/compliance/compliance.routes');
  const app = express();
  app.use(express.json());
  app.use('/api/compliance', router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ success: false, message: err.message }));
  return app;
}

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const makeProfile = (overrides = {}) => ({
  id: 'kyc-1',
  userId: 'u-1',
  status: 'pending',
  tier: 0,
  riskScore: 10,
  sanctionsStatus: 'not_screened',
  custodyStatus: 'not_reviewed',
  deniedReason: null,
  sanctionsScreenedAt: null,
  custodyReviewedAt: null,
  updatedAt: new Date('2026-12-16T10:00:00.000Z'),
  ...overrides,
});

const defaultAdminFromReq = (req) => {
  const role = req.headers['x-test-role'];
  if (!role) return null;
  if (role === 'readonly') return { id: 'admin-ro', role: 'viewer', permissions: ['admin.read'] };
  if (role === 'maker') return { id: 'admin-1', role: 'compliance', permissions: ['compliance.write'] };
  if (role === 'checker') return { id: 'admin-2', role: 'compliance', permissions: ['compliance.write'] };
  return null;
};

test('POST /api/compliance/kyc/:id/review enforces 401, 403, 400 without updatedAt, and 200 on valid approve', async () => {
  const profile = makeProfile();
  const app = loadComplianceApp({
    adminFromReq: defaultAdminFromReq,
    prismaStub: {
      kycProfile: {
        findUnique: async ({ where }) => (where.id === 'kyc-1' ? profile : null),
        update: async ({ data }) => ({ ...profile, ...data, updatedAt: new Date('2026-12-16T10:05:00.000Z') }),
      },
      user: { update: async () => ({}) },
      administrator: { findUnique: async ({ where }) => ({ id: where.id, role: 'compliance' }) },
      kycApproval: { create: async ({ data }) => ({ id: 'appr-1', ...data }) },
    },
  });

  await withServer(app, async (base) => {
    const r401 = await fetch(`${base}/api/compliance/kyc/kyc-1/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'approved', updatedAt: profile.updatedAt.toISOString(), reason: 'ok' }),
    });
    assert.equal(r401.status, 401);

    const r403 = await fetch(`${base}/api/compliance/kyc/kyc-1/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'readonly' },
      body: JSON.stringify({ status: 'approved', updatedAt: profile.updatedAt.toISOString(), reason: 'ok' }),
    });
    assert.equal(r403.status, 403);

    const r400 = await fetch(`${base}/api/compliance/kyc/kyc-1/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'maker' },
      body: JSON.stringify({ status: 'approved', reason: 'ok' }),
    });
    assert.equal(r400.status, 400);

    const r200 = await fetch(`${base}/api/compliance/kyc/kyc-1/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'maker' },
      body: JSON.stringify({ status: 'approved', updatedAt: profile.updatedAt.toISOString(), reason: 'approved_by_reviewer' }),
    });
    assert.equal(r200.status, 200);
    const body = await r200.json();
    assert.equal(body.data.status, 'approved');
  });
});

test('POST /api/compliance/kyc/:id/review returns 202 pending_approval for override and /approve finalizes', async () => {
  const profile = makeProfile({ status: 'pending', tier: 0 });
  let storedApproval = null;
  const app = loadComplianceApp({
    adminFromReq: defaultAdminFromReq,
    prismaStub: {
      kycProfile: {
        findUnique: async ({ where }) => (where.id === 'kyc-1' ? profile : null),
        update: async ({ data }) => ({ ...profile, ...data, updatedAt: new Date('2026-12-16T10:05:00.000Z') }),
      },
      user: { update: async () => ({}) },
      administrator: { findUnique: async ({ where }) => ({ id: where.id, role: 'compliance' }) },
      kycApproval: {
        create: async ({ data }) => {
          storedApproval = { id: 'appr-1', ...data };
          return storedApproval;
        },
        findUnique: async ({ where }) => (storedApproval && where.id === storedApproval.id ? storedApproval : null),
        update: async ({ data }) => {
          storedApproval = { ...storedApproval, ...data };
          return storedApproval;
        },
      },
    },
  });

  await withServer(app, async (base) => {
    const r202 = await fetch(`${base}/api/compliance/kyc/kyc-1/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'maker' },
      body: JSON.stringify({
        status: 'approved',
        tier: 3,
        updatedAt: profile.updatedAt.toISOString(),
        reason: 'high_impact_tier_override',
      }),
    });
    const pendingBody = await r202.json();
    assert.equal(r202.status, 202, JSON.stringify(pendingBody));
    assert.equal(pendingBody.data.status, 'pending_approval');
    assert.equal(pendingBody.data.approvalId, 'appr-1');

    const rSame = await fetch(`${base}/api/compliance/kyc/appr-1/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'maker' },
      body: JSON.stringify({}),
    });
    assert.equal(rSame.status, 403);

    const rChecker = await fetch(`${base}/api/compliance/kyc/appr-1/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'checker' },
      body: JSON.stringify({}),
    });
    assert.equal(rChecker.status, 200);
  });
});
