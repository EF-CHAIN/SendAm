const logger = require('../utils/logger');
const { t } = require('../i18n/messages');
const { formatAmountByLocale, formatDateByLocale, getTimeZoneForPhone } = require('../i18n/formatters');

// Atomic claim of a user's pendingSend. Two WhatsApp messages carrying a
// valid PIN can be processed concurrently (webhook dedup is per message id,
// and both are different messages) — without an atomic claim BOTH would
// pass the guard and execute the payment twice. updateMany's WHERE clause
// makes the database the referee: exactly one caller sees count === 1.
//
// prisma and Prisma are injected (not required here) so this stays
// unit-testable offline — common/prisma throws at require-time without
// DATABASE_URL.
//
// Prisma Json-null semantics: the filter uses Prisma.AnyNull (matches both
// SQL NULL and JSON null, robust to either having been written historically)
// while the write uses Prisma.DbNull (plain SQL NULL).
const claimPendingSend = async ({ prisma, Prisma, userId }) => {
  if (prisma.user?.updateMany) {
    const result = await prisma.user.updateMany({
      where: {
        id: userId,
        NOT: { pendingSend: { equals: Prisma.AnyNull } },
      },
      data: { pendingSend: Prisma.DbNull },
    });
    return result.count === 1;
  }
  if (prisma.user?.update) {
    await prisma.user.update({
      where: { id: userId },
      data: { pendingSend: null },
    });
    return true;
  }
  return false;
};

// ---- Unclaimed transfers (#1120) --------------------------------------------
//
// A transfer held for a recipient who has not joined yet has a
// Transaction.claimExpiresAt. The recipient is reminded 24h before that, and
// the sender is told once the money has been returned. Rows without
// claimExpiresAt (every direct payment) are never touched.
//
// Whatever holds the funds must set claimExpiresAt when it takes them,
// claimedAt when they are claimed, and, when it refunds an expired claim, move
// the row to 'reversed' with metadata.reversalReason = CLAIM_EXPIRED_REASON.

const REMINDER_LEAD_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const SWEEP_BATCH_SIZE = 100;
const CLAIM_EXPIRED_REASON = 'claim_expired';

const formatDeadline = (expiresAt, phoneNumber, locale) => formatDateByLocale(expiresAt, locale, {
  timeZone: getTimeZoneForPhone(phoneNumber),
  timeZoneName: 'short',
});

const buildClaimReminder = (transaction, locale = 'en') => t('claim_reminder', {
  amount: formatAmountByLocale(transaction.amount, transaction.asset, locale),
  deadline: formatDeadline(transaction.claimExpiresAt, transaction.recipientPhoneNumber, locale),
}, locale);

const buildClaimRefundNotice = (transaction, senderPhoneNumber, locale = 'en') => t('claim_refunded', {
  amount: formatAmountByLocale(transaction.amount, transaction.asset, locale),
  recipient: String(transaction.recipientPhoneNumber || '').slice(-4),
  deadline: formatDeadline(transaction.claimExpiresAt, senderPhoneNumber, locale),
}, locale);

// Sends one message per matching row. The flag is written before sending, and
// only while the row still matches, so concurrent workers send it once and a
// claim that lands in between stops the reminder. It is not cleared if sending
// throws: the message may have gone out, and sendTextMessage already retries
// temporary failures. `prepare` runs first, so a failed lookup does not use it up.
const notifyOnce = async ({ prisma, notify, where, flag, now, include, prepare }) => {
  const rows = await prisma.transaction.findMany({
    where: { ...where, [flag]: null },
    include,
    orderBy: { claimExpiresAt: 'asc' },
    take: SWEEP_BATCH_SIZE,
  });
  let sent = 0;
  for (const row of rows) {
    try {
      const message = await prepare(row);
      const { count } = await prisma.transaction.updateMany({
        where: { ...where, id: row.id, [flag]: null },
        data: { [flag]: now },
      });
      if (count !== 1) continue;
      await notify(...message);
      sent += 1;
    } catch (error) {
      logger.error('claim_notification_failed', { transactionId: row.id, flag, message: error.message });
    }
  }
  return sent;
};

/** Reminds recipients whose claim expires within the next 24 hours. */
const sendClaimReminders = ({ prisma, notify, now = new Date() }) => notifyOnce({
  prisma,
  notify,
  now,
  flag: 'claimReminderSentAt',
  where: {
    claimExpiresAt: { gt: now, lte: new Date(now.getTime() + REMINDER_LEAD_MS) },
    claimedAt: null,
    recipientPhoneNumber: { not: null },
    status: { in: ['pending', 'success'] },
  },
  prepare: async (transaction) => {
    const phoneNumber = transaction.recipientPhoneNumber;
    const recipient = await prisma.user.findUnique({
      where: { phoneNumber },
      select: { id: true, locale: true },
    });
    return [phoneNumber, buildClaimReminder(transaction, recipient?.locale || 'en'), {
      notification: {
        userId: recipient?.id || null,
        type: 'claim_reminder',
        referenceType: 'transaction',
        referenceId: transaction.id,
      },
    }];
  },
});

/** Tells senders that an unclaimed transfer expired and was returned to them. */
const sendClaimRefundNotices = ({ prisma, notify, now = new Date() }) => notifyOnce({
  prisma,
  notify,
  now,
  flag: 'claimRefundNoticeSentAt',
  where: {
    claimExpiresAt: { lte: now },
    claimedAt: null,
    status: 'reversed',
    metadata: { path: ['reversalReason'], equals: CLAIM_EXPIRED_REASON },
  },
  include: { user: { select: { phoneNumber: true, locale: true } } },
  prepare: async (transaction) => {
    const { phoneNumber, locale } = transaction.user;
    return [phoneNumber, buildClaimRefundNotice(transaction, phoneNumber, locale || 'en'), {
      notification: {
        userId: transaction.userId,
        type: 'claim_refunded',
        referenceType: 'transaction',
        referenceId: transaction.id,
      },
    }];
  },
});

const startClaimNotificationScheduler = ({ prisma, notify, intervalMs = DEFAULT_SWEEP_INTERVAL_MS }) => {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // Independent, so one failing query does not hold back the other.
      for (const sweep of [sendClaimReminders, sendClaimRefundNotices]) {
        try {
          await sweep({ prisma, notify });
        } catch (error) {
          logger.error('claim_notification_sweep_failed', { sweep: sweep.name, message: error.message });
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  logger.info('claim_notification_scheduler_started', { intervalMs });
  return { tick, stop: () => clearInterval(timer) };
};

module.exports = {
  CLAIM_EXPIRED_REASON,
  REMINDER_LEAD_MS,
  claimPendingSend,
  buildClaimReminder,
  buildClaimRefundNotice,
  sendClaimReminders,
  sendClaimRefundNotices,
  startClaimNotificationScheduler,
};
