'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0'.repeat(64);

const prismaPath = require.resolve('../src/common/prisma');
const controllerPath = require.resolve('../src/controllers/admin.controller');

function loadWithPrisma(prismaStub) {
  delete require.cache[controllerPath];
  require.cache[prismaPath] = {
    id: prismaPath,
    filename: prismaPath,
    loaded: true,
    exports: prismaStub,
  };
  return require('../src/controllers/admin.controller');
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('getUser returns 404 when user is not found', async () => {
  const { getUser } = loadWithPrisma({
    user: { findUnique: async () => null },
  });
  const res = makeRes();
  await getUser({ params: { id: 'missing' } }, res, (err) => { throw err; });
  assert.equal(res.statusCode, 404);
});

test('getUser strips sensitive fields and masks phoneNumber', async () => {
  const { getUser } = loadWithPrisma({
    user: {
      findUnique: async () => ({
        id: 'u1',
        phoneNumber: '+2348012345678',
        whatsappName: 'Ada',
        pinHash: 'secret-hash',
        encryptedSecretKey: 'enc-secret',
        wallets: [
          {
            id: 'w1',
            chain: 'stellar',
            publicKey: 'GABC1234',
            network: 'testnet',
            funded: true,
            fundingState: 'succeeded',
            trustlineState: 'succeeded',
            createdAt: new Date('2026-12-01T00:00:00Z'),
          },
        ],
      }),
    },
  });
  const res = makeRes();
  await getUser({ params: { id: 'u1' } }, res, (err) => { throw err; });
  assert.equal(res.statusCode, 200);
  const data = res.body.data;
  assert.equal(data.phoneNumber, '***5678');
  assert.equal(Object.hasOwn(data, 'pinHash'), false);
  assert.equal(Object.hasOwn(data, 'encryptedSecretKey'), false);
  assert.equal(data.wallets.length, 1);
  assert.equal(data.wallets[0].publicKey, 'GABC1234');
});

test('getWallet returns 404 when wallet is not found', async () => {
  const { getWallet } = loadWithPrisma({
    wallet: { findUnique: async () => null },
  });
  const res = makeRes();
  await getWallet({ params: { id: 'missing' } }, res, (err) => { throw err; });
  assert.equal(res.statusCode, 404);
});

test('getWallet strips encryptedSecretKey and masks owner phoneNumber', async () => {
  const { getWallet } = loadWithPrisma({
    wallet: {
      findUnique: async () => ({
        id: 'w1',
        chain: 'stellar',
        publicKey: 'GABC1234',
        network: 'testnet',
        funded: true,
        fundingState: 'succeeded',
        trustlineState: 'succeeded',
        encryptedSecretKey: 'super-secret-enc',
        user: {
          id: 'u1',
          phoneNumber: '+2348012349999',
          whatsappName: 'Ada',
        },
      }),
    },
  });
  const res = makeRes();
  await getWallet({ params: { id: 'w1' } }, res, (err) => { throw err; });
  assert.equal(res.statusCode, 200);
  const data = res.body.data;
  assert.equal(Object.hasOwn(data, 'encryptedSecretKey'), false);
  assert.equal(data.userId.phoneNumber, '***9999');
  assert.equal(data.fundingState, 'succeeded');
  assert.equal(data.trustlineState, 'succeeded');
});

test('admin routes register GET /users/:id and GET /wallets/:id behind admin.read', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../src/routes/admin.routes.js'), 'utf8');
  assert.match(source, /router\.get\('\/users\/:id',\s*requireAdmin\('admin\.read'\),\s*adminController\.getUser\)/);
  assert.match(source, /router\.get\('\/wallets\/:id',\s*requireAdmin\('admin\.read'\),\s*adminController\.getWallet\)/);
});
