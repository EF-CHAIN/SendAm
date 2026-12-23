import React from 'react';
import { act, create } from 'react-test-renderer';
import ChatScreen from '../ChatScreen';
import { PaymentState } from '../engine/paymentStateMachine';
import {
  machineEventsForTransfer,
  transferPhase,
  transferStatusLabel,
  transfersSince,
} from '../transferStatus';

// #1278: the inspector and the status card follow GET /api/sim/transfers/:phone,
// not local timers.
jest.mock('../usePolling', () => jest.fn());
jest.mock('../config', () => ({ API_BASE_URL: 'http://localhost:3000' }));
jest.mock('../transferStatus', () => ({
  ...jest.requireActual('../transferStatus'),
  TRANSFER_POLL_INTERVAL_MS: 300,
}));
jest.mock('../engine/voiceService', () => ({
  voiceService: {
    isSpeechRecognitionSupported: jest.fn(() => false),
    speak: jest.fn(),
    startListening: jest.fn(),
    stopListening: jest.fn(),
  },
}));

const PHONE = '+2348000000001';
const SEND = 'send 10 USDC to +2348000000002';
const HASH = 'a'.repeat(64);

const json = (body) => ({ ok: true, status: 200, json: async () => body });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function transfer(status, extra = {}) {
  return {
    id: 'tx_1',
    receiptId: 'SDA-tx_1',
    amount: '10',
    asset: 'USDC',
    status,
    txHash: null,
    explorerUrl: null,
    createdAt: new Date(Date.now() + 1000).toISOString(),
    updatedAt: new Date(Date.now() + 1000).toISOString(),
    ...extra,
  };
}

function textOf(node) {
  if (typeof node === 'string') return node;
  return (node.children || []).map(textOf).join(' ');
}

async function startChat(renderer) {
  await act(async () => {
    renderer.root.findByProps({ placeholder: '+2348000000001' }).props.onChangeText(PHONE);
  });
  await act(async () => {
    renderer.root.findByProps({ placeholder: '+2348000000001' }).props.onSubmitEditing();
  });
}

async function say(renderer, text) {
  await act(async () => {
    renderer.root.findByProps({ placeholder: 'Type a message or use speech' }).props.onChangeText(text);
  });
  await act(async () => {
    renderer.root.findByProps({ placeholder: 'Type a message or use speech' }).props.onSubmitEditing();
  });
}

// Replies for POST /api/sim/message; each GET /api/sim/transfers returns
// whatever `transfers()` gives at that moment, so a test decides when it changes.
function mockApi({ replies, transfers }) {
  global.fetch = jest.fn(async (url, options = {}) => {
    if (String(url).includes('/api/sim/transfers/')) return json({ transfers: transfers() });
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      return json({ replies: replies(body.text) });
    }
    return json({ messages: [] });
  });
}

const transferCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).includes('/api/sim/transfers/'));
const inspectorStates = (renderer) => textOf(renderer.toJSON());

describe('transfer status helpers', () => {
  it('maps statuses to phases and plain words', () => {
    expect(transferPhase('success')).toBe('settled');
    expect(transferPhase('failed')).toBe('failed');
    expect(transferPhase('pending')).toBe('pending');
    expect(transferPhase(undefined)).toBe('pending');
    expect(transferStatusLabel('success')).toBe('Settled');
    expect(transferStatusLabel('failed')).toBe('Failed');
    expect(transferStatusLabel('processing')).toBe('Sending');
    expect(transferStatusLabel('pending')).toBe('Pending');
  });

  it('keeps only this session’s transfers, newest first', () => {
    const since = '2026-01-01T00:00:10.000Z';
    const list = transfersSince([
      { id: 'old', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'a', createdAt: '2026-01-01T00:00:20.000Z' },
      { id: 'b', createdAt: '2026-01-01T00:00:30.000Z' },
    ], since);
    expect(list.map((t) => t.id)).toEqual(['b', 'a']);
  });

  it('moves the inspector only as far as the backend status says', () => {
    expect(machineEventsForTransfer(transfer('pending'), PaymentState.RATE_QUOTED).map(([e]) => e))
      .toEqual(['AUTHORIZE', 'SUBMIT']);
    expect(machineEventsForTransfer(transfer('success', { txHash: HASH }), PaymentState.SUBMITTING))
      .toEqual([['STELLAR_SUCCESS', { txHash: HASH }]]);
    expect(machineEventsForTransfer(transfer('failed'), PaymentState.AWAITING_PIN).map(([e]) => e))
      .toEqual(['AUTHORIZE', 'STELLAR_FAILED']);
    expect(machineEventsForTransfer(transfer('success'), PaymentState.IDLE)).toEqual([]);
    expect(machineEventsForTransfer(null, PaymentState.SUBMITTING)).toEqual([]);
  });
});

describe('ChatScreen transfer status', () => {
  afterEach(() => jest.restoreAllMocks());

  it('a wrong PIN reply never shows success', async () => {
    mockApi({
      replies: (text) => (text === SEND ? ['Reply with your PIN to send 10 USDC'] : ['PIN verification failed. Please try again or reply "no" to cancel.']),
      transfers: () => [],
    });
    let renderer;
    await act(async () => { renderer = create(<ChatScreen />); });
    await startChat(renderer);
    await say(renderer, SEND);
    await say(renderer, '1234');
    // Longer than the old fake 400 ms / 800 ms settlement timers.
    await act(async () => { await wait(1000); });

    const text = inspectorStates(renderer);
    expect(text).not.toContain(PaymentState.RECEIPT_DELIVERED);
    expect(text).not.toContain('Settled');
    expect(renderer.root.findAllByProps({ testID: 'transfer-status-card' })).toHaveLength(0);
    expect(transferCalls().length).toBeGreaterThan(0);
  });

  it('a pending transfer that becomes success on the next poll updates the card', async () => {
    let backend = [];
    mockApi({
      replies: (text) => (text === SEND ? ['Reply with your PIN to send 10 USDC'] : ['PIN accepted. Sending…']),
      transfers: () => backend,
    });
    let renderer;
    await act(async () => { renderer = create(<ChatScreen />); });
    await startChat(renderer);
    await say(renderer, SEND);
    backend = [transfer('pending')];
    await say(renderer, '1234');

    const label = () => renderer.root.findAllByProps({ testID: 'transfer-status-label' })
      .map((node) => textOf(node)).join('');
    expect(label()).toContain('Pending');
    expect(renderer.root.findAllByProps({ testID: 'transfer-explorer-link' })).toHaveLength(0);

    // Still pending on the next poll, then the backend settles it.
    await act(async () => { await wait(700); });
    expect(label()).toContain('Pending');
    backend = [transfer('success', { txHash: HASH, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${HASH}` })];
    await act(async () => { await wait(700); });
    expect(label()).toContain('Settled');
    expect(renderer.root.findAllByProps({ testID: 'transfer-explorer-link' }).length).toBeGreaterThan(0);
    expect(inspectorStates(renderer)).toContain(PaymentState.RECEIPT_DELIVERED);
    // The inspector shows the real hash, not a made-up one.
    const toggle = renderer.root.findAllByProps({ testID: 'toggle-dev-inspector' })
      .find((node) => typeof node.props.onPress === 'function');
    await act(async () => { toggle.props.onPress(); });
    expect(inspectorStates(renderer)).toContain(HASH);

    // Settled: polling stops.
    const calls = transferCalls().length;
    await act(async () => { await wait(700); });
    expect(transferCalls().length).toBe(calls);
  });
});
