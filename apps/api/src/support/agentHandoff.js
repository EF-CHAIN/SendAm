const crypto = require('crypto');
const logger = require('../utils/logger');

const HANDOFF_THRESHOLD = 3;

const HIGH_PRIORITY_ESCALATION_TYPES = new Set([
  'frozen_account',
  'stuck_settlement',
]);

const HIGH_PRIORITY_PATTERNS = [
  /\bfrozen\b[\s\S]{0,20}\baccount\b/i,
  /\baccount\b[\s\S]{0,20}\bfrozen\b/i,
  /frozen[_-]account/i,
  /\bstuck\b[\s\S]{0,20}\bsettlement\b/i,
  /\bsettlement\b[\s\S]{0,20}\bstuck\b/i,
  /stuck[_-]settlement/i,
];

const createCaseNumber = () =>
  `CASE-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

const resolveEscalationPriority = ({ reason = '', context = '', escalationType, priority } = {}) => {
  const normalizedType = typeof escalationType === 'string' ? escalationType.trim().toLowerCase() : '';
  if (HIGH_PRIORITY_ESCALATION_TYPES.has(normalizedType)) {
    return 'high';
  }
  const combined = `${reason} ${context}`;
  if (HIGH_PRIORITY_PATTERNS.some((pattern) => pattern.test(combined))) {
    return 'high';
  }
  return priority || 'high';
};

const formatHandoffBody = ({ reason, context, escalationType }) => {
  const parts = [];
  if (escalationType) {
    parts.push(`[SLA:${String(escalationType).trim().toLowerCase()}]`);
  }
  if (reason) parts.push(String(reason).trim());
  if (context && String(context).trim()) {
    parts.push(`Context: ${String(context).trim()}`);
  }
  return parts.join(' ').trim();
};

const findOpenHandoff = async (prisma, userId) => prisma.supportCase.findFirst({
  where: {
    userId,
    category: 'other',
    title: 'WhatsApp customer support handoff',
    status: { not: 'closed' },
  },
  orderBy: { createdAt: 'desc' },
});

const createHandoff = async ({
  prisma,
  user,
  reason,
  context,
  escalationType,
  priority,
}) => {
  const resolvedPriority = resolveEscalationPriority({ reason, context, escalationType, priority });
  const body = formatHandoffBody({ reason, context, escalationType });
  const existing = await findOpenHandoff(prisma, user.id);

  if (existing) {
    let targetCase = existing;
    if (
      resolvedPriority === 'high' &&
      existing.priority !== 'high' &&
      prisma.supportCase?.update
    ) {
      targetCase = await prisma.supportCase.update({
        where: { id: existing.id },
        data: { priority: 'high' },
      });
    }

    if (prisma.supportCaseComment?.create && body) {
      await prisma.supportCaseComment.create({
        data: {
          caseId: targetCase.id,
          authorType: 'system',
          actionType: 'escalation_context',
          body,
        },
      });
    }

    logger.info('whatsapp_support_handoff_deduplicated', {
      userId: user.id,
      caseId: targetCase.id,
      caseNumber: targetCase.caseNumber,
      priority: targetCase.priority,
    });

    return targetCase;
  }

  const supportCase = await prisma.supportCase.create({
    data: {
      caseNumber: createCaseNumber(),
      userId: user.id,
      category: 'other',
      title: 'WhatsApp customer support handoff',
      description: body,
      priority: resolvedPriority,
    },
  });

  if (prisma.supportCaseComment?.create) {
    await prisma.supportCaseComment.create({
      data: {
        caseId: supportCase.id,
        authorType: 'system',
        actionType: 'escalation',
        body,
      },
    });
  }
  return supportCase;
};

const handoffUnrecognizedMessage = async ({ prisma, user, context, escalationType, priority }) => {
  const count = (Number(user.supportUnrecognizedCount) || 0) + 1;
  await prisma.user.update({
    where: { id: user.id },
    data: { supportUnrecognizedCount: count },
  });

  if (count < HANDOFF_THRESHOLD) return { escalated: false, count };

  const supportCase = await createHandoff({
    prisma,
    user,
    reason: `Automated WhatsApp assistant could not understand three consecutive messages. Contact: ${user.phoneNumber}.`,
    context,
    escalationType,
    priority,
  });
  await prisma.user.update({
    where: { id: user.id },
    data: { supportUnrecognizedCount: 0 },
  });
  logger.info('whatsapp_support_handoff_created', {
    userId: user.id,
    caseId: supportCase.id,
    caseNumber: supportCase.caseNumber,
  });
  return { escalated: true, supportCase };
};

const handoffByRequest = async ({ prisma, user, context, escalationType, priority }) => {
  const supportCase = await createHandoff({
    prisma,
    user,
    reason: `Customer requested human support via WhatsApp. Contact: ${user.phoneNumber}.`,
    context,
    escalationType,
    priority,
  });
  await prisma.user.update({
    where: { id: user.id },
    data: { supportUnrecognizedCount: 0 },
  });
  return supportCase;
};

const resetUnrecognizedCount = async ({ prisma, user }) => {
  if (!Number(user.supportUnrecognizedCount)) return;
  await prisma.user.update({
    where: { id: user.id },
    data: { supportUnrecognizedCount: 0 },
  });
};

module.exports = {
  HANDOFF_THRESHOLD,
  HIGH_PRIORITY_ESCALATION_TYPES,
  resolveEscalationPriority,
  findOpenHandoff,
  createHandoff,
  handoffUnrecognizedMessage,
  handoffByRequest,
  resetUnrecognizedCount,
};
