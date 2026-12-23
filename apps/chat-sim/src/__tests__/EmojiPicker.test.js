import { act, create } from 'react-test-renderer';
import { Alert, BackHandler, Platform } from 'react-native';
import ChatScreen from '../ChatScreen';
import EmojiPicker from '../EmojiPicker';

jest.mock('../usePolling', () => () => {});
jest.mock('../MessageList', () => ({
  __esModule: true,
  default: () => null,
  parseQuickReplies: jest.requireActual('../MessageList').parseQuickReplies,
  parseListMessage: jest.requireActual('../MessageList').parseListMessage,
  findMessageMatches: jest.requireActual('../MessageList').findMessageMatches,
  a11yState: jest.requireActual('../MessageList').a11yState,
  MessageAnnouncer: jest.requireActual('../MessageList').MessageAnnouncer,
}));
jest.mock('../engine/voiceService', () => ({
  voiceService: { speak: jest.fn(), isSpeechRecognitionSupported: () => false },
}));

let renderer;
const byLabel = label => renderer.root.findByProps({ accessibilityLabel: label });
const press = async label => { await act(async () => byLabel(label).props.onPress()); };
const pickerIsOpen = () => renderer.root.findAllByType(EmojiPicker).length > 0;

beforeEach(async () => {
  await act(async () => { renderer = create(<ChatScreen />); });
  await act(async () => renderer.root.findByProps({ placeholder: '+2348000000001' }).props.onChangeText('+2348000000001'));
  await act(async () => renderer.root.findByProps({ placeholder: '+2348000000001' }).props.onSubmitEditing());
});
afterEach(async () => { await act(async () => renderer.unmount()); jest.restoreAllMocks(); });

async function draft(text, start = text.length, end = start) {
  await act(async () => byLabel('Message').props.onChangeText(text));
  await act(async () => byLabel('Message').props.onSelectionChange({ nativeEvent: { selection: { start, end } } }));
}

it('toggles the popover and switches between the three categories', async () => {
  expect(pickerIsOpen()).toBe(false);
  await press('Choose emoji');
  expect(pickerIsOpen()).toBe(true);
  expect(byLabel('Smileys').props.accessibilityState.selected).toBe(true);
  expect(byLabel('Insert Thumbs up')).toBeTruthy();
  await press('Currency');
  expect(byLabel('Insert Dollar banknote')).toBeTruthy();
  expect(byLabel('Insert Naira symbol')).toBeTruthy();
  await press('Flags');
  expect(byLabel('Insert Nigeria flag')).toBeTruthy();
  await press('Choose emoji');
  expect(pickerIsOpen()).toBe(false);
});

it('searches all categories by name, keyword or symbol and shows an empty state', async () => {
  await press('Choose emoji');
  for (const [query, result] of [[' NIGERIA ', 'Nigeria flag'], ['cash', 'Dollar banknote'], ['👍', 'Thumbs up']]) {
    await act(async () => byLabel('Search emojis').props.onChangeText(query));
    expect(byLabel(`Insert ${result}`)).toBeTruthy();
  }
  await act(async () => byLabel('Search emojis').props.onChangeText('nothing-matches'));
  expect(renderer.root.findAll(node => node.props.children === 'No emojis found').length).toBeGreaterThan(0);
  await press('Flags');
  expect(byLabel('Search emojis').props.value).toBe('');
  expect(byLabel('Insert Nigeria flag')).toBeTruthy();
});

it.each([
  ['', 0, 0, '👍'], ['hello', 0, 0, '👍hello'],
  ['hello', 2, 2, 'he👍llo'], ['hello', 5, 5, 'hello👍'],
  ['hello', 1, 4, 'h👍o'],
])('inserts at the selected range in %p (%i, %i)', async (text, start, end, expected) => {
  await draft(text, start, end);
  await press('Choose emoji');
  await press('Insert Thumbs up');
  expect(byLabel('Message').props.value).toBe(expected);
  expect(byLabel('Message').props.selection).toEqual({ start: start + '👍'.length, end: start + '👍'.length });
  expect(pickerIsOpen()).toBe(false);
});

it('preserves the message selection while searching and advances past an entire flag', async () => {
  await draft('pay here', 4, 8);
  await press('Choose emoji');
  await act(async () => byLabel('Search emojis').props.onChangeText('nigeria'));
  await press('Insert Nigeria flag');
  expect(byLabel('Message').props.value).toBe('pay 🇳🇬');
  expect(byLabel('Message').props.selection).toEqual({ start: 8, end: 8 });
  await press('Choose emoji');
  await press('Currency');
  await press('Insert Dollar banknote');
  expect(byLabel('Message').props.value).toBe('pay 🇳🇬💵');
});

it('dismisses without changing the draft via close, outside press and Android back', async () => {
  await draft('keep me', 3);
  await press('Choose emoji');
  await press('Close emoji picker');
  expect(pickerIsOpen()).toBe(false);
  await press('Choose emoji');
  await press('Dismiss emoji picker');
  expect(pickerIsOpen()).toBe(false);
  const remove = jest.fn();
  const back = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove });
  await press('Choose emoji');
  await act(async () => expect(back.mock.calls.at(-1)[1]()).toBe(true));
  expect(pickerIsOpen()).toBe(false);
  expect(remove).toHaveBeenCalled();
  expect(byLabel('Message').props.value).toBe('keep me');
});

it('clears the picker and selection when switching accounts', async () => {
  await draft('old draft');
  await press('Choose emoji');
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await act(async () => renderer.root.findByProps({ testID: 'reset-session-button' }).props.onPress());
  await act(async () => alert.mock.calls.at(-1)[2].find(button => button.text === 'Reset').onPress());
  expect(pickerIsOpen()).toBe(false);
  await act(async () => renderer.root.findByProps({ placeholder: '+2348000000001' }).props.onChangeText('+2348000000002'));
  await act(async () => renderer.root.findByProps({ placeholder: '+2348000000001' }).props.onSubmitEditing());
  expect(byLabel('Message').props.value).toBe('');
  expect(byLabel('Message').props.selection).toEqual({ start: 0, end: 0 });
});

it('sends the inserted emoji and disables the picker while the request is pending', async () => {
  let finish;
  const originalFetch = global.fetch;
  global.fetch = jest.fn(() => new Promise(resolve => { finish = resolve; }));
  try {
    await draft('hello ');
    await press('Choose emoji');
    await press('Insert Thumbs up');
    await act(async () => { renderer.root.findByProps({ testID: 'send-button' }).props.onPress(); });
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).text).toBe('hello 👍');
    expect(byLabel('Choose emoji').props.disabled).toBe(true);
    expect(byLabel('Message').props.value).toBe('');
    await act(async () => finish({ ok: true, json: async () => ({ replies: [] }) }));
    expect(byLabel('Choose emoji').props.disabled).toBe(false);
  } finally { global.fetch = originalFetch; }
});

it('keeps quick replies usable after emoji insertion and closes the picker on send', async () => {
  const originalFetch = global.fetch;
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ replies: ['1: Check Balance'] }),
  });
  try {
    await draft('hello');
    await act(async () => renderer.root.findByProps({ testID: 'send-button' }).props.onPress());
    await draft('my draft ');
    await press('Choose emoji');
    await press('Insert Thumbs up');
    expect(renderer.root.findByProps({ testID: 'bottom-quick-reply-0' })).toBeTruthy();
    await press('Choose emoji');
    await act(async () => renderer.root.findByProps({ testID: 'bottom-quick-reply-0' }).props.onPress());
    expect(JSON.parse(global.fetch.mock.calls[1][1].body).text).toBe('1: Check Balance');
    expect(pickerIsOpen()).toBe(false);
    expect(byLabel('Message').props.value).toBe('');
    expect(byLabel('Message').props.selection).toEqual({ start: 0, end: 0 });
  } finally { global.fetch = originalFetch; }
});


it('inserts into an attachment caption without changing the saved message draft', async () => {
  await draft('saved draft');
  await act(async () => renderer.root.findByProps({ testID: 'paperclip-button' }).props.onPress());
  await act(async () => renderer.root.findByProps({ testID: 'attach-doc-button' }).props.onPress());
  await draft('receipt ', 8);
  await press('Choose emoji');
  await press('Currency');
  await press('Insert Naira symbol');
  expect(byLabel('Message').props.value).toBe('receipt \u20a6');
  await act(async () => renderer.root.findByProps({ testID: 'cancel-attachment-button' }).props.onPress());
  expect(byLabel('Message').props.value).toBe('saved draft');
});

it('closes the picker when voice recording starts and cancels recording cleanly', async () => {
  await press('Choose emoji');
  await act(async () => renderer.root.findByProps({ testID: 'mic-button' }).props.onLongPress());
  expect(pickerIsOpen()).toBe(false);
  expect(renderer.root.findByProps({ testID: 'audio-recording-bar' })).toBeTruthy();
  await act(async () => renderer.root.findByProps({ testID: 'cancel-recording-button' }).props.onPress());
  expect(renderer.root.findAllByProps({ testID: 'audio-recording-bar' })).toHaveLength(0);
});

// #1183: the category tabs follow the WAI-ARIA tabs pattern on web.
describe('category tabs keyboard (web)', () => {
  const originalOS = Platform.OS;
  const originalDocument = global.document;
  let picker;
  let focused;
  const tab = label => picker.root.findByProps({ accessibilityRole: 'tab', accessibilityLabel: label });
  const selected = () => ['Smileys', 'Currency', 'Flags'].filter(label => tab(label).props.accessibilityState.selected);
  const key = async (label, name) => {
    const event = { key: name, preventDefault: jest.fn() };
    await act(async () => tab(label).props.onKeyDown(event));
    return event;
  };

  beforeEach(async () => {
    Platform.OS = 'web';
    // The picker listens for Escape on document when on web.
    if (!global.document) global.document = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
    focused = [];
    await act(async () => {
      picker = create(<EmojiPicker onSelect={jest.fn()} onClose={jest.fn()} bottom={0} maxHeight={400} />);
    });
    // Each tab's ref is the View inside its Pressable. The React Native mock
    // shares one focus mock across Views, so give each its own.
    for (const label of ['Smileys', 'Currency', 'Flags']) {
      const view = picker.root.findAll(node => node.props.accessibilityLabel === label && typeof node.instance?.focus === 'function')[0].instance;
      view.focus = () => focused.push(label);
    }
  });

  afterEach(async () => {
    await act(async () => picker.unmount());
    Platform.OS = originalOS;
    global.document = originalDocument;
  });

  it('keeps one tab stop, on the selected category', () => {
    expect(tab('Smileys').props.focusable).toBe(true);
    expect(tab('Currency').props.focusable).toBe(false);
    expect(tab('Flags').props.focusable).toBe(false);
  });

  it('moves selection and focus with the arrow keys, wrapping at both ends', async () => {
    const right = await key('Smileys', 'ArrowRight');
    expect(right.preventDefault).toHaveBeenCalled();
    expect(selected()).toEqual(['Currency']);
    expect(focused.at(-1)).toBe('Currency');
    expect(tab('Currency').props.focusable).toBe(true);
    expect(picker.root.findByProps({ accessibilityLabel: 'Insert Naira symbol' })).toBeTruthy();

    await key('Currency', 'ArrowRight');
    await key('Flags', 'ArrowRight');
    expect(selected()).toEqual(['Smileys']);

    await key('Smileys', 'ArrowLeft');
    expect(selected()).toEqual(['Flags']);
    expect(focused.at(-1)).toBe('Flags');
  });

  it('jumps with Home and End and leaves other keys alone', async () => {
    await key('Smileys', 'End');
    expect(selected()).toEqual(['Flags']);
    await key('Flags', 'Home');
    expect(selected()).toEqual(['Smileys']);

    const other = await key('Smileys', 'Enter');
    expect(other.preventDefault).not.toHaveBeenCalled();
    expect(selected()).toEqual(['Smileys']);
  });

  it('clears an active search when the arrow keys change category', async () => {
    await act(async () => picker.root.findByProps({ accessibilityLabel: 'Search emojis' }).props.onChangeText('naira'));
    expect(selected()).toEqual([]);

    await key('Smileys', 'ArrowRight');

    expect(picker.root.findByProps({ accessibilityLabel: 'Search emojis' }).props.value).toBe('');
    expect(selected()).toEqual(['Currency']);
  });
});
