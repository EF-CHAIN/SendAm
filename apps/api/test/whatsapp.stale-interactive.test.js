'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);

const { processMessage } = require('../src/whatsapp/assistant.service');
const { t } = require('../src/i18n/messages');

function createHarness(locale = 'en') {
  const replies = [];
  let supportCaseCreated = 0;
  const user = {
    id: 'user-stale-1',
    phoneNumber: '+2348012345678',
    whatsappName: 'Ada',
    locale,
    pendingSend: null,
    supportUnrecognizedCount: 0,
  };

  const prisma = {
    user: {
      findUnique: async () => user,
      create: async ({ data }) => Object.assign(user, data),
      update: async ({ data }) => {
        if (typeof data.supportUnrecognizedCount === 'number') {
          user.supportUnrecognizedCount = data.supportUnrecognizedCount;
        } else if (data.supportUnrecognizedCount?.increment) {
          user.supportUnrecognizedCount += data.supportUnrecognizedCount.increment;
        }
        if ('lastCustomerInteractionAt' in data) {
          user.lastCustomerInteractionAt = data.lastCustomerInteractionAt;
        }
        return user;
      },
    },
    supportCase: {
      findFirst: async () => null,
      create: async () => {
        supportCaseCreated += 1;
        return { caseNumber: `CASE-${supportCaseCreated}` };
      },
    },
  };

  const notify = async (_to, message) => {
    replies.push(message);
  };

  return {
    user,
    replies,
    get supportCaseCreated() {
      return supportCaseCreated;
    },
    options: { prisma, notify },
  };
}

test('stale interactive button and list taps receive request_expired once and do not increment supportUnrecognizedCount', async () => {
  const harness = createHarness('en');
  const staleIds = [
    'confirm_payment',
    'cancel_payment',
    'disambiguate:USDC',
    'contact:deadbeef1234567890abcdef:1',
  ];

  for (const id of staleIds) {
    const before = harness.replies.length;
    await processMessage(harness.user.phoneNumber, 'Ada', id, harness.options);
    assert.equal(harness.replies.length, before + 1, `expected exactly one reply for ${id}`);
    assert.equal(harness.replies.at(-1), t('request_expired', {}, 'en'));
    assert.equal(harness.user.supportUnrecognizedCount, 0);
    assert.equal(harness.supportCaseCreated, 0);
  }
});

test('stale interactive taps respect user locale (fr and es)', async () => {
  for (const locale of ['fr', 'es']) {
    const harness = createHarness(locale);
    await processMessage(harness.user.phoneNumber, 'Ada', 'cancel_payment', harness.options);
    assert.equal(harness.replies.length, 1);
    assert.equal(harness.replies[0], t('request_expired', {}, locale));
    assert.equal(harness.user.supportUnrecognizedCount, 0);
  }
});
