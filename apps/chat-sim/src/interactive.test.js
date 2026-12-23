import { parseListMessage, parseQuickReplies } from './MessageList';

describe('chat-sim interactive payload parsing', () => {
  it('parses WhatsApp interactive list payloads returned by /api/sim', () => {
    const message = {
      sender: 'bot',
      text: 'Pick a contact',
      interactive: {
        type: 'list',
        body: { text: 'Which contact?' },
        action: {
          button: 'Choose',
          sections: [
            {
              rows: [
                { id: 'contact:tok:1', title: 'Alice', description: '...1234' },
                { id: 'contact:tok:2', title: 'Bob', description: '...5678' },
              ],
            },
          ],
        },
      },
    };

    const parsed = parseListMessage(message);
    expect(parsed).not.toBeNull();
    expect(parsed.buttonLabel).toBe('Choose');
    expect(parsed.sections[0].rows[0]).toMatchObject({
      id: 'contact:tok:1',
      title: 'Alice',
    });
  });

  it('parses WhatsApp interactive button payloads using reply.id as payload and reply.title as label', () => {
    const message = {
      sender: 'bot',
      text: 'Which currency?',
      interactive: {
        type: 'button',
        body: { text: 'Which currency?' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'disambiguate:USD', title: '50 USD ($)' } },
            { type: 'reply', reply: { id: 'disambiguate:NGN', title: '50,000 NGN' } },
          ],
        },
      },
    };

    const replies = parseQuickReplies(message);
    expect(replies).toEqual([
      { id: 'disambiguate:USD', label: '50 USD ($)', payload: 'disambiguate:USD' },
      { id: 'disambiguate:NGN', label: '50,000 NGN', payload: 'disambiguate:NGN' },
    ]);
  });
});
