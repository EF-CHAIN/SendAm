'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const prismaPath = require.resolve('../src/common/prisma');
const eventServicePath = require.resolve('../src/common/event.service');

function loadWithMockPrisma(findManyImpl) {
  delete require.cache[eventServicePath];
  require.cache[prismaPath] = {
    id: prismaPath,
    filename: prismaPath,
    loaded: true,
    exports: {
      workflowEvent: {
        findMany: findManyImpl,
      },
    },
  };
  return require('../src/common/event.service');
}

test('queryEvents passes aggregateId filter when provided', async () => {
  let capturedArgs = null;
  const { queryEvents } = loadWithMockPrisma(async (args) => {
    capturedArgs = args;
    return [
      { id: 'evt-1', aggregateType: 'Transaction', aggregateId: 'tx-123', eventType: 'payment.initiated' },
    ];
  });

  const result = await queryEvents({ aggregateType: 'Transaction', aggregateId: 'tx-123', limit: 10 });
  assert.deepEqual(capturedArgs.where, { aggregateType: 'Transaction', aggregateId: 'tx-123' });
  assert.equal(result.items.length, 1);
  assert.equal(result.nextCursor, null);
});

test('queryEvents omits aggregateId from where clause when absent', async () => {
  let capturedArgs = null;
  const { queryEvents } = loadWithMockPrisma(async (args) => {
    capturedArgs = args;
    return [];
  });

  await queryEvents({ aggregateType: 'Transaction' });
  assert.deepEqual(capturedArgs.where, { aggregateType: 'Transaction' });
  assert.equal(Object.hasOwn(capturedArgs.where, 'aggregateId'), false);
});
