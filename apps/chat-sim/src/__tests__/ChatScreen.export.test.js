import {
  formatTranscriptText,
  formatTranscriptJson,
  sanitizeTranscriptText,
  triggerDownload,
  DEMO_SCENARIOS,
  buildScenarioMessages,
} from '../ChatScreen';

describe('ChatScreen export transcript and scenario replay', () => {
  const sampleMessages = [
    {
      id: 'u-1',
      sender: 'user',
      text: 'balance',
      timestamp: '2026-10-18T20:00:00.000Z',
    },
    {
      id: 'b-1',
      sender: 'bot',
      text: 'Your SendAm balances: 50 XLM',
      timestamp: '2026-10-18T20:00:01.000Z',
    },
  ];

  it('formats transcript to structured plain text', () => {
    const text = formatTranscriptText(sampleMessages, '+2348000000001');
    expect(text).toContain('=== SendAm Chat Transcript ===');
    expect(text).toContain('Phone Number: +2348000000001');
    expect(text).toContain('Total Messages: 2');
    expect(text).toContain('[2026-10-18T20:00:00.000Z] [User]: balance');
    expect(text).toContain('[2026-10-18T20:00:01.000Z] [SendAm]: Your SendAm balances: 50 XLM');
  });

  it('formats transcript to structured sanitized json', () => {
    const jsonStr = formatTranscriptJson(sampleMessages, '+2348000000001');
    const parsed = JSON.parse(jsonStr);
    expect(parsed.schemaVersion).toBe('1.0');
    expect(parsed.sanitized).toBe(true);
    expect(parsed.phoneNumber).toBe('+2348000000001');
    expect(parsed.messageCount).toBe(2);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[0].text).toBe('balance');
    expect(parsed.messages[0].sender).toBe('user');
    expect(parsed.messages[1].sender).toBe('bot');
  });

  it('redacts standalone and inline PIN digits before exporting transcripts', () => {
    expect(sanitizeTranscriptText('1234')).toBe('[REDACTED PIN]');
    expect(sanitizeTranscriptText('  456789  ')).toBe('[REDACTED PIN]');
    expect(sanitizeTranscriptText('My PIN is 4321')).toBe('My PIN is [REDACTED PIN]');
    expect(sanitizeTranscriptText('pin: 987654')).toBe('pin: [REDACTED PIN]');
    // Non-PIN numbers such as amounts and phone numbers remain intact
    expect(sanitizeTranscriptText('Send 5000 NGN to +2348000000002')).toBe(
      'Send 5000 NGN to +2348000000002',
    );

    const sensitiveMessages = [
      { id: '1', sender: 'user', text: 'Send 10 USDC to +2348000000002', timestamp: '2026-10-18T20:00:00.000Z' },
      { id: '2', sender: 'user', text: '1234', timestamp: '2026-10-18T20:00:01.000Z' },
      { id: '3', sender: 'user', text: 'Confirm with PIN: 567890', timestamp: '2026-10-18T20:00:02.000Z' },
    ];

    const jsonStr = formatTranscriptJson(sensitiveMessages, '+2348000000001');
    expect(jsonStr).not.toContain('1234');
    expect(jsonStr).not.toContain('567890');
    const parsed = JSON.parse(jsonStr);
    expect(parsed.messages[1].text).toBe('[REDACTED PIN]');
    expect(parsed.messages[2].text).toBe('Confirm with PIN: [REDACTED PIN]');

    const textStr = formatTranscriptText(sensitiveMessages, '+2348000000001');
    expect(textStr).not.toContain('1234');
    expect(textStr).not.toContain('567890');
  });

  it('provides 3 preset demo scenarios and builds replayable messages', () => {
    expect(DEMO_SCENARIOS).toHaveLength(3);
    const ids = DEMO_SCENARIOS.map((s) => s.id);
    expect(ids).toEqual(['happy-path-send', 'wrong-pin-lockout', 'low-balance']);

    const happyMessages = buildScenarioMessages('happy-path-send', 1700000000000);
    expect(happyMessages.length).toBeGreaterThanOrEqual(4);
    expect(happyMessages[0].scenarioId).toBe('happy-path-send');
    expect(happyMessages[0].isScenarioReplay).toBe(true);

    // Exporting a replayed scenario redacts its PIN step
    const exportedJson = formatTranscriptJson(happyMessages, '+2348000000001');
    expect(exportedJson).not.toContain('"1234"');
    expect(exportedJson).toContain('[REDACTED PIN]');

    const lockoutMessages = buildScenarioMessages('wrong-pin-lockout', 1700000000000);
    const exportedLockout = formatTranscriptJson(lockoutMessages, '+2348000000001');
    expect(exportedLockout).not.toContain('"0000"');
    expect(exportedLockout).not.toContain('"9999"');
    expect(exportedLockout).not.toContain('"1111"');

    const lowBalanceMessages = buildScenarioMessages('low-balance', 1700000000000);
    expect(lowBalanceMessages).toHaveLength(2);
    expect(lowBalanceMessages[1].text).toContain('Insufficient balance');

    // Unknown scenario returns empty array safely
    expect(buildScenarioMessages('non-existent')).toEqual([]);
  });

  it('safely handles environments without DOM for triggerDownload', () => {
    const result = triggerDownload('hello', 'test.txt', 'text/plain');
    expect(typeof result).toBe('boolean');
  });
});
