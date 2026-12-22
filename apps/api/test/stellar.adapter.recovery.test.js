'use strict';

// #1137: when a submit times out, submitPayment looks the envelope's hash up
// on Horizon before sending anything else. These tests run that lookup
// through the real SDK call builder and stub only the HTTP client, so a
// method name the SDK does not have fails here instead of being hidden by a
// hand-written mock.

const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.MULTISIG_HIGH_VALUE_THRESHOLD = '1000';

const stellarAdapter = require('../src/wallet/stellar.adapter');
const { server, StellarSdk } = require('../src/config/stellar');
const { HorizonWriteUncertainError } = require('../src/config/horizon');

const source = StellarSdk.Keypair.random();
const DESTINATION = StellarSdk.Keypair.random().publicKey();

const horizonAccount = () => {
  const account = new StellarSdk.Account(source.publicKey(), '1');
  account.balances = [{ asset_type: 'native', balance: '100000', selling_liabilities: '0' }];
  account.subentry_count = 0;
  account.signers = [{ key: source.publicKey(), weight: 1, type: 'ed25519_public_key' }];
  account.thresholds = { low_threshold: 1, med_threshold: 1, high_threshold: 1 };
  return account;
};

const badSequence = () => Object.assign(new Error('Transaction failed'), {
  response: { data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } } },
});

afterEach(() => mock.restoreAll());

// The first submit lands on the network but its response is lost. Any later
// submit sees the sequence number already used. If the lookup cannot find the
// landed envelope, the adapter rebuilds with a fresh sequence and pays twice.
const setUpLandedThenLost = () => {
  const submitted = [];
  mock.method(server, 'ledgers', () => ({
    order: () => ({ limit: () => ({ call: async () => ({ records: [{ base_reserve_in_stroops: 5_000_000 }] }) }) }),
  }));
  mock.method(server, 'fetchBaseFee', async () => '100');
  mock.method(server, 'loadAccount', async () => horizonAccount());
  mock.method(server, 'submitTransaction', async (transaction) => {
    submitted.push(transaction.hash().toString('hex'));
    if (submitted.length === 1) throw new HorizonWriteUncertainError('timeout');
    if (submitted.length === 2) throw badSequence();
    return { hash: submitted.at(-1), successful: true, ledger: 2 };
  });
  mock.method(StellarSdk.Horizon.AxiosClient, 'get', async (url) => {
    const landed = submitted[0];
    if (landed && url.endsWith(`/transactions/${landed}`)) {
      return { data: { hash: landed, successful: true, ledger: 1 } };
    }
    throw Object.assign(new Error('Request failed with status code 404'), {
      response: { status: 404, statusText: 'Not Found', data: { status: 404 } },
    });
  });
  return submitted;
};

test('a timed-out submit that landed is recovered by hash, not sent again', async () => {
  const submitted = setUpLandedThenLost();

  const result = await stellarAdapter.submitPayment({
    secretKey: source.secret(),
    destination: DESTINATION,
    amount: '10',
    asset: 'XLM',
  });

  assert.equal(submitted.length, 1, 'only the original envelope reached Horizon');
  assert.equal(result.txHash, submitted[0]);
  assert.equal(result.ledgerConfirmed, true);
});

test('a lookup that finds nothing still resubmits the same envelope', async () => {
  const submitted = [];
  mock.method(server, 'ledgers', () => ({
    order: () => ({ limit: () => ({ call: async () => ({ records: [{ base_reserve_in_stroops: 5_000_000 }] }) }) }),
  }));
  mock.method(server, 'fetchBaseFee', async () => '100');
  mock.method(server, 'loadAccount', async () => horizonAccount());
  mock.method(server, 'submitTransaction', async (transaction) => {
    submitted.push(transaction.hash().toString('hex'));
    if (submitted.length === 1) throw new HorizonWriteUncertainError('timeout');
    return { hash: submitted.at(-1), successful: true, ledger: 2 };
  });
  mock.method(StellarSdk.Horizon.AxiosClient, 'get', async () => {
    throw Object.assign(new Error('Request failed with status code 404'), {
      response: { status: 404, statusText: 'Not Found', data: { status: 404 } },
    });
  });

  const result = await stellarAdapter.submitPayment({
    secretKey: source.secret(),
    destination: DESTINATION,
    amount: '10',
    asset: 'XLM',
  });

  assert.equal(submitted.length, 2);
  assert.equal(submitted[0], submitted[1], 'the retry reuses the same envelope');
  assert.equal(result.txHash, submitted[0]);
});
