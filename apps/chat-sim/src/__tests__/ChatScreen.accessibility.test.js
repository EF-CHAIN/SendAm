import React from 'react';
import { act, create } from 'react-test-renderer';
import ChatScreen from '../ChatScreen';
import MessageList, { MessageAnnouncer, messageLabel } from '../MessageList';

jest.mock('../api', () => ({
  ...jest.requireActual('../api'),
  fetchMessages: jest.fn().mockResolvedValue([]),
}));

let renderer;

const control = (label) => {
  const [node] = renderer.root.findAll(
    (n) => n.props.accessibilityLabel === label && typeof n.props.onPress === 'function'
  );
  if (!node) throw new Error(`No control labelled "${label}"`);
  return node;
};
// Not returned: handleSend resolves only once its request does.
const press = (label) => act(async () => { control(label).props.onPress(); });
const liveRegions = () => renderer.root.findAll(
  (n) => typeof n.type === 'string' && n.props.testID === 'message-live-region'
);
const liveText = () => [].concat(liveRegions()[0].props.children).join('');

async function type(text) {
  await act(async () => {
    renderer.root.findByProps({ placeholder: 'Type a message or use speech' }).props.onChangeText(text);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ replies: ['Your balance is 10 XLM'] }),
  });
});
afterEach(() => jest.useRealTimers());

// A voice note sends a payment command, so the screen also reads its transfer
// status (#1278); these checks count only the message that was sent.
const messagePosts = () => global.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/sim/message'));
const voicePosts = () => global.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/sim/voice'));

describe('ChatScreen controls', () => {
  beforeEach(async () => {
    await act(async () => { renderer = create(<ChatScreen />); });
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: 'Phone number' }).props.onChangeText('+2348000000001');
    });
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: 'Phone number' }).props.onSubmitEditing();
    });
  });

  it.each([
    'Attach a file',
    'Tap to dictate or hold to record',
    'Record voice note',
    'Send message',
    'Choose emoji',
    'Search chat',
    'Export .txt transcript',
    'Export .json transcript',
    'Reset conversation',
    'Webhooks',
    'Inspector',
  ])('"%s" is a labelled button', (label) => {
    expect(control(label).props.accessibilityRole).toBe('button');
  });

  it.each(['Attach a file', 'Search chat', 'Webhooks', 'Inspector', 'Choose emoji'])(
    '"%s" reports whether it is expanded, on native and on web',
    async (label) => {
      const before = control(label).props.accessibilityState.expanded;
      expect(control(label).props['aria-expanded']).toBe(before);
      await press(label);
      expect(control(label).props.accessibilityState.expanded).toBe(!before);
      expect(control(label).props['aria-expanded']).toBe(!before);
    }
  );

  it('exposes voice synthesis as a switch', async () => {
    expect(control('Voice TTS').props.accessibilityRole).toBe('switch');
    expect(control('Voice TTS').props['aria-checked']).toBe(true);
    await press('Voice TTS');
    expect(control('Voice TTS').props.accessibilityState).toEqual({ checked: false });
    expect(control('Voice TTS').props['aria-checked']).toBe(false);
  });

  it('names the network selector after the active profile and marks it checked', async () => {
    await press('Network profile: No Throttling (0ms)');
    const option = (id) => renderer.root.findAll(
      (n) => n.props.testID === `network-profile-option-${id}` && n.props.onPress
    )[0];
    expect(option('no-throttling').props['aria-checked']).toBe(true);
    expect(option('offline').props['aria-checked']).toBe(false);
    await act(async () => option('offline').props.onPress());
    expect(control('Network profile: Offline (Error)').props['aria-expanded']).toBe(false);
  });

  it('leaves no pressable without a role, or with only a symbol for a name', async () => {
    for (const label of ['Search chat', 'Webhooks', 'Attach a file', 'Network profile: No Throttling (0ms)']) {
      await press(label);
    }
    await act(async () => control('Attach photo').props.onPress());
    const text = (node) => (typeof node === 'string' ? node : node.children.map(text).join(' '));
    const bad = renderer.root
      .findAll((n) => typeof n.props.onPress === 'function' && typeof n.type !== 'string')
      .filter((n) => !n.props.accessibilityRole
        || !/[a-z]{2}/i.test(n.props.accessibilityLabel || text(n)))
      .map((n) => n.props.testID || text(n));
    expect(bad).toEqual([]);
  });

  it('labels the send button while a message is in flight', async () => {
    let reply;
    global.fetch.mockReturnValue(new Promise((resolve) => { reply = resolve; }));
    await type('balance');
    await press('Send message');
    expect(control('Sending message').props['aria-busy']).toBe(true);
    await act(async () => reply({ ok: true, json: async () => ({ replies: [] }) }));
    expect(control('Send message').props['aria-busy']).toBe(false);
  });

  it('announces a new bot reply in the one live region', async () => {
    expect(liveRegions()).toHaveLength(1);
    expect(liveRegions()[0].props.accessibilityLiveRegion).toBe('polite');
    expect(liveText().trim()).toBe('');

    await type('balance');
    await press('Send message');

    expect(liveRegions()).toHaveLength(1);
    expect(liveText()).toMatch(/^SendAm, .+: Your balance is 10 XLM\s*$/);
    expect(liveText()).not.toContain('You,');
  });

  it('records and sends a voice note with two presses', async () => {
    await press('Record voice note');
    expect(renderer.root.findAllByProps({ testID: 'audio-recording-bar' }).length).toBeGreaterThan(0);
    await act(async () => { jest.advanceTimersByTime(2000); });
    expect(global.fetch).not.toHaveBeenCalled();

    await press('Send voice note');
    expect(voicePosts()).toHaveLength(1);
    expect(control('Play voice note')).toBeTruthy();
    expect(control('Record voice note')).toBeTruthy();
  });

  it('gives the message box up to the recording bar and keeps the draft', async () => {
    const box = () => renderer.root.findAllByProps({ accessibilityLabel: 'Message' });
    await type('my draft');
    await press('Record voice note');
    expect(box()).toHaveLength(0);
    await press('Cancel recording');
    expect(box()[0].props.value).toBe('my draft');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('still records by holding the mic, and a tap does not end a button recording', async () => {
    const mic = () => control('Tap to dictate or hold to record').props;
    await press('Record voice note');
    await act(async () => { mic().onPressIn(); });
    await act(async () => { mic().onPressOut(); mic().onPress(); });
    expect(control('Send voice note')).toBeTruthy();
    expect(global.fetch).not.toHaveBeenCalled();
    await press('Cancel recording');

    await act(async () => { mic().onPressIn(); mic().onLongPress(); });
    await act(async () => { mic().onPressOut(); });
    expect(voicePosts()).toHaveLength(1);
  });
});

describe('message labels', () => {
  const timestamp = new Date(2026, 0, 1, 10, 42).toISOString();
  const time = new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  it('says who sent a message, when, and its delivery status', async () => {
    await act(async () => {
      renderer = create(<MessageList messages={[
        { id: '1', sender: 'user', text: 'balance', status: 'delivered', timestamp },
        { id: '2', sender: 'bot', text: '10 XLM', createdAt: timestamp },
      ]} />);
    });
    const bubble = (who) => renderer.root.findAllByProps({ testID: `bubble-${who}` })[0].props.accessibilityLabel;
    expect(bubble('user')).toBe(`You, ${time}: balance, delivered`);
    expect(bubble('bot')).toBe(`SendAm, ${time}: 10 XLM`);
  });

  it('says when a message failed to send', () => {
    expect(messageLabel({ sender: 'user', text: 'balance', status: 'failed' })).toBe('You: balance, failed to send');
  });

  it('describes attachments and list messages instead of raw payloads', () => {
    expect(messageLabel({ sender: 'user', text: '', attachment: { type: 'photo', name: 'id.jpg' }, status: 'pending' }))
      .toBe('You: Photo id.jpg, sending');
    expect(messageLabel({
      sender: 'bot',
      listMessage: { body: 'Pick one', buttonLabel: 'Menu', sections: [{ rows: [{ id: 'a', title: 'Balance' }] }] },
    })).toBe('SendAm: Pick one');
  });
});

describe('MessageAnnouncer', () => {
  const bot = (id, text) => ({ id, sender: 'bot', text });
  const user = (id, text) => ({ id, sender: 'user', text });
  const show = (messages) => act(async () => {
    if (renderer) renderer.update(<MessageAnnouncer messages={messages} />);
    else renderer = create(<MessageAnnouncer messages={messages} />);
  });
  beforeEach(() => { renderer = null; });

  it('reads every reply in a batch, and changes when the same reply repeats', async () => {
    await show([]);
    await show([user('1', 'hi'), bot('2', 'A'), bot('3', 'B')]);
    expect(liveText().trim()).toBe('SendAm: A\nSendAm: B');
    await show([user('1', 'hi'), bot('2', 'A'), bot('3', 'B'), bot('4', 'C')]);
    const first = liveText();
    await show([user('1', 'hi'), bot('2', 'A'), bot('3', 'B'), bot('4', 'C'), bot('5', 'C')]);
    expect(liveText()).not.toBe(first);
    expect(liveText().trim()).toBe(first.trim());
  });

  it('does not read again when polling only swaps ids, nor read out answered history', async () => {
    await show([]);
    await show([bot('1', 'old'), user('2', 'hi'), bot('3', 'new')]);
    const text = liveText();
    expect(text.trim()).toBe('SendAm: new');
    await show([bot('1', 'old'), user('2', 'hi'), bot('server-3', 'new')]);
    expect(liveText()).toBe(text);
  });
});
