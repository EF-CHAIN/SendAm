import React from 'react';
import { act, create } from 'react-test-renderer';
import ChatScreen from '../ChatScreen';
import usePolling from '../usePolling';

jest.mock('../usePolling', () => jest.fn());
jest.mock('../config', () => ({
  API_BASE_URL: 'http://localhost:3000',
}));
jest.mock('../engine/voiceService', () => ({
  voiceService: {
    isSpeechRecognitionSupported: jest.fn(() => false),
    speak: jest.fn(),
    startListening: jest.fn(),
    stopListening: jest.fn(),
  },
}));

describe('ChatScreen Network Latency Simulator', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function findText(tree, text) {
    let found = false;
    function walk(node) {
      if (!node || found) return;
      if (typeof node === 'string' && node.includes(text)) {
        found = true;
        return;
      }
      if (typeof node === 'object' && node.children) {
        node.children.forEach(walk);
      }
    }
    walk(tree);
    return found;
  }

  it('renders connection status badge in header and allows switching network profiles in toolbar', async () => {
    let renderer;
    await act(async () => {
      renderer = create(<ChatScreen />);
    });

    // 1. Enter phone number to get past login screen
    const phoneInput = renderer.root.findByProps({ placeholder: '+2348000000001' });
    await act(async () => {
      phoneInput.props.onChangeText('+2348000000001');
    });

    const startButton = renderer.root.findAllByProps({ testID: 'start-button' }).find(
      (node) => typeof node.props.onPress === 'function'
    );
    await act(async () => {
      startButton.props.onPress();
    });

    // 2. Verify initial connection status badge displays 'Online'
    const statusBadge = renderer.root.findByProps({ testID: 'connection-status-badge' });
    expect(statusBadge).toBeDefined();
    expect(findText(statusBadge, 'Online')).toBe(true);

    // 3. Verify dropdown trigger shows default 'No Throttling (0ms)'
    const trigger = renderer.root.findByProps({ testID: 'network-simulator-dropdown-trigger' });
    expect(trigger).toBeDefined();
    expect(findText(trigger, 'No Throttling (0ms)')).toBe(true);

    // 4. Open dropdown
    await act(async () => {
      trigger.props.onPress();
    });

    const menu = renderer.root.findByProps({ testID: 'network-simulator-menu' });
    expect(menu).toBeDefined();

    // 5. Select 'Fast 3G (500ms)'
    const fast3gOption = renderer.root.findByProps({ testID: 'network-profile-option-fast-3g' });
    await act(async () => {
      fast3gOption.props.onPress();
    });

    // 6. Verify badge and trigger updated
    expect(findText(statusBadge, 'Fast 3G')).toBe(true);
    expect(findText(trigger, 'Fast 3G (500ms)')).toBe(true);

    // 7. Open dropdown again and select 'Offline (Error)'
    await act(async () => {
      trigger.props.onPress();
    });
    const offlineOption = renderer.root.findByProps({ testID: 'network-profile-option-offline' });
    await act(async () => {
      offlineOption.props.onPress();
    });

    expect(findText(statusBadge, 'Offline')).toBe(true);
    expect(findText(trigger, 'Offline (Error)')).toBe(true);
  });

  it('delays response when Fast 3G is selected and simulates offline error when Offline is selected', async () => {
    let renderer;
    await act(async () => {
      renderer = create(<ChatScreen />);
    });

    // Enter phone number
    const phoneInput = renderer.root.findByProps({ placeholder: '+2348000000001' });
    await act(async () => {
      phoneInput.props.onChangeText('+2348000000001');
    });
    const startButton = renderer.root.findAllByProps({ testID: 'start-button' }).find(
      (node) => typeof node.props.onPress === 'function'
    );
    await act(async () => {
      startButton.props.onPress();
    });

    // Mock fetch for successful response
    global.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ replies: ['Hello from SendAm bot!'] }),
    });

    // Switch to Fast 3G (500ms)
    const trigger = renderer.root.findByProps({ testID: 'network-simulator-dropdown-trigger' });
    await act(async () => {
      trigger.props.onPress();
    });
    const fast3gOption = renderer.root.findByProps({ testID: 'network-profile-option-fast-3g' });
    await act(async () => {
      fast3gOption.props.onPress();
    });

    // Type and send a message
    const msgInput = renderer.root.findByProps({ placeholder: 'Type a message or use speech' });
    await act(async () => {
      msgInput.props.onChangeText('test message');
    });

    const sendBtn = renderer.root.findByProps({ testID: 'send-button' });
    const startTime = Date.now();
    await act(async () => {
      await sendBtn.props.onPress();
    });
    const elapsed = Date.now() - startTime;
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(global.fetch).toHaveBeenCalled();

    // Now switch to Offline (Error) profile
    await act(async () => {
      trigger.props.onPress();
    });
    const offlineOption = renderer.root.findByProps({ testID: 'network-profile-option-offline' });
    await act(async () => {
      offlineOption.props.onPress();
    });

    // Clear fetch calls
    global.fetch.mockClear();

    // Send another message
    await act(async () => {
      msgInput.props.onChangeText('offline test');
    });
    await act(async () => {
      await sendBtn.props.onPress();
    });

    // fetch should NOT have been called because network is offline
    expect(global.fetch).not.toHaveBeenCalled();
    // The message itself is marked failed, with the reason under it
    const failure = renderer.root.findAllByProps({ testID: 'send-failure' })[0];
    expect(findText(failure, 'Network error: Device is offline')).toBe(true);

    // Back online, Retry delivers it
    await act(async () => { trigger.props.onPress(); });
    await act(async () => {
      renderer.root.findByProps({ testID: 'network-profile-option-no-throttling' }).props.onPress();
    });
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ replies: ['Back online'] }) });
    await act(async () => { renderer.root.findByProps({ testID: 'retry-button' }).props.onPress(); });
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).text).toBe('offline test');
    expect(findText(renderer.toJSON(), 'Back online')).toBe(true);
    expect(renderer.root.findAllByProps({ testID: 'send-failure' })).toHaveLength(0);
  });
});

describe('ChatScreen failed sends', () => {
  const ENVELOPE = {
    success: false,
    message: 'A valid phoneNumber is required',
    error: { code: 'validation_error', message: 'A valid phoneNumber is required', correlationId: 'corr-42' },
  };
  const ok = (replies) => ({ ok: true, status: 200, json: async () => ({ replies }) });
  const rejected = (body) => ({ ok: false, status: 400, statusText: 'Bad Request', json: async () => body });
  let renderer;

  const has = (testID) => renderer.root.findAllByProps({ testID }).length > 0;
  const bubbles = (sender) => renderer.root.findAll(
    (n) => typeof n.type === 'string' && n.props.testID === `bubble-${sender}`
  ).length;
  const text = () => JSON.stringify(renderer.toJSON());
  const bodies = () => global.fetch.mock.calls
    .filter(([, init]) => init?.body)
    .map(([, init]) => JSON.parse(init.body));
  const press = (testID) => act(async () => { renderer.root.findByProps({ testID }).props.onPress(); });
  const send = async (value) => {
    await act(async () => {
      renderer.root.findByProps({ placeholder: 'Type a message or use speech' }).props.onChangeText(value);
    });
    await press('send-button');
  };

  beforeEach(async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn();
    await act(async () => { renderer = create(<ChatScreen />); });
    await act(async () => {
      renderer.root.findByProps({ placeholder: '+2348000000001' }).props.onChangeText('+2348000000001');
    });
    await press('start-button');
  });
  afterEach(() => jest.useRealTimers());

  it('shows the envelope message and correlation id under the failed message', async () => {
    global.fetch.mockResolvedValueOnce(rejected(ENVELOPE));
    await send('balance');
    await act(async () => { jest.advanceTimersByTime(1000); });

    expect(text()).toContain('A valid phoneNumber is required');
    expect(text()).toContain('Correlation ID: corr-42');
    expect(has('status-failed')).toBe(true);
    expect(has('status-delivered')).toBe(false);
    expect(bubbles('bot')).toBe(0);
  });

  it('shows a network message, without a correlation id', async () => {
    global.fetch.mockRejectedValueOnce(new Error('Network request failed'));
    await send('balance');

    expect(text()).toContain('Failed to send message: Network request failed');
    expect(text()).not.toContain('Correlation ID');
    expect(has('status-failed')).toBe(true);
  });

  it('Retry resends the same text once, in the same bubble, and clears the failure', async () => {
    global.fetch.mockResolvedValueOnce(rejected(ENVELOPE));
    await send('balance');

    let reply;
    global.fetch.mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
    await press('retry-button');
    expect(has('send-failure')).toBe(false);
    expect(has('status-pending')).toBe(true);

    await act(async () => reply(ok(['10 XLM'])));
    expect(bodies().map((b) => b.text)).toEqual(['balance', 'balance']);
    expect(bubbles('user')).toBe(1);
    expect(bubbles('bot')).toBe(1);
    expect(has('status-read')).toBe(true);
    expect(has('status-failed')).toBe(false);
  });

  it('can fail again and be retried again', async () => {
    global.fetch.mockResolvedValueOnce(rejected(ENVELOPE)).mockRejectedValueOnce(new Error('down'));
    await send('balance');
    await press('retry-button');
    expect(text()).toContain('Failed to send message: down');
    expect(text()).not.toContain('corr-42');
    expect(has('retry-button')).toBe(true);
  });

  it('marks and retries a message whose id polling replaced while it was in flight', async () => {
    let fail;
    global.fetch.mockReturnValueOnce(new Promise((resolve) => { fail = resolve; }));
    await send('balance');

    const setMessages = usePolling.mock.calls.at(-1)[1];
    const createdAt = '2026-01-01T00:00:00.000Z';
    await act(async () => setMessages((prev) => prev.map((m) => ({ ...m, id: createdAt, createdAt }))));
    await act(async () => fail(rejected(ENVELOPE)));
    expect(has('status-failed')).toBe(true);

    global.fetch.mockResolvedValueOnce(ok(['10 XLM']));
    await press('retry-button');
    expect(has('status-read')).toBe(true);
  });

  it('retries a voice note with its transcript, not its bubble text', async () => {
    global.fetch.mockResolvedValueOnce(rejected(ENVELOPE)).mockResolvedValueOnce(ok(['Quote ready']));
    await act(async () => { renderer.root.findByProps({ testID: 'mic-button' }).props.onLongPress(); });
    await act(async () => { renderer.root.findByProps({ testID: 'mic-button' }).props.onPressOut(); });
    expect(has('status-failed')).toBe(true);

    await press('retry-button');
    const [first, second] = bodies();
    expect(first.transcript).not.toContain('Voice note');
    expect(second.transcript).toBe(first.transcript);
    expect(has('send-failure')).toBe(false);
  });
});
