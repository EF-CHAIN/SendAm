import {
  PRESET_PERSONAS,
  getPersonaByPhone,
  switchPersonaThread,
} from './api';

describe('Conversation Persona Switcher (#1187)', () => {
  it('provides preset sender, registered recipient, and unregistered recipient identities', () => {
    expect(PRESET_PERSONAS).toHaveLength(3);
    expect(getPersonaByPhone('+2348000000001')?.id).toBe('sender');
    expect(getPersonaByPhone('+2348000000003')?.registered).toBe(false);
    expect(getPersonaByPhone('+19999999999')).toBeNull();
  });

  it('preserves isolated message history and disabledReplies per persona across switches', () => {
    const senderPhone = PRESET_PERSONAS[0].phoneNumber;
    const unregPhone = PRESET_PERSONAS[2].phoneNumber;

    const senderMsgs = [
      { id: 'm1', sender: 'user', text: 'Send 20 USD to +2348000000003' },
      { id: 'm2', sender: 'bot', text: 'Confirm transfer?' },
    ];
    const senderDisabled = { m2: true };

    // Switch Sender -> Unregistered Recipient
    const toUnreg = switchPersonaThread({
      activePhone: senderPhone,
      targetPhone: unregPhone,
      currentMessages: senderMsgs,
      currentDisabledReplies: senderDisabled,
      threadsByPhone: {},
    });

    expect(toUnreg.switched).toBe(true);
    expect(toUnreg.activePhone).toBe(unregPhone);
    expect(toUnreg.messages).toEqual([]);
    expect(toUnreg.disabledReplies).toEqual({});

    // Unregistered recipient receives claim alert and replies
    const unregMsgs = [
      { id: 'u1', sender: 'bot', text: 'You received 20 USD! Reply CLAIM to receive.' },
      { id: 'u2', sender: 'user', text: 'CLAIM' },
    ];

    // Switch back to Sender: Sender's exact history & disabledReplies are restored
    const backToSender = switchPersonaThread({
      activePhone: unregPhone,
      targetPhone: senderPhone,
      currentMessages: unregMsgs,
      currentDisabledReplies: { u1: true },
      threadsByPhone: toUnreg.threadsByPhone,
    });

    expect(backToSender.switched).toBe(true);
    expect(backToSender.activePhone).toBe(senderPhone);
    expect(backToSender.messages).toEqual(senderMsgs);
    expect(backToSender.disabledReplies).toEqual(senderDisabled);

    // Switch back to Unregistered Recipient: Unregistered thread is preserved intact
    const backToUnreg = switchPersonaThread({
      activePhone: senderPhone,
      targetPhone: unregPhone,
      currentMessages: backToSender.messages,
      currentDisabledReplies: backToSender.disabledReplies,
      threadsByPhone: backToSender.threadsByPhone,
    });

    expect(backToUnreg.messages).toEqual(unregMsgs);
    expect(backToUnreg.disabledReplies).toEqual({ u1: true });
  });

  it('treats switching to the already active persona as a no-op', () => {
    const senderPhone = PRESET_PERSONAS[0].phoneNumber;
    const msgs = [{ id: 'm1', sender: 'user', text: 'hi' }];
    const res = switchPersonaThread({
      activePhone: senderPhone,
      targetPhone: senderPhone,
      currentMessages: msgs,
      currentDisabledReplies: {},
      threadsByPhone: {},
    });
    expect(res.switched).toBe(false);
    expect(res.messages).toEqual(msgs);
  });
});
