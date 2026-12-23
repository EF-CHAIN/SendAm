const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { Keypair } = require('@stellar/stellar-sdk');

const { createFederationRouter, parseFederationAddress } = require('../src/routes/federation.routes');

const withServer = async (router, run) => {
  const app = express();
  app.use('/federation', router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

test('SEP-2 GET /federation?q=+2348012345678*sendam.io&type=name returns account_id and CORS header', async () => {
  const kp = Keypair.random();
  const mockPrisma = {
    user: {
      findUnique: async ({ where }) => {
        if (where.phoneNumber === '+2348012345678') {
          return {
            id: 'user-1',
            phoneNumber: '+2348012345678',
            deletedAt: null,
            deactivatedAt: null,
            wallets: [{ chain: 'stellar', publicKey: kp.publicKey() }],
          };
        }
        return null;
      },
    },
  };

  const router = createFederationRouter({ prismaClient: mockPrisma, domain: 'sendam.io' });
  await withServer(router, async (base) => {
    const res = await fetch(`${base}/federation?q=${encodeURIComponent('+2348012345678*sendam.io')}&type=name`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.deepEqual(body, {
      stellar_address: '+2348012345678*sendam.io',
      account_id: kp.publicKey(),
    });
  });
});

test('SEP-2 GET /federation includes optional memo and memo_type when resolver provides one', async () => {
  const kp = Keypair.random();
  const mockPrisma = {
    user: {
      findUnique: async () => ({
        id: 'user-42',
        phoneNumber: '+2348012345678',
        deletedAt: null,
        deactivatedAt: null,
        wallets: [{ chain: 'stellar', publicKey: kp.publicKey() }],
      }),
    },
  };

  const router = createFederationRouter({
    prismaClient: mockPrisma,
    domain: 'sendam.io',
    resolveMemo: (user) => ({ memo: `uid:${user.id}`, memo_type: 'text' }),
  });

  await withServer(router, async (base) => {
    const res = await fetch(`${base}/federation?q=${encodeURIComponent('+2348012345678*sendam.io')}&type=name`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.account_id, kp.publicKey());
    assert.equal(body.memo_type, 'text');
    assert.equal(body.memo, 'uid:user-42');
  });
});

test('SEP-2 GET /federation returns 404 for unknown user, wrong domain, or deactivated user', async () => {
  const mockPrisma = {
    user: {
      findUnique: async ({ where }) => {
        if (where.phoneNumber === '+2348099999999') {
          return {
            id: 'user-deactivated',
            phoneNumber: '+2348099999999',
            deletedAt: null,
            deactivatedAt: new Date(),
            wallets: [{ chain: 'stellar', publicKey: Keypair.random().publicKey() }],
          };
        }
        return null;
      },
    },
  };

  const router = createFederationRouter({ prismaClient: mockPrisma, domain: 'sendam.io' });
  await withServer(router, async (base) => {
    const unknown = await fetch(`${base}/federation?q=${encodeURIComponent('+2348011111111*sendam.io')}&type=name`);
    assert.equal(unknown.status, 404);

    const wrongDomain = await fetch(`${base}/federation?q=${encodeURIComponent('+2348012345678*other.io')}&type=name`);
    assert.equal(wrongDomain.status, 404);

    const deactivated = await fetch(`${base}/federation?q=${encodeURIComponent('+2348099999999*sendam.io')}&type=name`);
    assert.equal(deactivated.status, 404);
  });
});

test('SEP-2 GET /federation supports type=id reverse lookup and rejects invalid queries with 400', async () => {
  const kp = Keypair.random();
  const mockPrisma = {
    wallet: {
      findFirst: async ({ where }) => {
        if (where.publicKey === kp.publicKey()) {
          return {
            publicKey: kp.publicKey(),
            user: { phoneNumber: '+2348012345678', deletedAt: null, deactivatedAt: null },
          };
        }
        return null;
      },
    },
  };

  const router = createFederationRouter({ prismaClient: mockPrisma, domain: 'sendam.io' });
  await withServer(router, async (base) => {
    const reverse = await fetch(`${base}/federation?q=${encodeURIComponent(kp.publicKey())}&type=id`);
    assert.equal(reverse.status, 200);
    assert.deepEqual(await reverse.json(), {
      stellar_address: '+2348012345678*sendam.io',
      account_id: kp.publicKey(),
    });

    const missingParams = await fetch(`${base}/federation?q=foo`);
    assert.equal(missingParams.status, 400);

    const badType = await fetch(`${base}/federation?q=foo*sendam.io&type=txid`);
    assert.equal(badType.status, 400);
  });
});

test('parseFederationAddress normalizes case and rejects malformed addresses', () => {
  assert.deepEqual(parseFederationAddress('  ALICE*SENDAM.IO  '), {
    name: 'alice',
    domain: 'sendam.io',
  });
  assert.deepEqual(parseFederationAddress('+2348012345678*SendAm.IO'), {
    name: '+2348012345678',
    domain: 'sendam.io',
  });

  for (const invalid of ['', 'no-asterisk', 'a*b*c', '*sendam.io', 'alice*', '   *   ', null, 123]) {
    assert.equal(parseFederationAddress(invalid), null);
  }
});

test('SEP-2 type=name handles uppercase domain/type case-insensitively and sets CORS header', async () => {
  const kp = Keypair.random();
  const internalUserId = 'usr_internal_secret_99123';
  const mockPrisma = {
    user: {
      findUnique: async ({ where }) => {
        if (where.phoneNumber === '+2348012345678') {
          return {
            id: internalUserId,
            phoneNumber: '+2348012345678',
            deletedAt: null,
            deactivatedAt: null,
            wallets: [{ id: 'wlt_internal_77', chain: 'stellar', publicKey: kp.publicKey() }],
          };
        }
        return null;
      },
    },
  };

  const router = createFederationRouter({ prismaClient: mockPrisma, domain: 'SendAm.IO' });
  await withServer(router, async (base) => {
    const res = await fetch(
      `${base}/federation?q=${encodeURIComponent('08012345678*SENDAM.IO')}&type=NAME`
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const raw = await res.text();
    assert.ok(!raw.includes(internalUserId), 'Must not leak internal user ID');
    assert.ok(!raw.includes('wlt_internal_77'), 'Must not leak internal wallet ID');

    const body = JSON.parse(raw);
    assert.deepEqual(body, {
      stellar_address: '+2348012345678*sendam.io',
      account_id: kp.publicKey(),
    });
  });
});

test('SEP-2 type=id reverse lookup handles uppercase type, unknown/deleted accounts, invalid account_id, and never leaks internal user IDs', async () => {
  const activeKp = Keypair.random();
  const deletedKp = Keypair.random();
  const unknownKp = Keypair.random();
  const activeUserId = 'usr_internal_active_555';
  const deletedUserId = 'usr_internal_deleted_666';

  const mockPrisma = {
    wallet: {
      findFirst: async ({ where }) => {
        if (where.publicKey === activeKp.publicKey()) {
          return {
            id: 'wlt_active_1',
            publicKey: activeKp.publicKey(),
            userId: activeUserId,
            user: {
              id: activeUserId,
              phoneNumber: '+2348012345678',
              deletedAt: null,
              deactivatedAt: null,
            },
          };
        }
        if (where.publicKey === deletedKp.publicKey()) {
          return {
            id: 'wlt_deleted_2',
            publicKey: deletedKp.publicKey(),
            userId: deletedUserId,
            user: {
              id: deletedUserId,
              phoneNumber: '+2348099999999',
              deletedAt: new Date(),
              deactivatedAt: null,
            },
          };
        }
        return null;
      },
    },
  };

  const router = createFederationRouter({ prismaClient: mockPrisma, domain: 'sendam.io' });
  await withServer(router, async (base) => {
    const okRes = await fetch(`${base}/federation?q=${encodeURIComponent(activeKp.publicKey())}&type=ID`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('access-control-allow-origin'), '*');
    const okRaw = await okRes.text();
    assert.ok(!okRaw.includes(activeUserId), 'Must not leak internal user ID on reverse lookup');
    assert.deepEqual(JSON.parse(okRaw), {
      stellar_address: '+2348012345678*sendam.io',
      account_id: activeKp.publicKey(),
    });

    const unknownRes = await fetch(`${base}/federation?q=${encodeURIComponent(unknownKp.publicKey())}&type=id`);
    assert.equal(unknownRes.status, 404);
    assert.equal(unknownRes.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await unknownRes.json(), { detail: 'Account not found' });

    const deletedRes = await fetch(`${base}/federation?q=${encodeURIComponent(deletedKp.publicKey())}&type=id`);
    assert.equal(deletedRes.status, 404);
    assert.equal(deletedRes.headers.get('access-control-allow-origin'), '*');
    const deletedRaw = await deletedRes.text();
    assert.ok(!deletedRaw.includes(deletedUserId), 'Must not leak internal user ID on 404');

    const invalidIdRes = await fetch(`${base}/federation?q=not-a-stellar-key&type=id`);
    assert.equal(invalidIdRes.status, 400);
    assert.equal(invalidIdRes.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await invalidIdRes.json(), { detail: 'Invalid Stellar account_id' });
  });
});

test('SEP-2 preserves Access-Control-Allow-Origin: * on all 400/404 errors and OPTIONS preflight without leaking internal IDs', async () => {
  const noWalletUserId = 'usr_internal_nowallet_888';
  const mockPrisma = {
    user: {
      findUnique: async ({ where }) => {
        if (where.phoneNumber === '+2348022222222') {
          return {
            id: noWalletUserId,
            phoneNumber: '+2348022222222',
            deletedAt: null,
            deactivatedAt: null,
            wallets: [],
          };
        }
        return null;
      },
    },
  };

  const router = createFederationRouter({ prismaClient: mockPrisma, domain: 'sendam.io' });
  await withServer(router, async (base) => {
    // OPTIONS preflight
    const preflight = await fetch(`${base}/federation`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, OPTIONS');

    // Invalid q formats & missing/unsupported type (400)
    const badRequests = [
      '/federation',
      '/federation?type=name',
      '/federation?q=alice*sendam.io',
      '/federation?q=no-asterisk&type=name',
      '/federation?q=a*b*sendam.io&type=name',
      '/federation?q=*sendam.io&type=name',
      '/federation?q=alice*&type=name',
      '/federation?q=alice*sendam.io&type=forward',
      '/federation?q=a*sendam.io&q=b*sendam.io&type=name',
    ];

    for (const path of badRequests) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 400, `Expected 400 for ${path}`);
      assert.equal(res.headers.get('access-control-allow-origin'), '*', `Expected CORS * for ${path}`);
      const body = await res.json();
      assert.equal(typeof body.detail, 'string');
    }

    // Unknown handles & user without Stellar wallet (404)
    const notFoundPaths = [
      `/federation?q=${encodeURIComponent('ALICE*SENDAM.IO')}&type=name`,
      `/federation?q=${encodeURIComponent('+2348022222222*sendam.io')}&type=name`,
      `/federation?q=${encodeURIComponent('+2348012345678*OTHER.IO')}&type=name`,
    ];

    for (const path of notFoundPaths) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 404, `Expected 404 for ${path}`);
      assert.equal(res.headers.get('access-control-allow-origin'), '*', `Expected CORS * for ${path}`);
      const raw = await res.text();
      assert.ok(!raw.includes(noWalletUserId), `Must not leak internal user ID for ${path}`);
    }
  });
});
