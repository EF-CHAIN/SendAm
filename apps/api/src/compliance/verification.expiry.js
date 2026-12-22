'use strict';

/**
 * Verification Expiry & Re-verification Reminder Service (#333)
 * --------------------------------------------------------------
 * Defines verification expiry policy, scans for stale/missing KYC data,
 * and sends WhatsApp reminder messages. All reminder events are logged to
 * the audit trail so compliance teams can review expiry and escalation state.
 *
 * Policy hierarchy (most-to-least aggressive):
 *   EXPIRED  — sanctions screened > SANCTION_EXPIRY_DAYS ago → immediate enforcement
 *   STALE    — KYC approved > KYC_STALE_DAYS ago without re-verification → reminder
 *   MISSING  — KYC tier 0 with no profile started → nudge
 *
 * All intervals are overridable via environment / compliance config.
 */

const prisma = require('../common/prisma');
const logger = require('../utils/logger');
const { writeAuditLog } = require('../common/audit.service');
const config = require('../config/env');

// ── Policy constants ──────────────────────────────────────────────────────

/** Days after last sanctions screening before a profile is considered expired. */
const SANCTION_EXPIRY_DAYS = Number(
  config.compliance?.sanctionExpiryDays ?? 180,
);

/** Days after KYC approval before we send a re-verification reminder. */
const KYC_STALE_DAYS = Number(
  config.compliance?.kycStaleDays ?? 365,
);

/**
 * Days after the STALE reminder before we escalate to enforcement (block
 * new transactions until re-verification is done).
 */
const KYC_ESCALATION_DAYS = Number(
  config.compliance?.kycEscalationDays ?? 30,
);

/** Maximum users processed per sweep to bound DB load. */
const BATCH_SIZE = Number(config.compliance?.expiryBatchSize ?? 200);

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const KYC_RENEWAL_REMINDER_WINDOWS_DAYS = [30, 7];

const EXPIRY_FIELD_NAMES = [
  'kycExpiresAt',
  'kycExpiryAt',
  'kycExpiryDate',
  'kycExpirationDate',
  'idDocumentExpiresAt',
  'idDocumentExpiryDate',
  'documentExpiresAt',
  'documentExpiryDate',
  'identityDocumentExpiresAt',
  'identityDocumentExpiryDate',
  'idExpiresAt',
  'idExpiryDate',
  'verificationExpiresAt',
  'verificationExpiryDate',
  'expiryDate',
  'expiryAt',
  'expiresAt',
  'documentExpiry',
  'idDocumentExpiry',
  'document_expiry',
  'id_document_expiry',
  'id_expiry',
  'kyc_expiry',
];

const parseExpiryDate = (value) => {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const millis = value < 1e12 ? value * 1000 : value;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    let millis = Date.parse(trimmed);
    if (Number.isNaN(millis) && /^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      millis = numeric < 1e12 ? numeric * 1000 : numeric;
    }
    if (Number.isNaN(millis)) return null;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
};

const readMetadata = (profile) => {
  if (!profile || !profile.metadata || typeof profile.metadata !== 'object' || Array.isArray(profile.metadata)) {
    return {};
  }
  return profile.metadata;
};

const resolveKycExpiry = (profile) => {
  if (!profile || typeof profile !== 'object') return null;

  for (const field of EXPIRY_FIELD_NAMES) {
    const parsed = parseExpiryDate(profile[field]);
    if (parsed) return parsed;
  }

  const metadata = readMetadata(profile);
  for (const field of EXPIRY_FIELD_NAMES) {
    const parsed = parseExpiryDate(metadata[field]);
    if (parsed) return parsed;
  }

  for (const nestedKey of ['kyc', 'document', 'idDocument', 'identityDocument']) {
    const nested = metadata[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      for (const field of EXPIRY_FIELD_NAMES) {
        const parsed = parseExpiryDate(nested[field]);
        if (parsed) return parsed;
      }
    }
  }

  return null;
};

const isKycExpired = (profile, now = Date.now()) => {
  const expiry = resolveKycExpiry(profile);
  if (!expiry) return false;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  return expiry.getTime() <= nowMs;
};

const buildReminderWindow = (expiry, now = Date.now()) => {
  if (!expiry) return null;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const msUntilExpiry = expiry.getTime() - nowMs;
  if (msUntilExpiry <= 0) return null;

  let selectedDays = null;
  for (const days of KYC_RENEWAL_REMINDER_WINDOWS_DAYS) {
    if (msUntilExpiry <= days * MS_PER_DAY) {
      selectedDays = days;
    }
  }
  if (selectedDays === null) return null;

  return {
    windowDays: selectedDays,
    windowKey: `${selectedDays}d`,
    reminderType: `renewal_${selectedDays}d`,
    expiresAt: expiry,
    expiresAtIso: expiry.toISOString(),
  };
};

const getKycReminderWindow = (profile, now = Date.now()) => buildReminderWindow(resolveKycExpiry(profile), now);

const resolveDerivedKycExpiry = (profile, now = Date.now()) => {
  if (!profile || typeof profile !== 'object') return null;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const candidates = [];
  const screenedAt = parseExpiryDate(profile.lastScreenedAt);
  if (screenedAt) {
    candidates.push(new Date(screenedAt.getTime() + SANCTION_EXPIRY_DAYS * MS_PER_DAY));
  }
  const updatedAt = parseExpiryDate(profile.updatedAt);
  if (updatedAt) {
    candidates.push(new Date(updatedAt.getTime() + KYC_STALE_DAYS * MS_PER_DAY));
  }
  const futureCandidates = candidates.filter((date) => date.getTime() > nowMs);
  if (futureCandidates.length === 0) return null;
  futureCandidates.sort((a, b) => a.getTime() - b.getTime());
  return futureCandidates[0];
};

const normalizeExpiryIso = (value) => {
  const parsed = parseExpiryDate(value);
  return parsed ? parsed.toISOString() : null;
};

const hasRenewalReminderBeenSent = (profile, windowDays, expiresAtIso) => {
  const metadata = readMetadata(profile);
  const days = Number(windowDays);
  const sentForCurrentExpiry = (storedExpiry) => {
    const normalized = normalizeExpiryIso(storedExpiry);
    if (!normalized) return true;
    return normalized === expiresAtIso;
  };

  for (const mapKey of ['renewalReminders', 'kycRenewalReminders', 'expiryReminders']) {
    const map = metadata[mapKey];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    const entry = map[`${days}d`] ?? map[String(days)] ?? map[`renewal_${days}d`];
    if (entry === undefined || entry === null) continue;
    if (typeof entry === 'object') {
      const storedExpiry = entry.expiresAt ?? entry.expiryDate ?? entry.expiresAtIso ?? entry.expiry;
      if (sentForCurrentExpiry(storedExpiry)) return true;
      continue;
    }
    const parsedEntry = parseExpiryDate(entry);
    if (parsedEntry && !String(entry).endsWith('Z') && parsedEntry.toISOString() !== expiresAtIso) {
      continue;
    }
    return true;
  }

  for (const key of [
    `renewalReminder${days}d`,
    `kycRenewalReminder${days}d`,
    `renewalReminder${days}dSentAt`,
    `kycRenewalReminder${days}dSentAt`,
    `reminder${days}dSentAt`,
  ]) {
    const value = metadata[key];
    if (value === undefined || value === null || value === false) continue;
    if (typeof value === 'object') {
      const storedExpiry = value.expiresAt ?? value.expiryDate ?? value.expiry;
      if (sentForCurrentExpiry(storedExpiry)) return true;
      continue;
    }
    const expiresKey = `${key}ExpiresAt`;
    const storedExpiry = metadata[expiresKey] ?? metadata[`renewalReminder${days}dExpiresAt`];
    if (storedExpiry !== undefined && storedExpiry !== null && !sentForCurrentExpiry(storedExpiry)) continue;
    return true;
  }

  for (const key of [
    `renewalReminder${days}dSent`,
    `kycRenewalReminder${days}dSent`,
    `reminder${days}dSent`,
  ]) {
    if (metadata[key] !== true) continue;
    const storedExpiry = metadata[`${key}ExpiresAt`]
      ?? metadata[`renewalReminder${days}dExpiresAt`]
      ?? metadata[`kycRenewalReminder${days}dExpiresAt`];
    if (storedExpiry !== undefined && storedExpiry !== null && !sentForCurrentExpiry(storedExpiry)) continue;
    return true;
  }

  for (const listKey of ['sentRenewalReminders', 'renewalReminderWindows']) {
    const list = metadata[listKey];
    if (Array.isArray(list) && list.some((item) => String(item) === `${days}d` || Number(item) === days)) {
      return true;
    }
  }

  return false;
};

// ── Expiry classifiers ────────────────────────────────────────────────────

/**
 * Returns `true` if the sanctions screening result is past the expiry window.
 */
const isSanctionExpired = (profile) => {
  if (!profile.lastScreenedAt) return true;
  const age = Date.now() - new Date(profile.lastScreenedAt).getTime();
  return age > SANCTION_EXPIRY_DAYS * MS_PER_DAY;
};

/**
 * Returns `true` if the KYC approval is old enough to warrant a reminder.
 */
const isKycStale = (profile) => {
  if (profile.status !== 'approved') return false;
  if (!profile.updatedAt) return true;
  const age = Date.now() - new Date(profile.updatedAt).getTime();
  return age > KYC_STALE_DAYS * MS_PER_DAY;
};

/**
 * Returns `true` if a stale reminder was sent > KYC_ESCALATION_DAYS ago and
 * the user has still not re-verified (profile is still approved + stale).
 */
const isEscalationDue = (profile) => {
  if (!isKycStale(profile)) return false;
  const lastReminder = profile.metadata?.lastReminderSentAt;
  if (!lastReminder) return false;
  const age = Date.now() - new Date(lastReminder).getTime();
  return age > KYC_ESCALATION_DAYS * MS_PER_DAY;
};

// ── Reminder delivery ─────────────────────────────────────────────────────

/**
 * Build the WhatsApp reminder message body.
 * @param {'stale'|'expired_sanctions'|'missing'|'escalation'} type
 */
const reminderBody = (type) => {
  switch (type) {
    case 'missing':
      return '👋 Hi! Your SendAm account still needs identity verification before you can send money. Reply *VERIFY* to start — it only takes a few minutes.';
    case 'stale':
      return '🔒 Your SendAm identity verification is due for renewal. Please reply *VERIFY* to complete a quick re-check and keep your account active.';
    case 'expired_sanctions':
      return '⚠️ A required compliance check on your account has expired. Please reply *VERIFY* to re-verify and restore full sending access.';
    case 'escalation':
      return '‼️ Your SendAm verification renewal is overdue. New transactions may be restricted until you complete re-verification. Reply *VERIFY* now to resolve this.';
    default:
      return '🔔 Please complete your SendAm identity verification to keep your account active. Reply *VERIFY* to start.';
  }
};

/**
 * Persist a notification record and write an audit log entry for a single
 * reminder so compliance teams can see the full history.
 */
const sendReminder = async ({ user, profile, reminderType }) => {
  const body = reminderBody(reminderType);

  // Persist a Notification row (delivery is handled by existing WhatsApp
  // notification infrastructure when it picks up queued rows).
  await prisma.notification.create({
    data: {
      userId: user.id,
      channel: 'whatsapp',
      type: `verification_reminder.${reminderType}`,
      recipient: user.phoneNumber,
      body,
      status: 'queued',
      referenceType: 'KycProfile',
      referenceId: profile.id,
    },
  });

  // Stamp the profile so the next sweep won't re-send immediately.
  await prisma.kycProfile.update({
    where: { id: profile.id },
    data: {
      metadata: {
        ...(profile.metadata || {}),
        lastReminderSentAt: new Date().toISOString(),
        lastReminderType: reminderType,
      },
    },
  });

  // Audit log — compliance reviewers can query action='verification.reminder.sent'.
  await writeAuditLog({
    actorType: 'system',
    actorId: 'verification-expiry-job',
    action: 'verification.reminder.sent',
    entityType: 'KycProfile',
    entityId: profile.id,
    metadata: {
      reminderType,
      userId: user.id,
      kycStatus: profile.status,
      sanctionsStatus: profile.sanctionsStatus,
      lastScreenedAt: profile.lastScreenedAt?.toISOString?.() ?? null,
      profileUpdatedAt: profile.updatedAt?.toISOString?.() ?? null,
      policyVersion: '2026-08-29',
    },
  });

  logger.info('verification_reminder_sent', {
    userId: user.id,
    profileId: profile.id,
    reminderType,
  });
};

const renewalReminderBody = (windowDays) => (
  windowDays <= 7
    ? '⏰ Your SendAm identity verification expires in 7 days. Reply *VERIFY* now to renew and avoid losing send access.'
    : '📅 Your SendAm identity verification expires in 30 days. Reply *VERIFY* to renew now and keep sending without interruption.'
);

const sendRenewalReminder = async ({ user, profile, renewalWindow }) => {
  const now = new Date();
  const sentAt = now.toISOString();
  const expiresAt = renewalWindow.expiresAtIso;
  const days = renewalWindow.windowDays;
  const reminderType = renewalWindow.reminderType;
  const metadata = {
    ...readMetadata(profile),
    renewalReminders: {
      ...(readMetadata(profile).renewalReminders || {}),
      [`${days}d`]: {
        sentAt,
        expiresAt,
        reminderType,
      },
    },
    [`renewalReminder${days}dSentAt`]: sentAt,
    [`renewalReminder${days}dExpiresAt`]: expiresAt,
    [`renewalReminder${days}dSent`]: true,
    lastReminderSentAt: sentAt,
    lastReminderType: reminderType,
  };

  let created = true;
  try {
    await prisma.notification.create({
      data: {
        userId: user.id,
        channel: 'whatsapp',
        type: `verification_reminder.${reminderType}`,
        recipient: user.phoneNumber,
        body: renewalReminderBody(days),
        status: 'queued',
        referenceType: 'KycProfile',
        referenceId: profile.id,
        idempotencyKey: `verification_expiry:${profile.id}:${days}d:${expiresAt}`,
      },
    });
  } catch (err) {
    if (err?.code === 'P2002' || err?.code === 'UNIQUE_CONSTRAINT') {
      created = false;
    } else {
      throw err;
    }
  }

  await prisma.kycProfile.update({
    where: { id: profile.id },
    data: { metadata },
  });
  profile.metadata = metadata;

  if (created) {
    await writeAuditLog({
      actorType: 'system',
      actorId: 'verification-expiry-job',
      action: 'verification.reminder.sent',
      entityType: 'KycProfile',
      entityId: profile.id,
      metadata: {
        reminderType,
        windowDays: days,
        expiresAt,
        userId: user.id,
        kycStatus: profile.status,
        sanctionsStatus: profile.sanctionsStatus,
        lastScreenedAt: profile.lastScreenedAt?.toISOString?.() ?? null,
        profileUpdatedAt: profile.updatedAt?.toISOString?.() ?? null,
        policyVersion: '2026-12-20',
      },
    });

    logger.info('verification_reminder_sent', {
      userId: user.id,
      profileId: profile.id,
      reminderType,
      windowDays: days,
      expiresAt,
    });
  } else {
    logger.info('verification_reminder_duplicate_skipped', {
      userId: user.id,
      profileId: profile.id,
      reminderType,
      windowDays: days,
      expiresAt,
    });
  }

  return created;
};

const downgradeExpiredKyc = async ({ user, profile, expiryDate }) => {
  const metadata = readMetadata(profile);
  if (
    (metadata.expiryDowngradedAt || metadata.expiredAt)
    && profile.tier === 0
    && user.kycTier === 0
  ) {
    return false;
  }

  const nowIso = new Date().toISOString();
  const uniqueExpiryIso = expiryDate instanceof Date ? expiryDate.toISOString() : parseExpiryDate(expiryDate)?.toISOString() ?? null;
  const updatedMetadata = {
    ...metadata,
    expiredAt: metadata.expiredAt || nowIso,
    expiryDowngradedAt: nowIso,
    expiryReason: 'kyc_document_expired',
    expiredDocumentAt: uniqueExpiryIso,
    previousTier: metadata.previousTier ?? profile.tier ?? user.kycTier ?? 0,
  };

  await prisma.kycProfile.update({
    where: { id: profile.id },
    data: {
      tier: 0,
      metadata: updatedMetadata,
    },
  });

  await prisma.user.update({
    where: { id: user.id },
    data: { kycTier: 0 },
  });

  profile.metadata = updatedMetadata;
  profile.tier = 0;
  user.kycTier = 0;

  await writeAuditLog({
    actorType: 'system',
    actorId: 'verification-expiry-job',
    action: 'verification.expiry.downgraded',
    entityType: 'KycProfile',
    entityId: profile.id,
    metadata: {
      userId: user.id,
      expiryDate: uniqueExpiryIso,
      kycStatus: profile.status,
      previousTier: updatedMetadata.previousTier,
      newTier: 0,
      reason: 'kyc_document_expired',
      policyVersion: '2026-12-20',
    },
  });

  logger.warn('verification_expiry_downgraded', {
    userId: user.id,
    profileId: profile.id,
    expiryDate: uniqueExpiryIso,
    previousTier: updatedMetadata.previousTier,
    newTier: 0,
  });

  return true;
};

// ── Enforcement ───────────────────────────────────────────────────────────

/**
 * Move a profile to 'review' when escalation criteria are met.
 * This blocks new transactions via `enforceTransactionPolicy` (which rejects
 * non-'approved' status) until an operator re-clears the profile.
 */
const escalateToReview = async ({ user, profile }) => {
  await prisma.kycProfile.update({
    where: { id: profile.id },
    data: {
      status: 'review',
      deniedReason: 'Re-verification overdue: compliance escalation (automated)',
      metadata: {
        ...(profile.metadata || {}),
        escalatedAt: new Date().toISOString(),
        escalationReason: 'kyc_stale_reminder_not_actioned',
      },
    },
  });

  await prisma.user.update({
    where: { id: user.id },
    data: { kycTier: 0 },
  });

  await writeAuditLog({
    actorType: 'system',
    actorId: 'verification-expiry-job',
    action: 'verification.escalation.enforced',
    entityType: 'KycProfile',
    entityId: profile.id,
    metadata: {
      userId: user.id,
      reason: 'kyc_stale_reminder_not_actioned',
      previousStatus: profile.status,
      newStatus: 'review',
      escalationDays: KYC_ESCALATION_DAYS,
      policyVersion: '2026-08-29',
    },
  });

  logger.warn('verification_escalation_enforced', {
    userId: user.id,
    profileId: profile.id,
    reason: 'kyc_stale_reminder_not_actioned',
  });
};

// ── Main sweep ────────────────────────────────────────────────────────────

/**
 * Scan KYC profiles and dispatch reminders / enforcement actions.
 *
 * @returns {{ reminders: number, escalations: number, errors: number }}
 */
const runVerificationExpirySweep = async () => {
  let reminders = 0;
  let escalations = 0;
  let errors = 0;
  let expired = 0;

  logger.info('verification_expiry_sweep_started', {
    sanctionExpiryDays: SANCTION_EXPIRY_DAYS,
    kycStaleDays: KYC_STALE_DAYS,
    kycEscalationDays: KYC_ESCALATION_DAYS,
    batchSize: BATCH_SIZE,
  });

  // Fetch profiles needing attention:
  //   - Approved profiles (sanctions may have expired, or KYC is stale)
  //   - not_started profiles (missing verification nudge)
  const profiles = await prisma.kycProfile.findMany({
    where: {
      status: { in: ['approved', 'not_started'] },
    },
    include: {
      user: { select: { id: true, phoneNumber: true, kycTier: true, anonymizedAt: true } },
    },
    orderBy: { updatedAt: 'asc' },
    take: BATCH_SIZE,
  });

  for (const profile of profiles) {
    const user = profile.user;

    // Skip anonymized / deleted users.
    if (!user || user.anonymizedAt) continue;

    try {
      const expiryDate = resolveKycExpiry(profile);
      if (expiryDate && profile.status === 'approved') {
        if (expiryDate.getTime() <= Date.now()) {
          const downgraded = await downgradeExpiredKyc({ user, profile, expiryDate });
          if (downgraded) expired++;
          continue;
        }

        const renewalWindow = getKycReminderWindow(profile);
        if (renewalWindow) {
          if (!hasRenewalReminderBeenSent(profile, renewalWindow.windowDays, renewalWindow.expiresAtIso)) {
            const sent = await sendRenewalReminder({ user, profile, renewalWindow });
            if (sent) reminders++;
          }
        }
        continue;
      } else if (!expiryDate && profile.status === 'approved') {
        const derivedExpiry = resolveDerivedKycExpiry(profile);
        const renewalWindow = buildReminderWindow(derivedExpiry);
        if (renewalWindow) {
          if (!hasRenewalReminderBeenSent(profile, renewalWindow.windowDays, renewalWindow.expiresAtIso)) {
            const sent = await sendRenewalReminder({ user, profile, renewalWindow });
            if (sent) reminders++;
          }
          continue;
        }
      }

      // ── 1. Escalation (highest priority) ───────────────────────────────
      if (isEscalationDue(profile)) {
        await escalateToReview({ user, profile });
        escalations++;
        continue;
      }

      // ── 2. Expired sanctions screening ──────────────────────────────────
      if (profile.status === 'approved' && isSanctionExpired(profile)) {
        await sendReminder({ user, profile, reminderType: 'expired_sanctions' });
        reminders++;
        continue;
      }

      // ── 3. Stale KYC ────────────────────────────────────────────────────
      if (isKycStale(profile)) {
        const alreadyRemindedRecently = (() => {
          const last = profile.metadata?.lastReminderSentAt;
          if (!last) return false;
          // Don't re-send a stale reminder more often than once per 7 days.
          return Date.now() - new Date(last).getTime() < 7 * MS_PER_DAY;
        })();
        if (!alreadyRemindedRecently) {
          await sendReminder({ user, profile, reminderType: 'stale' });
          reminders++;
        }
        continue;
      }

      // ── 4. Missing verification (tier-0 not started) ────────────────────
      if (profile.status === 'not_started' && user.kycTier === 0) {
        const alreadyNudged = (() => {
          const last = profile.metadata?.lastReminderSentAt;
          if (!last) return false;
          return Date.now() - new Date(last).getTime() < 14 * MS_PER_DAY;
        })();
        if (!alreadyNudged) {
          await sendReminder({ user, profile, reminderType: 'missing' });
          reminders++;
        }
      }
    } catch (err) {
      errors++;
      logger.error('verification_expiry_sweep_item_error', {
        profileId: profile.id,
        userId: user?.id,
        error: err.message,
      });
    }
  }

  logger.info('verification_expiry_sweep_complete', { reminders, escalations, errors });
  const result = { reminders, escalations, errors };
  Object.defineProperties(result, {
    expired: { value: expired, enumerable: false },
    downgrades: { value: expired, enumerable: false },
  });
  return result;
};

// ── Admin status query ────────────────────────────────────────────────────

/**
 * Returns expiry and escalation status for a single KYC profile.
 * Used by the admin API to surface expiry state for compliance review.
 */
const getVerificationExpiryStatus = (profile) => {
  const status = {
    isSanctionExpired: isSanctionExpired(profile),
    isKycStale: isKycStale(profile),
    isEscalationDue: isEscalationDue(profile),
    lastReminderSentAt: profile.metadata?.lastReminderSentAt ?? null,
    lastReminderType: profile.metadata?.lastReminderType ?? null,
    escalatedAt: profile.metadata?.escalatedAt ?? null,
    policy: {
      sanctionExpiryDays: SANCTION_EXPIRY_DAYS,
      kycStaleDays: KYC_STALE_DAYS,
      kycEscalationDays: KYC_ESCALATION_DAYS,
    },
  };
  const expiry = resolveKycExpiry(profile);
  const renewalWindow = getKycReminderWindow(profile);
  Object.defineProperties(status, {
    kycExpiresAt: { value: expiry ? expiry.toISOString() : null, enumerable: false },
    isKycExpired: { value: expiry ? isKycExpired(profile) : false, enumerable: false },
    renewalReminderWindow: { value: renewalWindow ? renewalWindow.windowKey : null, enumerable: false },
  });
  return status;
};

module.exports = {
  runVerificationExpirySweep,
  getVerificationExpiryStatus,
  isSanctionExpired,
  isKycStale,
  isEscalationDue,
  isKycExpired,
  resolveKycExpiry,
  getKycExpiryDate: resolveKycExpiry,
  getKycExpiry: resolveKycExpiry,
  getKycReminderWindow,
  getRenewalReminderWindow: getKycReminderWindow,
  hasRenewalReminderBeenSent,
  downgradeExpiredKyc,
  sendRenewalReminder,
  SANCTION_EXPIRY_DAYS,
  KYC_STALE_DAYS,
  KYC_ESCALATION_DAYS,
  KYC_RENEWAL_REMINDER_WINDOWS_DAYS,
  KYC_EXPIRY_REMINDER_DAYS: KYC_RENEWAL_REMINDER_WINDOWS_DAYS,
};
