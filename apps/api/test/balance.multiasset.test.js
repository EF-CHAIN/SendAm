// Tests for issue #26: multi-asset balance reply.
//
// Covers:
//   1. walletService.balancesForUser — per-asset rows via mocked adapter
//   2. replies.balances             — multi-asset reply rendering
//
// Uses Node's built-in test runner (node:test).
// Prisma and the Stellar adapter are injected via require.cache so no live
// DB connection or Horizon calls are made.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// Prevent validateEnv startup errors.
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test-admin-password';

// ─── require.cache injection helpers ────────────────────────────────────────

const srcRoot = path.resolve(__dirname, '../src');

// Inject a synthetic module into require.cache so the SUT loads the fake
// instead of the real implementation. Must be called BEFORE the SUT is loaded.
const injectMock = (relFromSrc, factory) => {
  const abs = path.resolve(srcRoot, `${relFromSrc}.js`);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports: factory() };
};

// ─── set up mocks before loading the SUT ───────────────────────────────────

// Stub out crypto.service so wallet.service can load without a real key store.
injectMock('services/crypto.service', () => ({
  encrypt: (s) => `enc(${s})`,
  decrypt: (s) => s.replace(/^enc\(|\)$/g, ''),
}));

// Stub out audit.service.
injectMock('common/audit.service', () => ({ writeAuditLog: async () => {} }));

// Stub out logger.
injectMock('utils/logger', () => ({
  info: () => {},
  warn: () => {},
  error: () => {},
}));

// Stub out stellar.adapter — we'll replace getBalances per test.
const fakeAdapter = {
  getBalance: async () => '0',
  getBalances: async () => [{ asset: 'XLM', value: '0' }],
  createWallet: () => ({ publicKey: 'GFAKE', secretKey: 'SFAKE' }),
  validateAddress: () => true,
  fundTestnetAccount: async () => ({ funded: true }),
};
injectMock('wallet/stellar.adapter', () => fakeAdapter);

// Stub out prisma — we'll replace wallet.findMany per test.
const fakePrisma = {
  wallet: { findMany: async () => [], findUnique: async () => null, create: async (a) => a.data, update: async (a) => a.data },
  user:   { findUnique: async () => null, create: async (a) => ({ id: 1, ...a.data }) },
};
injectMock('common/prisma', () => fakePrisma);

// Also stub common/records which wallet.service imports.
injectMock('common/records', () => ({
  withIdAlias:   (x) => x,
  withIdAliases: (xs) => xs,
}));

// Now load the SUT.
const walletService = require('../src/wallet/wallet.service');

// ─── helpers ────────────────────────────────────────────────────────────────

const makeWallet = (overrides = {}) => ({
  id: 1,
  userId: 10,
  chain: 'stellar',
  phoneNumber: '+1234567890',
  publicKey: 'GABCDEFG',
  encryptedSecretKey: 'enc(secret)',
  funded: true,
  ...overrides,
});

// ─── 1. walletService.balancesForUser ───────────────────────────────────────

describe('walletService.balancesForUser', () => {
  test('returns per-asset rows for XLM + USDC when both trustlines exist', async () => {
    fakePrisma.wallet.findMany = async () => [makeWallet()];
    fakeAdapter.getBalances = async () => [
      { asset: 'XLM', value: '340.0000000' },
      { asset: 'USDC', value: '20.0000000' },
    ];

    const result = await walletService.balancesForUser({ userId: 10 });

    assert.equal(result.length, 1);
    assert.deepEqual(result[0].assets, [
      { asset: 'XLM', value: '340.0000000' },
      { asset: 'USDC', value: '20.0000000' },
    ]);
    assert.equal(result[0].error, undefined);
  });

  test('returns only XLM row when account has no USDC trustline', async () => {
    fakePrisma.wallet.findMany = async () => [makeWallet()];
    fakeAdapter.getBalances = async () => [{ asset: 'XLM', value: '5.0000000' }];

    const result = await walletService.balancesForUser({ userId: 10 });

    assert.equal(result.length, 1);
    assert.deepEqual(result[0].assets, [{ asset: 'XLM', value: '5.0000000' }]);
    assert.equal(result[0].error, undefined);
  });

  test('isolates a Horizon failure — errored wallet has empty assets + error, healthy wallet renders normally', async () => {
    fakePrisma.wallet.findMany = async () => [
      makeWallet({ id: 1, publicKey: 'GAAA' }),
      makeWallet({ id: 2, publicKey: 'GBBB' }),
    ];

    let call = 0;
    fakeAdapter.getBalances = async () => {
      call += 1;
      if (call === 1) throw new Error('Horizon timeout');
      return [{ asset: 'XLM', value: '99.0000000' }];
    };

    const result = await walletService.balancesForUser({ userId: 10 });
    call = 0; // reset for next test

    assert.equal(result.length, 2);

    // First wallet: Horizon failed.
    assert.deepEqual(result[0].assets, []);
    assert.equal(typeof result[0].error, 'string');
    assert.match(result[0].error, /Horizon timeout/);

    // Second wallet: ok.
    assert.deepEqual(result[1].assets, [{ asset: 'XLM', value: '99.0000000' }]);
    assert.equal(result[1].error, undefined);
  });

  test('looks up wallets by phoneNumber when userId is not provided', async () => {
    const calls = [];
    fakePrisma.wallet.findMany = async (args) => {
      calls.push(args);
      return [makeWallet()];
    };
    fakeAdapter.getBalances = async () => [{ asset: 'XLM', value: '1.0000000' }];

    await walletService.balancesForUser({ phoneNumber: '+2348000000000' });

    assert.equal(calls.length, 1);
    // Scoped to the active network (#283): a balance lookup must never return
    // wallets belonging to a different network.
    assert.deepEqual(calls[0].where, {
      phoneNumber: '+2348000000000',
      chain: 'stellar',
      network: 'testnet',
    });
  });
});

// ─── 2. replies.balances ────────────────────────────────────────────────────

describe('replies.balances', () => {
  const { replies } = require('../src/services/agent/replies');

  test('renders XLM and USDC on separate lines', () => {
    const wallets = [
      {
        chain: 'stellar',
        address: 'GABCD',
        assets: [
          { asset: 'XLM', value: '340.0000000' },
          { asset: 'USDC', value: '20.0000000' },
        ],
      },
    ];

    const reply = replies.balances(wallets);
    assert.match(reply, /XLM: 340\.0000000/);
    assert.match(reply, /USDC: 20\.0000000/);

    // Each asset must appear on its own line.
    const lines = reply.split('\n').filter((l) => l.trim());
    const xlmLine = lines.find((l) => l.startsWith('XLM:'));
    const usdcLine = lines.find((l) => l.startsWith('USDC:'));
    assert.ok(xlmLine, 'XLM line missing');
    assert.ok(usdcLine, 'USDC line missing');
    assert.notEqual(xlmLine, usdcLine);
  });

  test('renders only XLM for an account with no USDC trustline — no fake zero row', () => {
    const wallets = [
      {
        chain: 'stellar',
        address: 'GABCD',
        assets: [{ asset: 'XLM', value: '5.0000000' }],
      },
    ];

    const reply = replies.balances(wallets);
    assert.match(reply, /XLM: 5\.0000000/);
    assert.doesNotMatch(reply, /USDC/);
  });

  test('shows error line for a failed wallet and still renders the healthy one', () => {
    const wallets = [
      { chain: 'stellar', address: 'GAAA', assets: [], error: 'Horizon timeout' },
      { chain: 'stellar', address: 'GBBB', assets: [{ asset: 'XLM', value: '99.0000000' }] },
    ];

    const reply = replies.balances(wallets);
    assert.match(reply, /unavailable.*Horizon timeout/i);
    assert.match(reply, /XLM: 99\.0000000/);
  });

  test('handles multiple wallets each with their own asset rows', () => {
    const wallets = [
      {
        chain: 'stellar',
        address: 'GAAA',
        assets: [
          { asset: 'XLM', value: '10.0000000' },
          { asset: 'USDC', value: '50.0000000' },
        ],
      },
      {
        chain: 'stellar',
        address: 'GBBB',
        assets: [{ asset: 'XLM', value: '200.0000000' }],
      },
    ];

    const reply = replies.balances(wallets);
    const assetLines = reply.split('\n').filter((l) => /^[A-Z]+:/.test(l));
    // 2 from first wallet + 1 from second = 3 total asset lines
    assert.equal(assetLines.length, 3, `Expected 3 asset lines, got: ${assetLines.join(' | ')}`);
  });
});

// ─── balanceCalculator.nativeBalance: reserve and subentry math (#1100) ───────
//
// How much XLM an account can actually send is not its balance. The network
// holds back a minimum balance:
//
//     (2 + subentry_count + num_sponsoring - num_sponsored) x base reserve
//       + selling liabilities
//
// and a payment that dips into it fails with op_underfunded. These tests pin
// that arithmetic at its edges. Base reserve is 0.5 XLM and the fee 100
// stroops throughout, as on the live network.

const { nativeBalance, PRECISION: XLM_PRECISION } = require('../src/wallet/balanceCalculator');

const BASE_RESERVE_STROOPS = 5_000_000n;
const FEE_STROOPS = 100;
const stroops = (xlm) => BigInt(Math.round(xlm * 1e7));

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const EURC_ISSUER = 'GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO';
const NGN_ISSUER = 'GAWODAROMJ33V5YDFY3NPYTHVYQG7MJXVJ2ND3AOGIHYRWINES6ACCPD';

const trustline = (code, issuer, { balance = '0.0000000', buying = '0.0000000', selling = '0.0000000' } = {}) => ({
  asset_type: code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12',
  asset_code: code,
  asset_issuer: issuer,
  balance,
  limit: '922337203685.4775807',
  buying_liabilities: buying,
  selling_liabilities: selling,
});

/** A Horizon account record with the fields the calculator reads. */
const horizonAccount = ({
  xlm = '10.0000000', xlmSelling = '0.0000000', xlmBuying = '0.0000000',
  subentries = 0, sponsoring = 0, sponsored = 0, trustlines = [],
} = {}) => ({
  subentry_count: subentries,
  num_sponsoring: sponsoring,
  num_sponsored: sponsored,
  balances: [
    ...trustlines,
    { asset_type: 'native', balance: xlm, buying_liabilities: xlmBuying, selling_liabilities: xlmSelling },
  ],
});

const calc = (account, options = {}) => nativeBalance(account, {
  feeStroops: FEE_STROOPS,
  baseReserveStroops: BASE_RESERVE_STROOPS,
  ...options,
});

describe('balanceCalculator.nativeBalance reserve and subentry math (#1100)', () => {
  test('a bare account keeps two base reserves and the fee', () => {
    const result = calc(horizonAccount({ xlm: '10.0000000' }));
    assert.equal(result.total, stroops(10));
    assert.equal(result.required, 10_000_000n + 100n);
    assert.equal(result.available, 89_999_900n);
    assert.equal(result.spendable, '8.9999900');
    assert.equal(XLM_PRECISION, 7);
  });

  test('subentry_count: each subentry holds back one more base reserve', () => {
    for (const [subentries, spendable] of [[0, '8.9999900'], [1, '8.4999900'], [3, '7.4999900'], [10, '3.9999900']]) {
      assert.equal(calc(horizonAccount({ subentries })).spendable, spendable, `${subentries} subentries`);
    }
  });

  test('num_sponsoring: reserves paid for other accounts are held back too', () => {
    // Sponsoring two entries for someone else: 2 + 0 + 2 = 4 reserves.
    const result = calc(horizonAccount({ sponsoring: 2 }));
    assert.equal(result.required, 20_000_000n + 100n);
    assert.equal(result.spendable, '7.9999900');
    // Sponsoring adds to the account's own subentries, it does not replace them.
    assert.equal(calc(horizonAccount({ subentries: 3, sponsoring: 2 })).spendable, '6.4999900');
  });

  test('num_sponsored: reserves someone else pays are not held back', () => {
    // Three trustlines, all sponsored: only the two base reserves remain.
    assert.equal(calc(horizonAccount({ subentries: 3, sponsored: 3 })).spendable, '8.9999900');
    // One of three sponsored.
    assert.equal(calc(horizonAccount({ subentries: 3, sponsored: 1 })).spendable, '7.9999900');
  });

  test('a fully sponsored account keeps back only the fee', () => {
    // The account itself (2) and its one trustline were all sponsored.
    const result = calc(horizonAccount({ xlm: '1.0000000', subentries: 1, sponsored: 3 }));
    assert.equal(result.required, 100n);
    assert.equal(result.spendable, '0.9999900');
  });

  test('sponsoring and being sponsored at once net out', () => {
    // 2 + 4 subentries + 3 sponsoring - 2 sponsored = 7 reserves = 3.5 XLM.
    const result = calc(horizonAccount({ xlm: '20.0000000', subentries: 4, sponsoring: 3, sponsored: 2 }));
    assert.equal(result.required, 35_000_000n + 100n);
    assert.equal(result.spendable, '16.4999900');
  });

  test('selling liabilities on XLM are held back; buying liabilities are not', () => {
    // An open offer selling 2.5 XLM.
    const selling = calc(horizonAccount({ xlmSelling: '2.5000000', subentries: 1 }));
    assert.equal(selling.required, 15_000_000n + 100n + 25_000_000n);
    assert.equal(selling.spendable, '5.9999900');
    // An open offer buying XLM reserves nothing of the XLM already held.
    const buying = calc(horizonAccount({ xlmBuying: '500.0000000', subentries: 1 }));
    assert.equal(buying.spendable, '8.4999900');
  });

  test('multi-asset: USDC, EURC and NGN trustlines cost a reserve each, and their balances and liabilities cost nothing', () => {
    const trustlines = [
      trustline('USDC', USDC_ISSUER, { balance: '1500.0000000', selling: '250.0000000', buying: '10.0000000' }),
      trustline('EURC', EURC_ISSUER, { balance: '80.0000000', buying: '999.0000000' }),
      trustline('NGN', NGN_ISSUER, { balance: '1250000.0000000', selling: '1250000.0000000' }),
    ];
    const withAssets = calc(horizonAccount({ xlm: '10.0000000', subentries: 3, trustlines }));
    // 2 + 3 = 5 reserves. Nothing else: liabilities in other assets are in those assets.
    assert.equal(withAssets.required, 25_000_000n + 100n);
    assert.equal(withAssets.spendable, '7.4999900');

    // The same account with every other-asset number zeroed spends the same XLM.
    const zeroed = [trustline('USDC', USDC_ISSUER), trustline('EURC', EURC_ISSUER), trustline('NGN', NGN_ISSUER)];
    assert.equal(calc(horizonAccount({ subentries: 3, trustlines: zeroed })).spendable, withAssets.spendable);
  });

  test('multi-asset: XLM selling liabilities combine with three trustlines and an open offer', () => {
    // Three trustlines and one offer selling 1.2 XLM for USDC: 4 subentries.
    const trustlines = [
      trustline('USDC', USDC_ISSUER, { buying: '0.3000000' }),
      trustline('EURC', EURC_ISSUER),
      trustline('NGN', NGN_ISSUER, { selling: '5000.0000000' }),
    ];
    const result = calc(horizonAccount({ xlm: '5.0000000', xlmSelling: '1.2000000', subentries: 4, trustlines }));
    // 6 reserves (3 XLM) + 1.2 XLM on offer + fee.
    assert.equal(result.required, 30_000_000n + 12_000_000n + 100n);
    assert.equal(result.spendable, '0.7999900');
  });

  test('the native line is found wherever it sits among the balances', () => {
    const lines = [trustline('USDC', USDC_ISSUER, { balance: '99.0000000', selling: '99.0000000' })];
    const nativeLast = horizonAccount({ subentries: 1, trustlines: lines });
    const nativeFirst = { ...nativeLast, balances: [...nativeLast.balances].reverse() };
    assert.equal(calc(nativeLast).spendable, '8.4999900');
    assert.equal(calc(nativeFirst).spendable, '8.4999900');
  });

  test('spendable is never negative: an account below its reserve reports zero', () => {
    // 1.2 XLM against a 2.5 XLM reserve.
    const result = calc(horizonAccount({ xlm: '1.2000000', subentries: 3 }));
    assert.equal(result.spendable, '0.0000000');
    // The shortfall stays visible to callers that need it (assertNativeReserve reads it).
    assert.equal(result.available, 12_000_000n - 25_000_100n);
    assert.ok(result.available < 0n);
  });

  test('spendable is never negative: liabilities larger than the free balance report zero', () => {
    const result = calc(horizonAccount({ xlm: '3.0000000', xlmSelling: '2.9000000' }));
    assert.equal(result.spendable, '0.0000000');
    assert.ok(result.available < 0n);
  });

  test('spendable is never negative: an empty or missing native line reports zero', () => {
    assert.equal(calc(horizonAccount({ xlm: '0.0000000' })).spendable, '0.0000000');
    assert.equal(calc({ subentry_count: 0, balances: [] }).spendable, '0.0000000');
    assert.equal(calc({ balances: [trustline('USDC', USDC_ISSUER, { balance: '5.0000000' })] }).spendable, '0.0000000');
  });

  test('the boundary is exact to one stroop', () => {
    // Required: 1 XLM + 100 stroops = 10000100 stroops.
    assert.equal(calc(horizonAccount({ xlm: '1.0000099' })).spendable, '0.0000000');
    assert.equal(calc(horizonAccount({ xlm: '1.0000099' })).available, -1n);
    assert.equal(calc(horizonAccount({ xlm: '1.0000100' })).spendable, '0.0000000');
    assert.equal(calc(horizonAccount({ xlm: '1.0000100' })).available, 0n);
    assert.equal(calc(horizonAccount({ xlm: '1.0000101' })).spendable, '0.0000001');
  });

  test('never negative and never more than the balance, across a grid of accounts', () => {
    let checked = 0;
    for (const xlm of ['0.0000000', '0.0000001', '0.9999999', '1.0000100', '2.5000000', '10.0000000', '1000000.0000000']) {
      for (const subentries of [0, 1, 3, 50, 1000]) {
        for (const sponsoring of [0, 2, 40]) {
          for (const sponsored of [0, 1, 3, 60]) {
            for (const xlmSelling of ['0.0000000', '0.5000000', '999.0000000']) {
              for (const additionalSubentries of [0, 1]) {
                const result = calc(horizonAccount({ xlm, subentries, sponsoring, sponsored, xlmSelling }), { additionalSubentries });
                const spendable = BigInt(result.spendable.replace('.', ''));
                const label = JSON.stringify({ xlm, subentries, sponsoring, sponsored, xlmSelling, additionalSubentries });
                assert.match(result.spendable, /^\d+\.\d{7}$/, label);
                assert.ok(spendable >= 0n, `negative for ${label}`);
                assert.ok(spendable <= result.total, `more than the balance for ${label}`);
                assert.ok(result.required >= 0n, `negative requirement for ${label}`);
                checked += 1;
              }
            }
          }
        }
      }
    }
    assert.equal(checked, 7 * 5 * 3 * 4 * 3 * 2);
  });

  test('more sponsored entries than the account has does not report more XLM than it holds', () => {
    // Not a state the ledger produces, but a response that says so must not
    // become a negative reserve. Before the guard this reported 13.4999900.
    const result = calc(horizonAccount({ xlm: '10.0000000', subentries: 1, sponsored: 10 }));
    assert.equal(result.required, 100n);
    assert.equal(result.spendable, '9.9999900');
  });

  test('additionalSubentries and the buffer: what adding a trustline will cost', () => {
    // About to add one trustline, with the 0.1 XLM buffer the adapter passes.
    const before = calc(horizonAccount({ xlm: '2.0000000', subentries: 1 }));
    const adding = calc(horizonAccount({ xlm: '2.0000000', subentries: 1 }), { additionalSubentries: 1, buffer: '0.1' });
    assert.equal(before.spendable, '0.4999900');
    // One more reserve (0.5) and the buffer (0.1) take it below zero.
    assert.equal(adding.required, 20_000_000n + 100n + 1_000_000n);
    assert.equal(adding.spendable, '0.0000000');
    assert.ok(adding.available < 0n);
  });

  test('the fee is part of the requirement, whatever it is', () => {
    assert.equal(calc(horizonAccount(), { feeStroops: 0 }).spendable, '9.0000000');
    assert.equal(calc(horizonAccount(), { feeStroops: '100' }).spendable, '8.9999900');
    // A surge-priced fee of 0.01 XLM.
    assert.equal(calc(horizonAccount(), { feeStroops: 100_000 }).spendable, '8.9900000');
  });

  test('a different base reserve is honoured', () => {
    // The reserve is a network setting; at 1 XLM, a three-trustline account keeps 5 XLM.
    const result = calc(horizonAccount({ subentries: 3 }), { baseReserveStroops: 10_000_000n });
    assert.equal(result.spendable, '4.9999900');
  });

  test('missing counters are read as zero', () => {
    const result = calc({ balances: [{ asset_type: 'native', balance: '10.0000000' }] });
    assert.equal(result.spendable, '8.9999900');
  });

  test('balances beyond what a JS number can hold stay exact', () => {
    // 90 billion XLM and 3 stroops: Number() would lose the stroops.
    const result = calc(horizonAccount({ xlm: '90000000000.0000003', xlmSelling: '0.0000001', subentries: 2 }));
    assert.equal(result.total, 900_000_000_000_000_003n);
    assert.equal(result.spendable, '89999999997.9999902');
  });
});
