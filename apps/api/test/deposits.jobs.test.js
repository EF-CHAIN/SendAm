// Deposit poller unit tests — #31
//
// All four hard rules from the spec, plus cursor-before-notify ordering.
//
// Nothing touches the network or the database: Horizon and Prisma are both
// replaced with in-memory fakes before any SUT module is loaded.

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// ---------------------------------------------------------------------------
// Module isolation — inject stubs into require.cache before loading the SUT.
// Same pattern as payment.orchestrator.test.js.
// ---------------------------------------------------------------------------

const injectMock = (relFromSrc, factory) => {
  const abs = path.resolve(__dirname, '../src', `${relFromSrc}.js`);
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports: factory() };
};

// Stub out every module the SUT transitively requires that touches native
// packages or Postgres.  The horizon server and prisma client are injected
// as deps at call-time, so these stubs just need to satisfy require() without
// crashing.
injectMock('config/stellar', () => ({
  server: {},   // real server passed via deps, not the module default
  StellarSdk: {},
}));
injectMock('common/prisma', () => ({}));
injectMock('services/whatsapp.service', () => ({
  sendTextMessage: async () => null,
}));
injectMock('pricing/pricing.service', () => ({
  getExchangeRate: async () => null,
}));
// config/env is pulled in by config/stellar transitively; stub minimally.
injectMock('config/env', () => ({
  env: 'test',
  isProduction: false,
  stellar: { network: 'testnet', horizonUrl: '', usdcIssuer: '' },
  messageTransport: 'sim',
}));

// Load the SUT once — all stubs are already in cache.
const {
  formatDepositMessage,
  pollWallet,
  runDepositSweep,
} = require('../src/jobs/deposits.jobs');

// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------

const WALLET_PUBLIC_KEY = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZNN4F4RJ9A5GD4G7GGY3';
const PHONE = '+2349000000001';
// The configured testnet USDC issuer (issue #285). A deposit from any other
// issuer is deliberately not trusted or valued, even if the code is "USDC".
const TESTNET_USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

// Build a minimal Prisma mock. `updateLog` records every update in order.
const makePrisma = (wallets, updateLog = []) => ({
  wallet: {
    findMany: async () => wallets,
    findUnique: async ({ where }) => wallets.find((w) => w.id === where.id) || null,
    update: async ({ where, data }) => {
      updateLog.push({ id: where.id, data: { ...data } });
      const w = wallets.find((w) => w.id === where.id);
      if (w) Object.assign(w, data);
      return w;
    },
  },
});

// Build a Horizon fake whose payments() chain returns pages from a list of
// record arrays (one array per call() invocation).
const makeHorizon = (pages) => {
  let callIndex = 0;
  const nextPage = () => {
    const records = pages[callIndex] || [];
    callIndex += 1;
    return { records };
  };
  return {
    payments: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            // cursor() may or may not be called depending on whether cursor is null.
            cursor: () => ({ call: async () => nextPage() }),
            call: async () => nextPage(),
          }),
        }),
      }),
    }),
  };
};

// Build a payment record the way Horizon returns it.
const makePayment = ({ to, from, amount, asset_type = 'credit_alphanum4', asset_code = 'USDC', asset_issuer, paging_token }) => ({
  type: 'payment',
  to,
  from,
  amount,
  asset_type,
  asset_code,
  ...(asset_issuer ? { asset_issuer } : {}),
  paging_token,
});

// ---------------------------------------------------------------------------
// 1. New inbound payment → exactly one notification, cursor advanced
// ---------------------------------------------------------------------------
describe('Rule 1 — new inbound payment: one notification, cursor advanced', () => {
  test('single inbound payment notifies and advances the cursor', async () => {
    const updateLog = [];
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_0' };
    const prismaClient = makePrisma([wallet], updateLog);
    const notified = [];
    const notify = async (phone, text) => notified.push({ phone, text });

    const inboundRecord = makePayment({
      to: WALLET_PUBLIC_KEY,
      from: 'GOTHER',
      amount: '20.0000000',
      asset_code: 'USDC',
      paging_token: 'cursor_1',
    });
    const horizon = makeHorizon([[inboundRecord]]);

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => 1550 });

    // Exactly one notification
    assert.equal(notified.length, 1, 'expected exactly one notification');
    assert.equal(notified[0].phone, PHONE);
    assert.match(notified[0].text, /You received 20 USDC/);

    // Cursor advanced to the payment's paging_token
    assert.ok(
      updateLog.some((u) => u.data.paymentCursor === 'cursor_1'),
      'cursor should have been advanced to cursor_1',
    );
  });

  test('notification text includes fiat hint when rate is available', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_0' };
    const prismaClient = makePrisma([wallet]);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    const inboundRecord = makePayment({
      to: WALLET_PUBLIC_KEY, from: 'G_OTHER', amount: '20', asset_issuer: TESTNET_USDC_ISSUER, paging_token: 'c1',
    });
    const horizon = makeHorizon([[inboundRecord]]);

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => 1550 });

    assert.match(notified[0], /~₦/, 'fiat hint should appear when rate is available');
  });

  test('spoofed USDC from an unrecognized issuer is flagged and never valued', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_0' };
    const prismaClient = makePrisma([wallet]);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    const inboundRecord = makePayment({
      to: WALLET_PUBLIC_KEY,
      from: 'G_OTHER',
      amount: '20',
      asset_code: 'USDC',
      asset_issuer: 'GAQAA5L65LSYH7CQ3VTJ7F3HHNTNCQIKEO7YPC2FUYAKQNRFAWSFTNZK',
      paging_token: 'c2',
    });
    const horizon = makeHorizon([[inboundRecord]]);

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => 1550 });

    // Must be worded as unverified, not as trusted USDC, and must carry no
    // fiat value even though a rate is available (#285).
    assert.match(notified[0], /unrecognized issuer/);
    assert.match(notified[0], /not verified USDC/);
    assert.doesNotMatch(notified[0], /~₦/, 'spoofed asset must not carry a fiat value');
  });

  test('notification text omits fiat hint when rate fetch fails', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_0' };
    const prismaClient = makePrisma([wallet]);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    const inboundRecord = makePayment({
      to: WALLET_PUBLIC_KEY, from: 'G_OTHER', amount: '20', paging_token: 'c1',
    });
    const horizon = makeHorizon([[inboundRecord]]);

    await pollWallet(wallet, {
      horizon, prismaClient, notify,
      fetchRate: async () => { throw new Error('rate unavailable'); },
    });

    assert.doesNotMatch(notified[0], /~₦/, 'fiat hint should be absent when rate fetch fails');
  });
});

// ---------------------------------------------------------------------------
// 2. Re-running with the same cursor → zero notifications
// ---------------------------------------------------------------------------
describe('Rule 2 — same cursor: no notifications', () => {
  test('empty page produces no notifications', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_5' };
    const prismaClient = makePrisma([wallet]);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    const horizon = makeHorizon([[]]); // empty page
    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => null });

    assert.equal(notified.length, 0, 'no notifications expected on empty page');
  });
});

// ---------------------------------------------------------------------------
// 3. Outbound payments and old history never notify
// ---------------------------------------------------------------------------
describe('Rule 3 — outbound payments are ignored', () => {
  test('a payment where `to` is not this wallet does not notify', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_0' };
    const prismaClient = makePrisma([wallet]);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    // Outbound: `from` is this wallet, `to` is someone else
    const outboundRecord = makePayment({
      to: 'GOTHER_ACCOUNT',
      from: WALLET_PUBLIC_KEY,
      amount: '50',
      paging_token: 'cursor_2',
    });
    const horizon = makeHorizon([[outboundRecord]]);

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => null });

    assert.equal(notified.length, 0, 'outbound payment must not produce a notification');
  });

  test('non-payment record types (create_account) are ignored', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_0' };
    const prismaClient = makePrisma([wallet]);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    const createAccount = {
      type: 'create_account',
      account: WALLET_PUBLIC_KEY,
      funder: 'G_FUNDER',
      starting_balance: '10000',
      paging_token: 'cursor_3',
    };
    const horizon = makeHorizon([[createAccount]]);

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => null });

    assert.equal(notified.length, 0, 'create_account record must not produce a notification');
  });
});

// ---------------------------------------------------------------------------
// 4. One failing wallet doesn't stop the others
// ---------------------------------------------------------------------------
describe('Rule 4 — one failing wallet does not stall the loop', () => {
  test('Horizon error on wallet A is logged; wallet B still gets notified', async () => {
    const BAD_KEY = 'GBAD_KEY000000000000000000000000000000000000000000000000000';
    const walletA = { id: 'wA', publicKey: BAD_KEY, phoneNumber: '+2340000000001', paymentCursor: 'cA' };
    const walletB = { id: 'wB', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cB' };

    const prismaClient = makePrisma([walletA, walletB]);
    const notified = [];
    const notify = async (phone, text) => notified.push({ phone, text });

    // Horizon: wallet A always throws; wallet B returns one inbound payment.
    const horizon = {
      payments: () => ({
        forAccount: (pk) => ({
          order: () => ({
            limit: () => ({
              cursor: () => ({
                call: async () => {
                  if (pk === BAD_KEY) throw new Error('Horizon 404: account not found');
                  return {
                    records: [
                      makePayment({ to: WALLET_PUBLIC_KEY, from: 'G_SENDER', amount: '15', paging_token: 'cB1' }),
                    ],
                  };
                },
              }),
            }),
          }),
        }),
      }),
    };

    await runDepositSweep({ horizon, prismaClient, notify, fetchRate: async () => null });

    // Wallet B was still notified despite wallet A erroring
    assert.equal(notified.length, 1, 'wallet B should have been notified even though wallet A failed');
    assert.equal(notified[0].phone, PHONE);
  });
});

// ---------------------------------------------------------------------------
// 5. Cursor written BEFORE notification (cursor-before-notify ordering)
// ---------------------------------------------------------------------------
describe('Rule 5 — cursor written before notification', () => {
  test('DB update precedes the notify call in the event log', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'cursor_0' };
    const events = []; // shared ordered event log

    const prismaClient = {
      wallet: {
        findMany: async () => [wallet],
        findUnique: async () => wallet,
        update: async ({ data }) => {
          events.push({ type: 'db_update', cursor: data.paymentCursor });
          Object.assign(wallet, data);
          return wallet;
        },
      },
    };
    const notify = async (_phone, text) => {
      events.push({ type: 'notify', text });
    };

    const inboundRecord = makePayment({
      to: WALLET_PUBLIC_KEY, from: 'G_SENDER', amount: '10', paging_token: 'cursor_1',
    });
    const horizon = makeHorizon([[inboundRecord]]);

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => null });

    // Find the first db_update with the new cursor and the first notify
    const firstUpdate = events.findIndex((e) => e.type === 'db_update' && e.cursor === 'cursor_1');
    const firstNotify = events.findIndex((e) => e.type === 'notify');

    assert.ok(firstUpdate !== -1, 'a db_update event with the new cursor should exist');
    assert.ok(firstNotify !== -1, 'a notify event should exist');
    assert.ok(
      firstUpdate < firstNotify,
      `cursor DB write (index ${firstUpdate}) must happen before notify (index ${firstNotify})`,
    );
  });
});

// ---------------------------------------------------------------------------
// 6. Null-cursor wallet: initialise without notifying
// ---------------------------------------------------------------------------
describe('Rule 6 — null cursor: initialise without notifying', () => {
  test('first poll of a null-cursor wallet writes cursor but sends no notification', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: null };
    const updateLog = [];
    const prismaClient = makePrisma([wallet], updateLog);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    // Simulated existing payments that represent "old history"
    const oldPayment = makePayment({
      to: WALLET_PUBLIC_KEY, from: 'G_HIST', amount: '1000', paging_token: 'cursor_historical',
    });
    const horizon = makeHorizon([[oldPayment]]);

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => null });

    assert.equal(notified.length, 0, 'no notification on first null-cursor poll');
    assert.ok(
      updateLog.some((u) => u.data.paymentCursor === 'cursor_historical'),
      "cursor should be advanced to the historical record's paging_token",
    );
  });

  test('null-cursor wallet with an empty page does not write cursor or notify', async () => {
    const wallet = { id: 'w1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: null };
    const updateLog = [];
    const prismaClient = makePrisma([wallet], updateLog);
    const notified = [];
    const notify = async (_phone, text) => notified.push(text);

    const horizon = makeHorizon([[]]); // no records at all

    await pollWallet(wallet, { horizon, prismaClient, notify, fetchRate: async () => null });

    assert.equal(notified.length, 0);
    assert.equal(updateLog.length, 0, 'no DB write if there is nothing to initialise to');
  });
});

// ---------------------------------------------------------------------------
// formatDepositMessage pure unit tests
// ---------------------------------------------------------------------------
describe('formatDepositMessage', () => {
  test('formats USDC with fiat hint in the customer display currency', () => {
    const msg = formatDepositMessage('20.0000000', 'USDC', 1550, true, { currency: 'NGN' });
    assert.equal(msg, 'You received 20 USDC (~₦31,000).');
  });

  test('never defaults the hint to naira when no display currency is known', () => {
    assert.equal(formatDepositMessage('20', 'USDC', 1550), 'You received 20 USDC.');
    assert.equal(formatDepositMessage('20', 'USDC', 1550, true, { currency: null }), 'You received 20 USDC.');
  });

  test('formats native XLM (asset_type = native)', () => {
    const msg = formatDepositMessage('5', 'native', null);
    assert.equal(msg, 'You received 5 XLM.');
  });

  test('omits fiat hint when rate is null', () => {
    const msg = formatDepositMessage('10', 'USDC', null);
    assert.equal(msg, 'You received 10 USDC.');
  });
});

// ---------------------------------------------------------------------------
// Localized deposit alerts and display-currency value hint (#1316)
// ---------------------------------------------------------------------------
describe('formatDepositMessage — locales and display currency', () => {
  const NNBSP = '\u202f';
  const cases = {
    en: {
      trusted: 'You received 20 USDC (~₦31,000).',
      noRate: 'You received 20 USDC.',
      untrusted: 'You received 20 USDC from an unrecognized issuer. This is not verified USDC and no value has been assigned to it. Contact support if you were not expecting this.',
    },
    fr: {
      trusted: `Vous avez reçu 20 USDC (~31${NNBSP}000\u00a0₦).`,
      noRate: 'Vous avez reçu 20 USDC.',
      untrusted: 'Vous avez reçu 20 USDC d\'un émetteur non reconnu. Ce n\'est pas du USDC vérifié et aucune valeur ne lui a été attribuée. Contactez le support si vous ne vous y attendiez pas.',
    },
    es: {
      trusted: 'Recibió 20 USDC (~31.000\u00a0₦).',
      noRate: 'Recibió 20 USDC.',
      untrusted: 'Recibió 20 USDC de un emisor no reconocido. No es USDC verificado y no se le ha asignado ningún valor. Contacte con soporte si no lo esperaba.',
    },
  };

  for (const [locale, expected] of Object.entries(cases)) {
    test(`${locale}: trusted deposit with an NGN hint, without a rate, and from an unrecognized issuer`, () => {
      assert.equal(formatDepositMessage('20.0000000', 'USDC', 1550, true, { locale, currency: 'NGN' }), expected.trusted);
      assert.equal(formatDepositMessage('20.0000000', 'USDC', null, true, { locale, currency: 'NGN' }), expected.noRate);
      assert.equal(formatDepositMessage('20.0000000', 'USDC', 1550, false, { locale, currency: 'NGN' }), expected.untrusted);
    });
  }

  test('amounts are formatted identically in every locale', () => {
    for (const locale of ['en', 'fr', 'es']) {
      assert.match(formatDepositMessage('1234.5000000', 'USDC', null, true, { locale }), /1,234\.5 USDC/);
    }
  });

  test('a Ghanaian customer sees a cedi hint, not naira', () => {
    const msg = formatDepositMessage('20', 'USDC', 12.5, true, { locale: 'en', currency: 'GHS' });
    assert.equal(msg, 'You received 20 USDC (~GH₵250).');
    assert.doesNotMatch(msg, /₦/);
  });

  test('an unsupported locale falls back to English', () => {
    assert.equal(formatDepositMessage('20', 'USDC', null, true, { locale: 'de' }), 'You received 20 USDC.');
  });
});

describe('pollWallet — alert locale and display currency (#1316)', () => {
  const runPoll = async ({ wallet, users = {}, fetchRate }) => {
    const prismaClient = {
      ...makePrisma([wallet]),
      user: { findUnique: async ({ where }) => users[where.id] || null },
    };
    const notified = [];
    const notify = async (phone, text) => notified.push({ phone, text });
    const record = makePayment({
      to: WALLET_PUBLIC_KEY, from: 'G_OTHER', amount: '20', asset_issuer: TESTNET_USDC_ISSUER, paging_token: 'c1',
    });
    await pollWallet(wallet, { horizon: makeHorizon([[record]]), prismaClient, notify, fetchRate });
    return notified;
  };

  test('writes the alert in the wallet owner\'s saved locale (fr) with the NGN hint for a Nigerian number', async () => {
    const rateCalls = [];
    const notified = await runPoll({
      wallet: {
        id: 'w1', userId: 'u1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'c0', user: { locale: 'fr' },
      },
      fetchRate: async (currency) => { rateCalls.push(currency); return 1550; },
    });
    assert.equal(notified.length, 1);
    assert.match(notified[0].text, /^Vous avez reçu 20 USDC \(~31.000.₦\)\.$/);
    assert.deepEqual(rateCalls, ['NGN'], 'the rate is requested for the customer\'s currency');
  });

  test('looks the locale up when the wallet row does not carry it (es)', async () => {
    const notified = await runPoll({
      wallet: { id: 'w1', userId: 'u1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'c0' },
      users: { u1: { locale: 'es' } },
      fetchRate: async () => 1550,
    });
    assert.match(notified[0].text, /^Recibió 20 USDC \(~31\.000.₦\)\.$/);
  });

  test('falls back to English when the user has no supported locale', async () => {
    const notified = await runPoll({
      wallet: { id: 'w1', userId: 'u1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: PHONE, paymentCursor: 'c0' },
      users: { u1: { locale: 'de' } },
      fetchRate: async () => 1550,
    });
    assert.equal(notified[0].text, 'You received 20 USDC (~₦31,000).');
  });

  test('a non-NGN customer with no rate for their currency gets no hint and never a naira value', async () => {
    const rateCalls = [];
    const notified = await runPoll({
      // Kenyan number: display currency KES, and no KES rate is available.
      wallet: { id: 'w1', userId: 'u1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: '+254712345678', paymentCursor: 'c0', user: { locale: 'en' } },
      fetchRate: async (currency) => { rateCalls.push(currency); return currency === 'NGN' ? 1550 : null; },
    });
    assert.equal(notified[0].text, 'You received 20 USDC.');
    assert.doesNotMatch(notified[0].text, /₦/);
    assert.deepEqual(rateCalls, ['KES']);
  });

  test('a customer whose country has no display currency gets no hint and no rate lookup', async () => {
    const rateCalls = [];
    const notified = await runPoll({
      wallet: { id: 'w1', userId: 'u1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: '+447700900123', paymentCursor: 'c0', user: { locale: 'en' } },
      fetchRate: async (currency) => { rateCalls.push(currency); return 1550; },
    });
    assert.equal(notified[0].text, 'You received 20 USDC.');
    assert.deepEqual(rateCalls, []);
  });

  test('a Ghanaian customer with a GHS rate sees a cedi hint', async () => {
    const notified = await runPoll({
      wallet: { id: 'w1', userId: 'u1', publicKey: WALLET_PUBLIC_KEY, phoneNumber: '+233241234567', paymentCursor: 'c0', user: { locale: 'en' } },
      fetchRate: async (currency) => (currency === 'GHS' ? 12.5 : null),
    });
    assert.equal(notified[0].text, 'You received 20 USDC (~GH₵250).');
  });
});
