import React from 'react';
import { act, create } from 'react-test-renderer';
import ChatScreen from '../ChatScreen';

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

// #1281: a recorded voice note goes through the API voice pipeline.
describe('ChatScreen voice notes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        replies: ['Got your voice note.', 'I heard: "Send 10 USDC to +2348000000003"'],
        voice: { source: 'sim', status: 'transcribed' },
      }),
    }));
  });

  async function startChat() {
    let renderer;
    await act(async () => {
      renderer = create(<ChatScreen />);
    });
    const phoneInput = renderer.root.findByProps({ placeholder: '+2348000000001' });
    await act(async () => {
      phoneInput.props.onChangeText('+2348000000001');
    });
    const startButton = renderer.root.findAllByProps({ testID: 'start-button' }).find(
      (node) => typeof node.props.onPress === 'function',
    );
    await act(async () => {
      startButton.props.onPress();
    });
    return renderer;
  }

  const voiceButton = (renderer) => renderer.root
    .findAllByProps({ testID: 'voice-note-button' })
    .find((node) => typeof node.props.onPress === 'function');

  async function recordVoiceNote(renderer) {
    await act(async () => {
      voiceButton(renderer).props.onPress();
    });
    await act(async () => {
      voiceButton(renderer).props.onPress();
    });
  }

  const voiceCalls = () => global.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/sim/voice'));

  it('posts the voice note transcript to /api/sim/voice and shows it under the bubble', async () => {
    const renderer = await startChat();
    await recordVoiceNote(renderer);

    expect(voiceCalls()).toHaveLength(1);
    const [url, init] = voiceCalls()[0];
    expect(url).toBe('http://localhost:3000/api/sim/voice');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body.phoneNumber).toBe('+2348000000001');
    expect(typeof body.transcript).toBe('string');
    expect(body.transcript.length).toBeGreaterThan(0);
    expect(body.text).toBeUndefined();
    expect(global.fetch.mock.calls.some(([u]) => String(u).endsWith('/api/sim/message'))).toBe(false);

    const transcripts = renderer.root.findAllByProps({ testID: 'voice-transcript' })
      .filter((node) => typeof node.type === 'string' || typeof node.props.children === 'string');
    expect(transcripts.some((node) => node.props.children === body.transcript)).toBe(true);
  });

  it('uses dictated text in the message box as the voice note transcript', async () => {
    const renderer = await startChat();
    const input = renderer.root.findAllByProps({ placeholder: 'Type a message or use speech' })
      .find((node) => typeof node.props.onChangeText === 'function');
    await act(async () => {
      input.props.onChangeText('Pay 300 NGN to +2348000000009');
    });
    await recordVoiceNote(renderer);

    expect(voiceCalls()).toHaveLength(1);
    expect(JSON.parse(voiceCalls()[0][1].body).transcript).toBe('Pay 300 NGN to +2348000000009');
  });
});
