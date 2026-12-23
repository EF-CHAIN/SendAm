const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const StellarSdk = require('@stellar/stellar-sdk');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/db';

// Only the network-facing pieces are faked: quotes and payment execution.
// Address and phone validation, recipient resolution and the catalog are real.
const injectMock = (relativeFromSrc, exports) => {
  const filename = path.resolve(__dirname, '../src', `${relativeFromSrc}.js`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};
injectMock('pricing/pricing.service', {
  createQuote: async () => ({ id: 'quote_contacts_1', expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString() }),
  isConfiguredCurrency: () => false,
  assertConfiguredCurrency: () => {},
});
injectMock('payment/payment.orchestrator', {
  executePayment: async () => { throw new Error('executePayment must not run in these tests'); },
});

const { processMessage } = require('../src/whatsapp/assistant.service');
const { parseContactCommand, maskTarget } = require('../src/whatsapp/contactCommands');

const PHONE = '+2348000001279';
const MAMA_ADDRESS = StellarSdk.Keypair.random().publicKey();
const OTHER_ADDRESS = StellarSdk.Keypair.random().publicKey();

let user;
let aliases;
let replies;
let db;

const notify = async (_to, text) => { replies.push(text); };
const send = (text) => processMessage(PHONE, 'Ada', text, { notify, prisma: db });
const lastReply = () => replies[replies.length - 1];

const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => row[key] === value);

beforeEach(() => {
  replies = [];
  aliases = [];
  user = {
    id: 'u_contacts',
    phoneNumber: PHONE,
    whatsappName: 'Ada',
    pinHash: 'hashed:1234',
    pendingSend: null,
    locale: 'en',
  };
  db = {
    user: {
      findUnique: async ({ where }) => (where?.phoneNumber && where.phoneNumber !== PHONE ? null : user),
      create: async ({ data }) => Object.assign(user, data),
      update: async ({ data }) => Object.assign(user, data),
      updateMany: async ({ data }) => { Object.assign(user, data); return { count: 1 }; },
    },
    supportCase: { findFirst: async () => null },
    transaction: { findFirst: async () => null, findMany: async () => [] },
    wallet: { findFirst: async () => null },
    alias: {
      findUnique: async ({ where }) => {
        const { userId, alias } = where.userId_alias;
        return aliases.find((a) => a.userId === userId && a.alias === alias) || null;
      },
      findFirst: async ({ where }) => aliases.find((a) => matches(a, where)) || null,
      findMany: async ({ where, take, orderBy }) => {
        let rows = aliases.filter((a) => matches(a, where));
        if (orderBy?.alias === 'asc') rows = [...rows].sort((a, b) => a.alias.localeCompare(b.alias));
        return take ? rows.slice(0, take) : rows;
      },
      count: async ({ where }) => aliases.filter((a) => matches(a, where)).length,
      create: async ({ data }) => {
        if (aliases.some((a) => a.userId === data.userId && a.alias === data.alias)) {
          throw new Error('Unique constraint failed on userId_alias');
        }
        const row = { id: `alias_${aliases.length + 1}`, ...data };
        aliases.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const { userId, alias } = where.userId_alias;
        const row = aliases.find((a) => a.userId === userId && a.alias === alias);
        Object.assign(row, data);
        return row;
      },
      deleteMany: async ({ where }) => {
        const before = aliases.length;
        aliases = aliases.filter((a) => !matches(a, where));
        return { count: before - aliases.length };
      },
    },
  };
});

test('save <name> <phone> canonicalizes the phone and stores a lowercased alias', async () => {
  await send('save Mama 08012345678');

  assert.deepEqual(aliases.map(({ alias, target, targetType }) => ({ alias, target, targetType })), [
    { alias: 'mama', target: '+2348012345678', targetType: 'phone' },
  ]);
  assert.match(lastReply(), /Saved "mama" as \+234\*\*\*\*5678/);
  // The reply never echoes the full number.
  assert.ok(!lastReply().includes('8012345678'));
});

test('save <name> <G-address> stores a Stellar address target', async () => {
  await send(`save aunty bisi ${MAMA_ADDRESS.toLowerCase()}`);

  assert.equal(aliases.length, 1);
  assert.equal(aliases[0].alias, 'aunty bisi');
  assert.equal(aliases[0].target, MAMA_ADDRESS);
  assert.equal(aliases[0].targetType, 'stellar_address');
  assert.ok(lastReply().includes(maskTarget(MAMA_ADDRESS)));
});

test('a phone written with spaces is still one target', async () => {
  await send('save mama +234 801 234 5678');
  assert.equal(aliases[0]?.target, '+2348012345678');
});

test('an invalid target is refused and nothing is stored', async () => {
  await send('save mama GNOTANADDRESS');
  assert.equal(aliases.length, 0);
  assert.match(lastReply(), /"GNOTANADDRESS" is not a valid phone number or Stellar address/);

  await send('save mama');
  assert.equal(aliases.length, 0);
  assert.match(lastReply(), /^Use: save <name> <phone or G-address>/);
});

test('invalid names are refused: reserved words, digits only, too long, symbols', async () => {
  for (const name of ['send', 'balance', '1234', 'a'.repeat(25), 'ma$ma']) {
    replies = [];
    await send(`save ${name} ${MAMA_ADDRESS}`);
    assert.match(lastReply(), /Contact names can use letters, numbers and spaces \(up to 24 characters\)/, name);
  }
  assert.equal(aliases.length, 0);
});

test('saving an existing name asks before overwriting, and "replace" confirms', async () => {
  await send(`save mama ${MAMA_ADDRESS}`);
  await send(`save mama ${OTHER_ADDRESS}`);

  assert.equal(aliases.length, 1);
  assert.equal(aliases[0].target, MAMA_ADDRESS, 'not overwritten without confirmation');
  assert.ok(lastReply().includes(`"mama" is already saved as ${maskTarget(MAMA_ADDRESS)}`));
  assert.ok(lastReply().includes(`save mama ${OTHER_ADDRESS} replace`));

  await send(`save mama ${OTHER_ADDRESS} replace`);
  assert.equal(aliases.length, 1);
  assert.equal(aliases[0].target, OTHER_ADDRESS);
  assert.match(lastReply(), /Saved "mama"/);

  // Saving the same target again is not a conflict.
  replies = [];
  await send(`save mama ${OTHER_ADDRESS}`);
  assert.match(lastReply(), /Saved "mama"/);
});

test('contacts lists at most 10 contacts, sorted, with masked targets', async () => {
  await send('contacts');
  assert.match(lastReply(), /You have no saved contacts yet/);

  for (let i = 0; i < 12; i += 1) {
    aliases.push({
      id: `a${i}`,
      userId: user.id,
      alias: `friend ${String.fromCharCode(108 - i)}`,
      target: `+23480123456${String(i).padStart(2, '0')}`,
      targetType: 'phone',
    });
  }
  await send('contacts');

  const reply = lastReply();
  const lines = reply.split('\n').filter((line) => line.startsWith('- '));
  assert.equal(lines.length, 10);
  assert.equal(lines[0], '- friend a: +234****5611');
  assert.match(reply, /…and 2 more\./);
  assert.ok(!/\+23480123456\d\d/.test(reply), 'no full phone number in the list');
});

test('remove <name> deletes the alias; an unknown name says so', async () => {
  await send(`save mama ${MAMA_ADDRESS}`);
  await send('remove Mama');
  assert.equal(aliases.length, 0);
  assert.equal(lastReply(), 'Removed "mama" from your contacts.');

  await send('remove mama');
  assert.equal(lastReply(), 'You have no saved contact named "mama".');
});

test('send 5 USDC to mama uses the saved alias', async () => {
  await send(`save mama ${MAMA_ADDRESS}`);
  replies = [];

  await send('send 5 USDC to mama');

  assert.equal(user.pendingSend?.destination, MAMA_ADDRESS);
  assert.equal(user.pendingSend?.amount, '5');
  assert.equal(user.pendingSend?.asset, 'USDC');
  assert.ok(lastReply().includes('To: mama'), lastReply());
});

test('a save during the PIN step is not treated as a PIN and keeps the pending send', async () => {
  await send(`save mama ${MAMA_ADDRESS}`);
  await send('send 5 USDC to mama');
  const pending = { ...user.pendingSend };
  assert.ok(pending.destination, 'a send is waiting for its PIN');
  replies = [];

  await send('save papa 08098765432');

  assert.equal(replies.length, 1);
  assert.match(replies[0], /Saved "papa"/);
  assert.ok(!/PIN/i.test(replies[0]));
  assert.deepEqual(user.pendingSend, pending, 'pending send untouched');
  assert.equal(aliases.length, 2);

  // Listing contacts mid-flow is fine too.
  await send('contacts');
  assert.deepEqual(user.pendingSend, pending);
});

test('French and Spanish verbs, replies in the customer locale', async () => {
  user.locale = 'fr';
  await send(`enregistrer maman ${MAMA_ADDRESS}`);
  assert.match(lastReply(), /^"maman" enregistré comme/);
  await send(`enregistrer maman ${OTHER_ADDRESS}`);
  assert.ok(lastReply().includes(`enregistrer maman ${OTHER_ADDRESS} remplacer`));
  await send('supprimer maman');
  assert.equal(lastReply(), '"maman" a été supprimé de vos contacts.');

  user.locale = 'es';
  await send(`guardar mamá ${MAMA_ADDRESS}`);
  assert.equal(aliases[0].alias, 'mamá');
  await send('contactos');
  assert.match(lastReply(), /^Sus contactos guardados:\n- mamá: /);
  await send('eliminar mamá');
  assert.equal(aliases.length, 0);
});

test('parseContactCommand leaves other messages alone', () => {
  for (const text of ['send 5 USDC to mama', 'balance', 'save', 'contacts please', 'hello', '1234']) {
    const parsed = parseContactCommand(text);
    if (text === 'save') assert.deepEqual(parsed, { verb: 'save', kind: 'save', usage: true });
    else assert.equal(parsed, null, text);
  }
});
