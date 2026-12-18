const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/db';

const { processMessage } = require('../src/whatsapp/assistant.service');

test('lang command with code updates locale and replies with language name in that language', async () => {
  const phone = '+2348000000001';
  let userState = {
    id: 'u_lang_1',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'en',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_1', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: lang fr
  await processMessage(phone, 'TestUser', 'lang fr', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Langue mise \u00e0 jour en Fran\u00e7ais.');
  assert.equal(userState.locale, 'fr');

  // Reset
  replies.length = 0;
  userState.locale = 'en';

  // Test: lang en
  await processMessage(phone, 'TestUser', 'lang en', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Language updated to English.');
  assert.equal(userState.locale, 'en');

  // Reset
  replies.length = 0;
  userState.locale = 'en';

  // Test: lang es
  await processMessage(phone, 'TestUser', 'lang es', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Idioma actualizado a Espa\u00f1ol.');
  assert.equal(userState.locale, 'es');
});

test('lang command with language name (english) updates locale and replies with language name', async () => {
  const phone = '+2348000000002';
  let userState = {
    id: 'u_lang_2',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'en',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_2', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: lang english
  await processMessage(phone, 'TestUser', 'lang english', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Language updated to English.');
  assert.equal(userState.locale, 'en');
});

test('lang command with french language names updates locale', async () => {
  const phone = '+2348000000003';
  let userState = {
    id: 'u_lang_3',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'en',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_3', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: lang french
  await processMessage(phone, 'TestUser', 'lang french', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Langue mise \u00e0 jour en Fran\u00e7ais.');
  assert.equal(userState.locale, 'fr');

  // Reset
  replies.length = 0;
  userState.locale = 'en';

  // Test: lang français
  await processMessage(phone, 'TestUser', 'lang fran\u00e7ais', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Langue mise \u00e0 jour en Fran\u00e7ais.');
  assert.equal(userState.locale, 'fr');

  // Reset
  replies.length = 0;
  userState.locale = 'en';

  // Test: lang francais
  await processMessage(phone, 'TestUser', 'lang francais', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Langue mise \u00e0 jour en Fran\u00e7ais.');
  assert.equal(userState.locale, 'fr');
});

test('lang command with spanish language names updates locale', async () => {
  const phone = '+2348000000004';
  let userState = {
    id: 'u_lang_4',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'en',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_4', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: lang spanish
  await processMessage(phone, 'TestUser', 'lang spanish', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Idioma actualizado a Espa\u00f1ol.');
  assert.equal(userState.locale, 'es');

  // Reset
  replies.length = 0;
  userState.locale = 'en';

  // Test: lang español
  await processMessage(phone, 'TestUser', 'lang espa\u00f1ol', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Idioma actualizado a Espa\u00f1ol.');
  assert.equal(userState.locale, 'es');

  // Reset
  replies.length = 0;
  userState.locale = 'en';

  // Test: lang espanol
  await processMessage(phone, 'TestUser', 'lang espanol', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Idioma actualizado a Espa\u00f1ol.');
  assert.equal(userState.locale, 'es');
});

test('language command alias works', async () => {
  const phone = '+2348000000005';
  let userState = {
    id: 'u_lang_5',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'en',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_5', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: language french
  await processMessage(phone, 'TestUser', 'language french', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Langue mise \u00e0 jour en Fran\u00e7ais.');
  assert.equal(userState.locale, 'fr');
});

test('langue command alias works', async () => {
  const phone = '+2348000000006';
  let userState = {
    id: 'u_lang_6',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'en',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_6', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: langue français
  await processMessage(phone, 'TestUser', 'langue fran\u00e7ais', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Langue mise \u00e0 jour en Fran\u00e7ais.');
  assert.equal(userState.locale, 'fr');
});

test('idioma command alias works', async () => {
  const phone = '+2348000000007';
  let userState = {
    id: 'u_lang_7',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'en',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_7', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: idioma español
  await processMessage(phone, 'TestUser', 'idioma espa\u00f1ol', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.equal(replies[0], 'Idioma actualizado a Espa\u00f1ol.');
  assert.equal(userState.locale, 'es');
});

test('unsupported language keeps current locale and replies with supported languages list', async () => {
  const phone = '+2348000000008';
  let userState = {
    id: 'u_lang_8',
    phoneNumber: phone,
    whatsappName: 'TestUser',
    pendingSend: null,
    locale: 'fr',
  };

  const fakeDb = {
    user: {
      findUnique: async () => userState,
      create: async ({ data }) => { userState = { id: 'u_lang_8', ...data }; return userState; },
      update: async ({ data }) => { Object.assign(userState, data); return userState; },
    },
    supportCase: { findFirst: async () => null },
  };

  const replies = [];
  const notify = async (to, text) => { replies.push(text); };

  // Test: lang de (unsupported) - should keep fr locale and reply in French
  await processMessage(phone, 'TestUser', 'lang de', { notify, prisma: fakeDb });
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Langue non prise en charge\. Langues prises en charge : English, Fran\u00e7ais, Espa\u00f1ol\./);
  assert.equal(userState.locale, 'fr'); // unchanged
});

test('lang command ignores Object.prototype property names', async () => {
  for (const input of ['lang constructor', 'lang toString']) {
    const phone = '+2348000000009';
    let userState = {
      id: 'u_lang_proto',
      phoneNumber: phone,
      whatsappName: 'TestUser',
      pendingSend: null,
      locale: 'fr',
    };

    let localeUpdates = 0;
    const fakeDb = {
      user: {
        findUnique: async () => userState,
        create: async ({ data }) => { userState = { id: 'u_lang_proto', ...data }; return userState; },
        update: async ({ data }) => {
          if (Object.prototype.hasOwnProperty.call(data, 'locale')) localeUpdates += 1;
          Object.assign(userState, data);
          return userState;
        },
      },
      supportCase: { findFirst: async () => null },
    };

    const replies = [];
    const notify = async (to, text) => { replies.push(text); };

    await processMessage(phone, 'TestUser', input, { notify, prisma: fakeDb });
    assert.equal(replies.length, 1);
    assert.equal(localeUpdates, 0);
    assert.equal(userState.locale, 'fr');
    assert.match(replies[0], /Langue non prise en charge\. Langues prises en charge : English, Fran\u00e7ais, Espa\u00f1ol\./);
  }
});