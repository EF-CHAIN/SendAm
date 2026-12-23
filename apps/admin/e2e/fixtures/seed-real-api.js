/**
 * Minimal deterministic fixture script for E2E_REAL_API=1 Playwright tests.
 * Uses Prisma directly into a throwaway database; does not depend on seed.js.
 */
import { createRequire } from 'node:module';

// The admin app is an ES module; Prisma and its Postgres adapter belong to the API.
const require = createRequire(new URL('../../../api/package.json', import.meta.url));
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

async function main() {
  const user1 = await prisma.user.upsert({
    where: { phoneNumber: '+2348000001001' },
    update: {},
    create: {
      phoneNumber: '+2348000001001',
      whatsappName: 'E2E Alice',
      locale: 'en',
      kycTier: 1,
      riskScore: 5,
    },
  });

  const user2 = await prisma.user.upsert({
    where: { phoneNumber: '+2348000001002' },
    update: {},
    create: {
      phoneNumber: '+2348000001002',
      whatsappName: 'E2E Bob',
      locale: 'en',
      kycTier: 0,
      riskScore: 10,
    },
  });

  await prisma.wallet.upsert({
    where: { userId_chain_network: { userId: user1.id, chain: 'stellar', network: 'testnet' } },
    update: {},
    create: {
      userId: user1.id,
      chain: 'stellar',
      network: 'testnet',
      publicKey: 'GE2EALICE11111111111111111111111111111111111111111111111',
      encryptedSecretKey: 'e2e-placeholder-encrypted-key-alice',
      funded: true,
      fundingState: 'succeeded',
      trustlineState: 'succeeded',
    },
  });

  await prisma.wallet.upsert({
    where: { userId_chain_network: { userId: user2.id, chain: 'stellar', network: 'testnet' } },
    update: {},
    create: {
      userId: user2.id,
      chain: 'stellar',
      network: 'testnet',
      publicKey: 'GE2EBOB2222222222222222222222222222222222222222222222222',
      encryptedSecretKey: 'e2e-placeholder-encrypted-key-bob',
      funded: false,
      fundingState: 'pending',
      trustlineState: 'pending',
    },
  });

  await prisma.transaction.upsert({
    where: { id: 'e2e-tx-1' },
    update: {},
    create: {
      id: 'e2e-tx-1',
      userId: user1.id,
      type: 'transfer',
      amount: '50.00',
      asset: 'USDC',
      fiatCurrency: 'NGN',
      rail: 'stellar',
      status: 'success',
      destination: 'GE2EBOB2222222222222222222222222222222222222222222222222',
      recipientPhoneNumber: '+2348000001002',
    },
  });

  await prisma.transaction.upsert({
    where: { id: 'e2e-tx-2' },
    update: {},
    create: {
      id: 'e2e-tx-2',
      userId: user2.id,
      type: 'deposit',
      amount: '12.50',
      asset: 'XLM',
      rail: 'stellar',
      status: 'pending',
      destination: 'GE2EBOB2222222222222222222222222222222222222222222222222',
    },
  });

  await prisma.kycProfile.upsert({
    where: { userId: user1.id },
    update: {},
    create: {
      userId: user1.id,
      provider: 'smileid',
      status: 'pending',
      tier: 0,
      riskScore: 5,
    },
  });

  console.log('Seeded E2E real-API fixture: 2 users, 2 wallets, 2 transactions, 1 KYC profile.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
