const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createRecipientResolver } = require('../src/whatsapp/recipientResolver');

const STELLAR_ACCOUNT = `G${'A'.repeat(55)}`;
const CONTACT_ACCOUNT = `G${'B'.repeat(55)}`;
const WALLET_ACCOUNT = `G${'C'.repeat(55)}`;
const WALLET_ACCOUNT_2 = `G${'D'.repeat(55)}`;
const user = { id: 'u_1' };
const VALID_PHONE = '+2348012345678';
const VALID_PHONE_2 = '+2348012345679';

const prismaWithAliases = (aliases) => ({
  alias: {
    findUnique: async ({ where }) => aliases[where.userId_alias.alias] ?? null,
  },
});

const wallets = {};
const walletServiceMock = () => ({
  createOrGetWallet: async ({ phoneNumber }) => {
    if (wallets[phoneNumber]) return wallets[phoneNumber];
    if (phoneNumber === VALID_PHONE_2) {
      return { publicKey: WALLET_ACCOUNT_2 };
    }
    return { publicKey: WALLET_ACCOUNT };
  },
});

test('saved contacts win for bare names', async () => {
  const resolve = createRecipientResolver({
    prisma: prismaWithAliases({ mama: { target: CONTACT_ACCOUNT, targetType: 'stellar' } }),
  });
  const result = await resolve(user, 'Mama ');
  assert.deepEqual(result, { destination: CONTACT_ACCOUNT, label: 'mama' });
});

test('unknown bare names pass through raw', async () => {
  const resolve = createRecipientResolver({ prisma: prismaWithAliases({}) });
  const result = await resolve(user, 'ada');
  assert.deepEqual(result, { destination: 'ada', label: 'ada' });
});

test('raw addresses pass through untouched (validation happens downstream)', async () => {
  const resolve = createRecipientResolver({ prisma: prismaWithAliases({}) });
  const result = await resolve(user, STELLAR_ACCOUNT);
  assert.deepEqual(result, { destination: STELLAR_ACCOUNT, label: STELLAR_ACCOUNT });
});

test('phone number for new user creates wallet and returns its address', async () => {
  const resolve = createRecipientResolver({
    prisma: prismaWithAliases({}),
    walletService: walletServiceMock(),
  });
  const result = await resolve(user, VALID_PHONE);
  assert.deepEqual(result, { destination: WALLET_ACCOUNT, label: VALID_PHONE });
});

test('phone number for existing user fetches and returns wallet address', async () => {
  const resolve = createRecipientResolver({
    prisma: prismaWithAliases({}),
    walletService: walletServiceMock(),
  });
  const result = await resolve(user, VALID_PHONE);
  assert.deepEqual(result, { destination: WALLET_ACCOUNT, label: VALID_PHONE });
});

test('saved contact wins precedence over phone-shaped number', async () => {
  const resolve = createRecipientResolver({
    prisma: prismaWithAliases({ [VALID_PHONE]: { target: CONTACT_ACCOUNT, targetType: 'stellar' } }),
    walletService: walletServiceMock(),
  });
  const result = await resolve(user, VALID_PHONE);
  // Should return the saved contact, not create/fetch wallet
  assert.deepEqual(result, { destination: CONTACT_ACCOUNT, label: VALID_PHONE.toLowerCase() });
});

test('equivalent non-canonical phone format (08012345678) resolves to canonical E.164 wallet', async () => {
  const resolve = createRecipientResolver({
    prisma: prismaWithAliases({}),
    walletService: walletServiceMock(),
  });
  const result = await resolve(user, '08012345678');
  assert.deepEqual(result, { destination: WALLET_ACCOUNT, label: VALID_PHONE });
});

test('provision: false performs read-only lookup and does not create a wallet for unknown phone', async () => {
  let createCalled = false;
  const prisma = {
    alias: { findUnique: async () => null },
    user: { findUnique: async () => null },
    wallet: { findFirst: async () => null },
  };
  const resolve = createRecipientResolver({
    prisma,
    walletService: {
      createOrGetWallet: async () => {
        createCalled = true;
        return { publicKey: WALLET_ACCOUNT };
      },
    },
    provision: false,
  });

  const result = await resolve(user, VALID_PHONE);
  assert.equal(createCalled, false);
  assert.deepEqual(result, {
    destination: null,
    recipientPhoneNumber: VALID_PHONE,
    label: VALID_PHONE,
  });
});

test('provision: false returns existing wallet read-only without calling createOrGetWallet', async () => {
  let createCalled = false;
  const prisma = {
    alias: { findUnique: async () => null },
    user: { findUnique: async () => ({ id: 'u_existing' }) },
    wallet: { findFirst: async () => ({ publicKey: WALLET_ACCOUNT_2 }) },
  };
  const resolve = createRecipientResolver({
    prisma,
    walletService: {
      createOrGetWallet: async () => {
        createCalled = true;
        return { publicKey: WALLET_ACCOUNT };
      },
    },
    provision: false,
  });

  const result = await resolve(user, VALID_PHONE_2);
  assert.equal(createCalled, false);
  assert.deepEqual(result, {
    destination: WALLET_ACCOUNT_2,
    recipientPhoneNumber: VALID_PHONE_2,
    label: VALID_PHONE_2,
  });
});

