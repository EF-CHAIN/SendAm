const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createHandoff,
  handoffByRequest,
  handoffUnrecognizedMessage,
  resolveEscalationPriority,
} = require('../src/support/agentHandoff');

function makeMockPrisma(user) {
  const cases = [];
  const comments = [];
  let createCalls = 0;

  const prisma = {
    user: {
      update: async ({ data }) => {
        Object.assign(user, data);
        return user;
      },
    },
    supportCase: {
      findFirst: async ({ where }) =>
        [...cases]
          .reverse()
          .find(
            (c) =>
              c.userId === where.userId &&
              c.category === where.category &&
              c.title === where.title &&
              c.status !== 'closed',
          ) || null,
      create: async ({ data }) => {
        createCalls += 1;
        const created = { id: `case-${createCalls}`, status: 'open', ...data };
        cases.push(created);
        return created;
      },
      update: async ({ where, data }) => {
        const target = cases.find((c) => c.id === where.id);
        Object.assign(target, data);
        return target;
      },
    },
    supportCaseComment: {
      create: async ({ data }) => {
        const entry = { id: `comment-${comments.length + 1}`, ...data };
        comments.push(entry);
        return entry;
      },
    },
  };

  return { prisma, cases, comments, getCreateCalls: () => createCalls };
}

test('three consecutive unrecognized messages create one support case and reset the counter', async () => {
  const user = { id: 'user-1', phoneNumber: '+15555550123', supportUnrecognizedCount: 0 };
  const { prisma } = makeMockPrisma(user);

  assert.equal((await handoffUnrecognizedMessage({ prisma, user })).escalated, false);
  assert.equal((await handoffUnrecognizedMessage({ prisma, user })).escalated, false);
  const result = await handoffUnrecognizedMessage({ prisma, user });

  assert.equal(result.escalated, true);
  assert.equal(result.supportCase.userId, user.id);
  assert.equal(user.supportUnrecognizedCount, 0);
});

test('repeated handoff triggers deduplicate open tickets and append context instead of creating duplicates', async () => {
  const user = { id: 'user-2', phoneNumber: '+2348011112222', supportUnrecognizedCount: 0 };
  const { prisma, cases, comments, getCreateCalls } = makeMockPrisma(user);

  const first = await handoffByRequest({
    prisma,
    user,
    context: 'Initial transfer query #TX-101',
  });
  const second = await handoffByRequest({
    prisma,
    user,
    context: 'Follow-up message while waiting for agent',
  });

  // Trigger another escalation via 3 unrecognized messages while ticket is still open
  await handoffUnrecognizedMessage({ prisma, user });
  await handoffUnrecognizedMessage({ prisma, user });
  const third = await handoffUnrecognizedMessage({
    prisma,
    user,
    context: 'User sent third unrecognized follow-up',
  });

  assert.equal(getCreateCalls(), 1);
  assert.equal(cases.length, 1);
  assert.equal(second.id, first.id);
  assert.equal(third.supportCase.id, first.id);
  assert.equal(comments.length, 3);
  assert.equal(comments[0].actionType, 'escalation');
  assert.equal(comments[1].actionType, 'escalation_context');
  assert.match(comments[1].body, /Follow-up message while waiting for agent/);
  assert.equal(comments[2].actionType, 'escalation_context');
  assert.match(comments[2].body, /third unrecognized follow-up/);
});

test('preserves and upgrades high-priority SLA tagging for frozen-account and stuck-settlement escalations', async () => {
  assert.equal(resolveEscalationPriority({ escalationType: 'frozen_account', priority: 'normal' }), 'high');
  assert.equal(resolveEscalationPriority({ escalationType: 'stuck_settlement', priority: 'low' }), 'high');
  assert.equal(resolveEscalationPriority({ context: 'My settlement is stuck for 2 hours', priority: 'normal' }), 'high');
  assert.equal(resolveEscalationPriority({ context: 'Account frozen after KYC check', priority: 'normal' }), 'high');

  const user = { id: 'user-3', phoneNumber: '+2348099998888', supportUnrecognizedCount: 0 };
  const { prisma, cases, comments } = makeMockPrisma(user);

  // Open an initial normal-priority case, then receive a stuck-settlement escalation
  const initial = await createHandoff({
    prisma,
    user,
    reason: 'General question',
    priority: 'normal',
  });
  assert.equal(initial.priority, 'normal');

  const escalated = await handoffByRequest({
    prisma,
    user,
    escalationType: 'stuck_settlement',
    context: 'SEP-24 payout TX-900 stuck in pending_external',
    priority: 'normal',
  });

  assert.equal(cases.length, 1);
  assert.equal(escalated.id, initial.id);
  assert.equal(escalated.priority, 'high');
  assert.equal(comments.length, 2);
  assert.match(comments[1].body, /\[SLA:stuck_settlement\]/);
});

test('creates a new ticket when the previous support case is already closed', async () => {
  const user = { id: 'user-4', phoneNumber: '+2348012345678', supportUnrecognizedCount: 0 };
  const { prisma, cases } = makeMockPrisma(user);

  const first = await handoffByRequest({ prisma, user, escalationType: 'frozen_account' });
  assert.equal(first.priority, 'high');
  cases[0].status = 'closed';

  const second = await handoffByRequest({ prisma, user, context: 'New issue after closure' });
  assert.equal(cases.length, 2);
  assert.notEqual(second.id, first.id);
});
