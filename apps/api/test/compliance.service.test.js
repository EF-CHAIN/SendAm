const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { convert } = require('../src/utils/money');

const injectMock = (relativeFromSrc, factory) => {
  const abs = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[abs] = {
    id: abs,
    filename: abs,
    loaded: true,
    exports: factory(),
  };
};

const mockFindUnique = async () => null;
const mockCreate = async (input) => ({ id: 'profile_1', ...input.data });
const mockUpdate = async ({ where, data }) => ({ id: where.id || 'profile_1', ...data });
const prismaMock = {
  kycProfile: {
    findUnique: mockFindUnique,
    create: mockCreate,
    update: mockUpdate,
  },
  kycVerification: {
    create: async (input) => ({ id: 'kv_1', ...input.data }),
    count: async () => 0,
    findFirst: async () => null,
  },
  user: {
    update: async ({ where, data }) => ({ id: where.id, ...data }),
  },
  transaction: {
    findMany: async () => [],
  },
  sanctionsScreeningResult: {
    create: async (input) => ({ id: 'screening_1', ...input.data }),
  },
  auditLog: {
    findFirst: async () => null,
    create: async () => ({ id: 'audit_1' }),
  },
  auditChainHead: {
    findUnique: async () => null,
    create: async ({ data }) => data,
    update: async ({ data }) => data,
  },
  workflowEvent: {
    findFirst: async () => null,
    create: async () => null,
  },
};
prismaMock.$transaction = async (fn) => fn(prismaMock);

const smileIdMock = {
  submitVerification: async () => {},
  verifyCallback: () => true,
};

const envMock = {
  compliance: {
    provider: 'smileid',
    policyCurrency: 'NGN',
    policyVersion: '1',
    policyFxMaxAgeMs: 300000,
    tierLimits: {
      0: { daily: '0.00', single: '0.00' },
      1: { daily: '50000.00', single: '20000.00' },
      2: { daily: '500000.00', single: '200000.00' },
      3: { daily: '5000000.00', single: '1000000.00' },
    },
  },
  pricing: {
    exchangeRateApiKey: 'test-fx-key',
    coinGeckoApiKey: 'test-cg-key',
  },
};

injectMock('common/prisma', () => prismaMock);
injectMock('utils/logger', () => ({ info: () => {}, warn: () => {}, error: () => {}, sanitize: (value) => value }));
injectMock('compliance/smileId.provider', () => smileIdMock);
injectMock('config/env', () => envMock);

const {
  getOrCreateKycProfile,
  enforceTransactionPolicy,
  calculateRiskScore,
  POLICY_ERROR_CODES,
} = require('../src/compliance/compliance.service');

const user = { id: 'user_1', phoneNumber: '+1234567890', kycTier: 1 };
const now = new Date('2026-08-28T09:00:00.000Z');

const approvedProfile = (overrides = {}) => ({
  id: 'profile_ok',
  userId: user.id,
  provider: 'smileid',
  tier: 1,
  status: 'approved',
  sanctionsStatus: 'cleared',
  custodyStatus: 'not_reviewed',
  riskScore: 0,
  ...overrides,
});

const resetPrisma = () => {
  prismaMock.kycProfile.findUnique = mockFindUnique;
  prismaMock.kycProfile.create = mockCreate;
  prismaMock.kycProfile.update = mockUpdate;
  prismaMock.kycVerification.create = async (input) => ({ id: 'kv_1', ...input.data });
  prismaMock.kycVerification.count = async () => 0;
  prismaMock.kycVerification.findFirst = async () => null;
  prismaMock.user.update = async ({ where, data }) => ({ id: where.id, ...data });
  prismaMock.transaction.findMany = async () => [];
  prismaMock.sanctionsScreeningResult.create = async (input) => ({ id: 'screening_1', ...input.data });
  prismaMock.auditLog.findFirst = async () => null;
  prismaMock.auditLog.create = async () => ({ id: 'audit_1' });
  prismaMock.auditChainHead.findUnique = async () => null;
  prismaMock.auditChainHead.create = async ({ data }) => data;
  prismaMock.auditChainHead.update = async ({ data }) => data;
  prismaMock.workflowEvent.findFirst = async () => null;
  prismaMock.workflowEvent.create = async () => null;
};

const usdcRate = async () => ({ rate: '1550.00', fetchedAt: now });
const xlmRates = {
  fetchCryptoUsdRate: async () => ({ rate: '0.20', fetchedAt: now }),
  fetchFiatRate: async () => ({ rate: '1550.00', fetchedAt: now }),
};

test('getOrCreateKycProfile creates a profile when none exists', async () => {
  resetPrisma();
  const profile = await getOrCreateKycProfile(user);
  assert.equal(profile.userId, user.id);
  assert.equal(profile.provider, 'smileid');
  assert.equal(profile.tier, 1);
  assert.equal(profile.status, 'approved');
  assert.equal(profile.sanctionsStatus, 'not_screened');
  assert.equal(profile.custodyStatus, 'not_reviewed');
});

test('calculateRiskScore includes profile risk and cross-border risk', () => {
  const score = calculateRiskScore({ amount: '80000', routeType: 'cross_border', destinationCountry: 'US', profileRiskScore: 20 });
  assert.ok(score >= 80, 'score should reach manual review threshold');
});

test('calculateRiskScore amount bands use NGN, not settlement-asset units', () => {
  assert.equal(calculateRiskScore({ amount: '50000.00', asset: 'NGN', routeType: 'domestic', destinationCountry: 'NG' }), 10);
  assert.equal(calculateRiskScore({ amount: '50000.01', asset: 'NGN', routeType: 'domestic', destinationCountry: 'NG' }), 20);
  assert.equal(calculateRiskScore({ amount: '100000.01', asset: 'NGN', routeType: 'domestic', destinationCountry: 'NG' }), 50);
  const xlmNativeMisread = calculateRiskScore({
    amount: convert({ amount: '50000.0000000', sourceAsset: 'XLM', targetAsset: 'NGN', rate: '0.50' }),
    asset: 'NGN',
    routeType: 'domestic',
    destinationCountry: 'NG',
  });
  assert.equal(xlmNativeMisread, 10);
});

test('enforceTransactionPolicy rejects if KYC not approved', async () => {
  resetPrisma();
  prismaMock.kycProfile.findUnique = async () => ({ id: 'profile_2', userId: user.id, provider: 'smileid', tier: 0, status: 'pending', sanctionsStatus: 'not_screened', custodyStatus: 'not_reviewed' });
  await assert.rejects(
    () => enforceTransactionPolicy({ user, amount: '100', routeType: 'domestic', destinationCountry: 'NG' }),
    { message: 'KYC approval is required before sending money.' },
  );
});

test('enforceTransactionPolicy rejects blocked sanctions destination', async () => {
  resetPrisma();
  prismaMock.kycProfile.findUnique = async () => ({ id: 'profile_3', userId: user.id, provider: 'smileid', tier: 1, status: 'approved', sanctionsStatus: 'not_screened', custodyStatus: 'not_reviewed' });
  await assert.rejects(
    () => enforceTransactionPolicy({ user, amount: '100', routeType: 'domestic', destinationCountry: 'IR' }),
    { message: 'Country IR is on the static blocked list.' },
  );
});

test('enforceTransactionPolicy rejects review sanctions destination', async () => {
  resetPrisma();
  let updated;
  prismaMock.kycProfile.findUnique = async () => ({ id: 'profile_4', userId: user.id, provider: 'smileid', tier: 1, status: 'approved', sanctionsStatus: 'not_screened', custodyStatus: 'not_reviewed' });
  prismaMock.kycProfile.update = async ({ where, data }) => { updated = data; return { id: where.id, ...data }; };

  await assert.rejects(
    () => enforceTransactionPolicy({ user, amount: '100', routeType: 'domestic', destinationCountry: 'RU' }),
    { message: /manual compliance review/ },
  );
  assert.equal(updated.sanctionsStatus, 'review');
});

test('fiat-routed NGN payments compare limits in NGN without FX', async () => {
  resetPrisma();
  prismaMock.kycProfile.findUnique = async () => approvedProfile();
  prismaMock.kycProfile.update = async ({ where, data }) => ({ id: where.id, ...approvedProfile(), ...data });

  const result = await enforceTransactionPolicy({
    user,
    amount: '15000.00',
    asset: 'NGN',
    routeType: 'domestic',
    destinationCountry: 'NG',
    now,
  });
  assert.equal(result.policySnapshot.source, 'identity');
  assert.equal(result.policySnapshot.convertedAmount, '15000.00');
  assert.equal(result.riskScore, 10);
});

test('economically equivalent USDC and XLM receive the same limit and risk treatment', async () => {
  resetPrisma();
  prismaMock.kycProfile.findUnique = async () => approvedProfile();
  prismaMock.kycProfile.update = async ({ where, data }) => ({ id: where.id, ...approvedProfile(), ...data });

  const usdc = await enforceTransactionPolicy({
    user,
    amount: '1.0000000',
    asset: 'USDC',
    routeType: 'domestic',
    destinationCountry: 'NG',
    now,
    fetchFiatRate: usdcRate,
  });
  const xlm = await enforceTransactionPolicy({
    user,
    amount: '5.0000000',
    asset: 'XLM',
    routeType: 'domestic',
    destinationCountry: 'NG',
    now,
    ...xlmRates,
  });

  assert.equal(usdc.policySnapshot.convertedAmount, '1550.00');
  assert.equal(xlm.policySnapshot.convertedAmount, '1550.00');
  assert.equal(usdc.riskScore, xlm.riskScore);
});

test('enforceTransactionPolicy aggregates daily totals across assets in NGN', async () => {
  resetPrisma();
  let where;
  prismaMock.kycProfile.findUnique = async () => approvedProfile();
  prismaMock.kycProfile.update = async ({ where: w, data }) => ({ id: w.id, ...approvedProfile(), ...data });
  prismaMock.transaction.findMany = async (query) => {
    where = query.where;
    return [{
      amount: '19.3548387',
      asset: 'USDC',
      fiatAmount: '30000.00',
      fiatCurrency: 'NGN',
    }];
  };

  const allowed = await enforceTransactionPolicy({
    user,
    amount: '12.9032258',
    asset: 'USDC',
    routeType: 'domestic',
    destinationCountry: 'NG',
    now,
    fetchFiatRate: usdcRate,
  });
  assert.equal(where.asset, undefined);
  assert.equal(where.type, 'send');
  assert.equal(allowed.policySnapshot.convertedAmount, '20000.00');

  prismaMock.transaction.findMany = async () => [{
    amount: '19.3548452',
    asset: 'XLM',
    fiatAmount: '30000.01',
    fiatCurrency: 'NGN',
  }];

  await assert.rejects(
    () => enforceTransactionPolicy({
      user,
      amount: '12.9032258',
      asset: 'USDC',
      routeType: 'domestic',
      destinationCountry: 'NG',
      now,
      fetchFiatRate: usdcRate,
    }),
    { message: 'This payment exceeds your tier 1 daily limit.' },
  );
});

test('single-limit boundary uses converted NGN cents', async () => {
  resetPrisma();
  prismaMock.kycProfile.findUnique = async () => approvedProfile();
  prismaMock.kycProfile.update = async ({ where, data }) => ({ id: where.id, ...approvedProfile(), ...data });

  const allowed = await enforceTransactionPolicy({
    user,
    amount: '12.9032258',
    asset: 'USDC',
    routeType: 'domestic',
    destinationCountry: 'NG',
    now,
    fetchFiatRate: usdcRate,
  });
  assert.equal(allowed.policySnapshot.convertedAmount, '20000.00');

  await assert.rejects(
    () => enforceTransactionPolicy({
      user,
      amount: '12.9032323',
      asset: 'USDC',
      routeType: 'domestic',
      destinationCountry: 'NG',
      now,
      fetchFiatRate: usdcRate,
    }),
    { message: 'This payment exceeds your tier 1 single transaction limit.' },
  );
});

test('incomplete daily history fails closed instead of undercounting', async () => {
  resetPrisma();
  prismaMock.kycProfile.findUnique = async () => approvedProfile();
  prismaMock.transaction.findMany = async () => [{
    amount: '10.0000000',
    asset: 'USDC',
    fiatAmount: null,
    fiatCurrency: null,
  }];

  await assert.rejects(
    () => enforceTransactionPolicy({
      user,
      amount: '1.0000000',
      asset: 'USDC',
      routeType: 'domestic',
      destinationCountry: 'NG',
      now,
      fetchFiatRate: usdcRate,
    }),
    (error) => {
      assert.equal(error.code, POLICY_ERROR_CODES.DAILY_TOTAL_INCOMPLETE);
      return true;
    },
  );
});

test('stale and unavailable FX fail closed before a send is approved', async () => {
  resetPrisma();
  prismaMock.kycProfile.findUnique = async () => approvedProfile();

  await assert.rejects(
    () => enforceTransactionPolicy({
      user,
      amount: '1.0000000',
      asset: 'USDC',
      routeType: 'domestic',
      destinationCountry: 'NG',
      now,
      fetchFiatRate: async () => ({ rate: '1550.00', fetchedAt: new Date(now.getTime() - 300001) }),
    }),
    (error) => {
      assert.equal(error.code, POLICY_ERROR_CODES.FX_STALE);
      return true;
    },
  );

  await assert.rejects(
    () => enforceTransactionPolicy({
      user,
      amount: '1.0000000',
      asset: 'USDC',
      routeType: 'domestic',
      destinationCountry: 'NG',
      now,
      fetchFiatRate: async () => null,
    }),
    (error) => {
      assert.equal(error.code, POLICY_ERROR_CODES.FX_UNAVAILABLE);
      return true;
    },
  );
});

test('KYC failover router trips circuit on primary outage, fails over to secondary with vendor attribution, and recovers (#1150)', async () => {
  const { createKycFailoverRouter, CIRCUIT_STATES } = require('../src/compliance/providers/monitoring');
  const { verifyBvnNinWithFailover } = require('../src/compliance/providers/kycProvider');

  let fakeNow = 1_700_000_000_000;
  const router = createKycFailoverRouter({
    minSamples: 2,
    errorRateThreshold: 0.5,
    cooldownMs: 60_000,
    clock: () => fakeNow,
  });

  const recordedAttempts = [];
  let smileIdOnline = false;
  let smileCalls = 0;
  let dojahCalls = 0;

  const baseDeps = {
    failoverRouter: router,
    primaryProvider: 'smileid',
    hashSecret: Buffer.from(['kyc', 'failover', 'test', 'hmac'].join('-')).toString('hex'),
    getOrCreateKycProfile: async () => ({ id: 'prof-1', userId: 'u-1', status: 'pending', tier: 0, metadata: {} }),
    recordAttempt: async (data) => {
      recordedAttempts.push(data);
      return data;
    },
    syncKycAndRiskState: async () => ({}),
    audit: async () => ({}),
    startKycVerification: async ({ idempotencyKey }) => {
      smileCalls += 1;
      if (!smileIdOnline) throw new Error('SmileID 503 service unavailable');
      return { providerReference: `smile-${idempotencyKey}` };
    },
    dojahLookup: async () => {
      dojahCalls += 1;
      return {
        firstName: 'Ada',
        lastName: 'Okafor',
        dob: '1994-05-12',
        reference: `dojah-ref-${dojahCalls}`,
      };
    },
  };

  const payload = {
    user: { id: 'u-1', phoneNumber: '+2348011112222' },
    idType: 'BVN',
    idNumber: '12345678901',
    firstName: 'Ada',
    lastName: 'Okafor',
    dob: '1994-05-12',
  };

  // 1st & 2nd calls: SmileID down -> automatic failover to Dojah; 2nd failure opens SmileID circuit
  const r1 = await verifyBvnNinWithFailover({ ...payload, idempotencyKey: 'idem-kyc-1' }, baseDeps);
  assert.equal(r1.status, 'verified');
  assert.equal(r1.provider, 'dojah');
  assert.equal(r1.usedFallback, true);
  assert.equal(r1.idempotencyKey, 'idem-kyc-1');
  assert.equal(recordedAttempts[0].provider, 'dojah');
  assert.equal(recordedAttempts[0].metadata.idempotencyKey, 'idem-kyc-1');
  assert.equal(recordedAttempts[0].metadata.usedFallback, true);

  const r2 = await verifyBvnNinWithFailover({ ...payload, idempotencyKey: 'idem-kyc-2' }, baseDeps);
  assert.equal(r2.provider, 'dojah');
  assert.equal(router.getHealth('smileid').state, CIRCUIT_STATES.OPEN);
  assert.equal(smileCalls, 2);

  // 3rd call while circuit is OPEN: routes straight to Dojah without calling SmileID
  const r3 = await verifyBvnNinWithFailover({ ...payload, idempotencyKey: 'idem-kyc-3' }, baseDeps);
  assert.equal(r3.provider, 'dojah');
  assert.equal(r3.usedFallback, true);
  assert.equal(smileCalls, 2, 'must bypass open primary circuit');

  // After cooldown, SmileID comes back online -> half-open probe succeeds and closes circuit
  fakeNow += 65_000;
  smileIdOnline = true;
  const r4 = await verifyBvnNinWithFailover({ ...payload, idempotencyKey: 'idem-kyc-4' }, baseDeps);
  assert.equal(r4.provider, 'smileid');
  assert.equal(r4.usedFallback, false);
  assert.equal(r4.status, 'pending');
  assert.equal(router.getHealth('smileid').state, CIRCUIT_STATES.CLOSED);
  assert.equal(recordedAttempts[3].provider, 'smileid');
  assert.equal(recordedAttempts[3].metadata.idempotencyKey, 'idem-kyc-4');
});

test('compliance.controller.verifyBvnNin routes through failover on primary outage, recovers, and preserves daily attempt limit (#1150)', async () => {
  resetPrisma();
  const { defaultKycFailoverRouter, CIRCUIT_STATES } = require('../src/compliance/providers/monitoring');
  const { MAX_ATTEMPTS_PER_DAY } = require('../src/compliance/providers/kycProvider');
  const dojah = require('../src/compliance/providers/dojah');
  const controller = require('../src/compliance/compliance.controller');

  const origClock = defaultKycFailoverRouter.clock;
  const origSubmit = smileIdMock.submitVerification;
  const origLookup = dojah.lookupIdentity;
  const origCompliance = { ...envMock.compliance };

  let fakeNow = 1_700_100_000_000;
  let smileIdOnline = false;
  let smileCalls = 0;
  let dojahCalls = 0;
  let attemptCount = 0;
  const recordedVerifications = [];
  const profilesByUser = new Map();

  const invokeController = async ({ userId, bvn, idempotencyKey }) => {
    const req = {
      restUser: { id: userId, phoneNumber: '+2348011112222', kycTier: 0 },
      headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
      body: {
        idType: 'BVN',
        idNumber: bvn,
        firstName: 'Ada',
        lastName: 'Okafor',
        dob: '1994-05-12',
      },
    };
    let statusCode = 200;
    let payload = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(body) { payload = body; return this; },
    };
    await controller.verifyBvnNin(req, res, (err) => { throw err; });
    return { statusCode, payload };
  };

  try {
    defaultKycFailoverRouter.reset();
    defaultKycFailoverRouter.clock = () => fakeNow;

    envMock.compliance.provider = 'smileid';
    envMock.compliance.kycIdHashSecret = Buffer.from(['controller', 'failover', 'hmac'].join('-')).toString('hex');
    envMock.compliance.dojah = {
      appId: 'dojah-app',
      secretKey: ['dojah', 'unit', 'token'].join('-'),
      baseUrl: 'https://sandbox.dojah.io',
      timeoutMs: 10000,
    };
    envMock.compliance.smileId = {
      partnerId: 'smile-partner',
      apiKey: ['smile', 'unit', 'token'].join('-'),
      callbackUrl: 'https://example.com/kyc/callback',
      baseUrl: 'https://testapi.smileidentity.com/v2/verify_async',
      timeoutMs: 10000,
    };

    prismaMock.kycProfile.findUnique = async ({ where }) => {
      if (where.userId) return profilesByUser.get(where.userId) || null;
      if (where.id) return [...profilesByUser.values()].find((p) => p.id === where.id) || null;
      return null;
    };
    prismaMock.kycProfile.create = async ({ data }) => {
      const created = { id: `prof-${data.userId}`, metadata: {}, riskScore: 0, ...data };
      profilesByUser.set(data.userId, created);
      return created;
    };
    prismaMock.kycProfile.update = async ({ where, data }) => {
      const existing = where.userId
        ? profilesByUser.get(where.userId)
        : [...profilesByUser.values()].find((p) => p.id === where.id);
      const updated = { ...(existing || { id: where.id || `prof-${where.userId}`, userId: where.userId }), ...data };
      if (updated.userId) profilesByUser.set(updated.userId, updated);
      return updated;
    };
    prismaMock.kycVerification.count = async () => attemptCount;
    prismaMock.kycVerification.findFirst = async () => null;
    prismaMock.kycVerification.create = async ({ data }) => {
      recordedVerifications.push(data);
      return { id: `kv-${recordedVerifications.length}`, ...data };
    };

    smileIdMock.submitVerification = async () => {
      smileCalls += 1;
      if (!smileIdOnline) {
        const err = new Error('SmileID upstream 503');
        err.statusCode = 503;
        throw err;
      }
      return { accepted: true };
    };

    dojah.lookupIdentity = async () => {
      dojahCalls += 1;
      return {
        firstName: 'Ada',
        lastName: 'Okafor',
        dob: '1994-05-12',
        reference: `dojah-ctrl-${dojahCalls}`,
      };
    };

    // 1..3: Primary (SmileID) outage -> transparent failover to Dojah; 3rd failure opens circuit
    for (let i = 1; i <= 3; i += 1) {
      const resp = await invokeController({
        userId: `ctrl-user-${i}`,
        bvn: `2221234567${i}`,
        idempotencyKey: `ctrl-idem-${i}`,
      });
      assert.equal(resp.statusCode, 200);
      assert.equal(resp.payload.success, true);
      assert.deepEqual(resp.payload.data, { status: 'verified', tier: 1 });
      const rec = recordedVerifications[i - 1];
      assert.equal(rec.provider, 'dojah');
      assert.equal(rec.metadata.usedFallback, true);
      assert.equal(rec.metadata.idempotencyKey, `ctrl-idem-${i}`);
    }
    assert.equal(smileCalls, 3);
    assert.equal(defaultKycFailoverRouter.getHealth('smileid').state, CIRCUIT_STATES.OPEN);

    // 4: While primary circuit is OPEN, controller routes straight to secondary without calling SmileID
    const openResp = await invokeController({
      userId: 'ctrl-user-4',
      bvn: '22212345674',
      idempotencyKey: 'ctrl-idem-4',
    });
    assert.equal(openResp.statusCode, 200);
    assert.deepEqual(openResp.payload.data, { status: 'verified', tier: 1 });
    assert.equal(smileCalls, 3, 'open circuit must bypass primary provider');
    assert.equal(dojahCalls, 4);
    assert.equal(recordedVerifications[3].provider, 'dojah');
    assert.equal(recordedVerifications[3].metadata.usedFallback, true);
    assert.equal(recordedVerifications[3].metadata.idempotencyKey, 'ctrl-idem-4');

    // 5: After cooldown, SmileID recovers -> half-open probe succeeds and closes circuit
    fakeNow += 65_000;
    smileIdOnline = true;
    const recoveredResp = await invokeController({
      userId: 'ctrl-user-5',
      bvn: '22212345675',
      idempotencyKey: 'ctrl-idem-5',
    });
    assert.equal(recoveredResp.statusCode, 202);
    assert.deepEqual(recoveredResp.payload.data, { status: 'pending', tier: 0 });
    assert.equal(smileCalls, 4);
    assert.equal(defaultKycFailoverRouter.getHealth('smileid').state, CIRCUIT_STATES.CLOSED);
    assert.equal(recordedVerifications[4].provider, 'smileid');
    assert.equal(recordedVerifications[4].metadata.idempotencyKey, 'ctrl-idem-5');
    assert.equal(recordedVerifications[4].metadata.usedFallback, undefined);

    // 6: Existing daily attempt limit guard is preserved through the controller entry point
    attemptCount = MAX_ATTEMPTS_PER_DAY;
    const rateLimitedResp = await invokeController({
      userId: 'ctrl-user-6',
      bvn: '22212345676',
      idempotencyKey: 'ctrl-idem-6',
    });
    assert.equal(rateLimitedResp.statusCode, 429);
    assert.equal(rateLimitedResp.payload.success, false);
    assert.equal(smileCalls, 4, 'rate-limited request must not invoke primary provider');
    assert.equal(dojahCalls, 4, 'rate-limited request must not invoke fallback provider');
  } finally {
    defaultKycFailoverRouter.clock = origClock;
    defaultKycFailoverRouter.reset();
    smileIdMock.submitVerification = origSubmit;
    dojah.lookupIdentity = origLookup;
    Object.keys(envMock.compliance).forEach((k) => { delete envMock.compliance[k]; });
    Object.assign(envMock.compliance, origCompliance);
    resetPrisma();
  }
});
