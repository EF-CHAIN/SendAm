const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL =
  process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/sendam';

const { parsePaymentIntent } = require('../src/whatsapp/assistant.service');

const paymentIntents = [
  {
    input: 'send 5 xlm ada',
    expected: { amount: '5', asset: 'XLM', recipient: 'ada' },
  },
  {
    input: 'pay 10 to +2348000000000',
    expected: { amount: '10', asset: 'XLM', recipient: '+2348000000000' },
  },
  {
    input: 'transfer 2.5 usdc GABC123',
    expected: { amount: '2.5', asset: 'USDC', recipient: 'GABC123' },
  },
  {
    input: 'send 5 ada',
    expected: { amount: '5', asset: 'XLM', recipient: 'ada' },
  },
  {
    input: '  send   0.125   xlm   to   GDESTINATION  ',
    expected: { amount: '0.125', asset: 'XLM', recipient: 'GDESTINATION' },
  },
  {
    input: 'send 5000 naira to +2348000000002',
    expected: { amount: '5000', asset: 'NGN', recipient: '+2348000000002' },
  },
  {
    input: 'send 50 dollars to Ada',
    expected: { amount: '50', asset: 'USD', recipient: 'Ada' },
  },
  {
    input: 'send 50 cedis to Kofi',
    expected: { amount: '50', asset: 'GHS', recipient: 'Kofi' },
  },
  {
    input: 'send 50 shillings to Kofi',
    expected: { amount: '50', asset: 'KES', recipient: 'Kofi' },
  },
  {
    input: 'send 10 USDC to +2348000000002',
    expected: { amount: '10', asset: 'USDC', recipient: '+2348000000002' },
  },
  {
    input: 'send 5 xlm mama',
    expected: { amount: '5', asset: 'XLM', recipient: 'mama' },
  },
  {
    input: 'send 10USDC to Ada',
    expected: { amount: '10', asset: 'USDC', recipient: 'Ada' },
  },
  {
    input: 'send 5000naira to Ada',
    expected: { amount: '5000', asset: 'NGN', recipient: 'Ada' },
  },
  {
    input: 'send 50 Emmanuel Okafor',
    expected: { amount: '50', asset: 'XLM', recipient: 'Emmanuel Okafor' },
  },
];

for (const { input, expected } of paymentIntents) {
  test(`parsePaymentIntent parses "${input.trim()}"`, () => {
    assert.deepEqual(parsePaymentIntent(input), expected);
  });
}

for (const input of ['hello', 'balance', '', 'send 50 foobarbaz to Ada']) {
  test(`parsePaymentIntent rejects non-command "${input}"`, () => {
    assert.equal(parsePaymentIntent(input), null);
  });
}
