'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config/env');
const { sendDisambiguationPrompt } = require('../src/whatsapp/disambiguation');

test('sendDisambiguationPrompt passes interactive button payload to notify outside Meta mode', async (t) => {
  const prevTransport = config.messageTransport;
  config.messageTransport = 'sim';
  t.after(() => {
    config.messageTransport = prevTransport;
  });

  const captured = [];
  const fakeDb = {
    user: {
      update: async () => ({}),
    },
  };
  const fakeNotify = async (phone, text, options) => {
    captured.push({ phone, text, options });
  };

  await sendDisambiguationPrompt({
    phoneNumber: '+2348000000001',
    user: { id: 'u1', locale: 'en' },
    ambiguousIntent: { isAmbiguous: true, amount: '50', recipient: 'Alice' },
    notify: fakeNotify,
    db: fakeDb,
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].phone, '+2348000000001');
  assert.ok(captured[0].text.length > 0);
  const interactive = captured[0].options?.interactive;
  assert.equal(interactive?.type, 'button');
  assert.ok(Array.isArray(interactive?.action?.buttons));
  assert.equal(interactive.action.buttons.length, 3);
  assert.equal(interactive.action.buttons[0].reply.id, 'disambiguate:USD');
  assert.equal(interactive.action.buttons[1].reply.id, 'disambiguate:NGN');
  assert.equal(interactive.action.buttons[2].reply.id, 'disambiguate:GHS');
});
