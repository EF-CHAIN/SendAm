const { Prisma } = require('@prisma/client');
const crypto = require('crypto');
const walletService = require('../wallet/wallet.service');
const { validateAddress } = require('../wallet/stellar.adapter');
const { executePayment } = require('../payment/payment.orchestrator');
const { sendTextMessage, sendInteractiveMessage } = require('../services/whatsapp.service');
const { claimPendingSend } = require('./pendingClaim');
const { createRecipientResolver, findExistingWalletByPhone } = require('./recipientResolver');
const { createQuote, isConfiguredCurrency, assertConfiguredCurrency } = require('../pricing/pricing.service');
const defaultPrisma = require('../common/prisma');
const { canonicalizePhoneNumber, isValidPhoneNumber, getRecipientDisplayCurrency } = require('../utils/validators');
const { parseConsentCommand, applyConsentKeyword, isMessageAllowed } = require('../compliance/consent.service');
const { t, SUPPORTED_LOCALES } = require('../i18n/messages');
const { formatAmountByLocale, formatDateByLocale, getTimeZoneForPhone } = require('../i18n/formatters');
const { handleRecurringMessage } = require('../payment/recurringPayments');
const { buildStandardReceipt, describeTransaction, formatChannelReceiptMessage } = require('../services/receipt.service');
const {
  findOpenHandoff,
  handoffUnrecognizedMessage,
  handoffByRequest,
  resetUnrecognizedCount,
} = require('../support/agentHandoff');

const { matchContacts } = require('../services/contactMatcher');
const { sendMetaMessage } = require('../services/whatsappMedia');
const { parseVoiceReceiptCommand, sendVoiceReceipt } = require('../voice/voiceReceipt');
const { parseRegionalIntent } = require('../voice/intentParser');
const {
  processPinVerification,
  generateEphemeralPinToken,
  getWebPinEntryUrl,
} = require('./pinFlow');
const { isCancelReply, isConfirmReply, looksLikePin } = require('./replyWords');
const {
  detectAmbiguousIntent,
  sendDisambiguationPrompt,
  handleDisambiguationReply,
} = require('./disambiguation');
const {
  LIMITS,
  buildCorridorSelectionMenu,
  buildPaymentConfirmationButtons,
  buildQuickReplyButtons,
} = require('./interactivePayloads');
const { FAILURE_KEYS, paymentFailureKey } = require('./paymentFailure');
const { captureException } = require('../observability/errors');
const config = require('../config/env');
const logger = require('../utils/logger');
const conversationFsm = require('./conversationFsm');
const { handleContactCommand } = require('./contactCommands');

// Hand PDF rendering to the background worker (#1014). Never blocks or fails
// the reply: the text receipt has already been sent.
const queuePdfReceipt = (transactionId) => {
  if (!config.receipts?.bucket) return;
  try {
    const { enqueueReceiptGeneration } = require('../jobs/generateReceipt.job');
    Promise.resolve(enqueueReceiptGeneration(transactionId)).catch((error) => {
      logger.warn('receipt_pdf_enqueue_failed', { transactionId, message: error.message });
    });
  } catch (error) {
    logger.warn('receipt_pdf_enqueue_failed', { transactionId, message: error.message });
  }
};

const PENDING_SEND_TTL_MS = 10 * 60 * 1000;
const NATIVE_ASSET = 'XLM';
const CORRIDORS = ['NGN:GHS', 'NGN:KES', 'NGN:USDC', 'USD:NGN', 'GHS:NGN'];

const buildLocalizedCorridorMenu = (locale) => buildCorridorSelectionMenu({
  corridors: CORRIDORS.map((pair) => {
    const key = `corridor_${pair.replace(':', '_').toLowerCase()}`;
    return {
      id: `corridor:${pair}`,
      title: t(`${key}_title`, {}, locale),
      description: t(`${key}_description`, {}, locale),
    };
  }),
  bodyText: t('corridor_menu_body', {}, locale),
  buttonText: t('corridor_menu_button', {}, locale),
  sectionTitle: t('corridor_menu_section', {}, locale),
  footer: t('corridor_menu_footer', {}, locale),
});

const formatMemo = ({ memo, memoType }, locale) => t('memo_line', { type: memoType || 'text', memo }, locale);

const quoteExpiryMs = (quoteExpiresAt) => {
  const ms = quoteExpiresAt ? new Date(quoteExpiresAt).getTime() : NaN;
  return Number.isNaN(ms) ? Infinity : ms;
};

// A pending send must not outlive its quote: executePayment rejects expired ones.
const pendingSendExpiry = (now, quoteExpiresAt) =>
  new Date(Math.min(now.getTime() + PENDING_SEND_TTL_MS, quoteExpiryMs(quoteExpiresAt)));

const isTargetCurrencyConfigured = (currency) => {
  if (!currency) return false;
  if (typeof isConfiguredCurrency === 'function') return isConfiguredCurrency(currency);
  if (typeof assertConfiguredCurrency === 'function') {
    try {
      assertConfiguredCurrency(currency);
      return true;
    } catch {
      return false;
    }
  }
  return true;
};

const formatQuoteValidityDuration = (expiresAt, now, locale) => {
  const expiresMs = new Date(expiresAt).getTime();
  if (Number.isNaN(expiresMs)) return null;
  const seconds = Math.max(1, Math.round((expiresMs - now.getTime()) / 1000));
  if (seconds >= 60) return t('duration_minutes', { count: Math.floor(seconds / 60) }, locale);
  return t('duration_seconds', { count: seconds }, locale);
};

// Time of day only, with the zone shown because it is inferred from the phone number.
const formatQuoteExpiryTime = (expiresAt, phoneNumber, locale) => formatDateByLocale(expiresAt, locale, {
  year: undefined,
  month: undefined,
  day: undefined,
  timeZone: getTimeZoneForPhone(phoneNumber),
  timeZoneName: 'short',
});

const buildConfirmationQuoteLines = ({
  phoneNumber,
  asset,
  quoteFee,
  quoteExpiresAt,
  targetCurrency,
  targetAmount,
  rate,
  quoteFirm,
  now = new Date(),
  locale = 'en',
}) => {
  const lines = [];
  if (quoteFee) {
    lines.push(t('payment_fee', { amount: formatAmountByLocale(quoteFee, asset, locale) }, locale));
  }
  if (targetCurrency && targetCurrency !== asset && targetAmount != null && rate != null) {
    const recipientKey = quoteFirm ? 'payment_recipient_gets_firm' : 'payment_recipient_gets_estimate';
    lines.push(t(recipientKey, {
      amount: formatAmountByLocale(String(targetAmount), targetCurrency, locale),
    }, locale));
    lines.push(t('payment_rate', {
      sourceCurrency: asset,
      rate: String(rate),
      targetCurrency,
    }, locale));
  }
  if (quoteExpiresAt) {
    const duration = formatQuoteValidityDuration(quoteExpiresAt, now, locale);
    if (duration) {
      lines.push(t('payment_quote_valid_for', {
        duration,
        time: formatQuoteExpiryTime(quoteExpiresAt, phoneNumber, locale),
      }, locale));
    }
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
};

const resolveUser = async (phoneNumber, whatsappName, db = defaultPrisma) => {
  const canonicalPhone = canonicalizePhoneNumber(phoneNumber);
  const now = new Date();
  let user = await db.user.findUnique({ where: { phoneNumber: canonicalPhone } });
  if (!user) {
    user = await db.user.create({
      data: {
        phoneNumber: canonicalPhone,
        whatsappName,
        lastCustomerInteractionAt: now,
      },
    });
  } else {
    const existingPending = user.pendingSend;
    const updateData = { lastCustomerInteractionAt: now };
    if (whatsappName && user.whatsappName !== whatsappName) {
      updateData.whatsappName = whatsappName;
    }
    user = await db.user.update({
      where: { id: user.id },
      data: updateData,
    });
    if (existingPending && !user.pendingSend) {
      user.pendingSend = existingPending;
    }
  }
  return user;
};

const parsePaymentIntent = (text) => {
  const normalized = String(text || '').trim();
  const memoMatch = normalized.match(/(?:\bwith\s+memo\b|\bmemo\b)(?::|\s+)?(?:(text|id|hash|return):)?\s*([^\s]+)/i);
  let memo;
  let memoType;
  let textWithoutMemo = normalized;
  if (memoMatch) {
    memoType = memoMatch[1] ? memoMatch[1].toLowerCase() : 'text';
    memo = memoMatch[2];
    textWithoutMemo = normalized.replace(memoMatch[0], '').trim();
  }

  const sendMatch = textWithoutMemo.match(
    /(?:send|pay|transfer)\s+([\d.]+)\s*((?!to\b)[a-zA-Z]{2,5})?\s+(?:to\s+)?(.+)/i
  );
  if (!sendMatch) {
    const regional = parseRegionalIntent(normalized);
    if (regional && regional.action === 'SEND') {
      return {
        amount: String(regional.amount),
        asset: regional.currency || NATIVE_ASSET,
        recipient: regional.recipient,
        ...(regional.memo ? { memo: regional.memo, memoType: regional.memoType || 'text' } : (memo ? { memo, memoType } : {})),
      };
    }
    return null;
  }
  return {
    amount: sendMatch[1],
    asset: sendMatch[2] ? sendMatch[2].toUpperCase() : NATIVE_ASSET,
    recipient: sendMatch[3].trim(),
    ...(memo ? { memo, memoType } : {}),
  };
};

// Sends a confirmation prompt with reply buttons over Meta, or as plain text
// in sim mode, for other channels, and when the interactive send fails. The
// prompt always works by typing too, so the buttons are only a shortcut.
const sendConfirmationPrompt = async ({ phoneNumber, user, text, notify, db, locale, withConfirm = false }) => {
  if (notify === sendTextMessage && config.messageTransport === 'meta'
    // The builders cut long bodies; a payment prompt must arrive whole.
    && text.length <= LIMITS.BODY_TEXT_MAX_LENGTH) {
    try {
      const cancelTitle = t('button_cancel', {}, locale);
      const payload = withConfirm
        ? buildPaymentConfirmationButtons({
          bodyText: text, confirmTitle: t('button_confirm', {}, locale), cancelTitle, footer: null,
        })
        : buildQuickReplyButtons(text, [{ id: 'cancel_payment', title: cancelTitle }]);
      const result = await sendInteractiveMessage(phoneNumber, payload, {
        prisma: db,
        // No referenceType: that would opt in to delivery retries, which
        // resend the recorded "[Interactive: button]" body as text.
        notification: { userId: user.id, type: 'payment_confirmation' },
      });
      if (result?.outcome === 'accepted') return;
      logger.warn('whatsapp_confirmation_buttons_failed', { outcome: result?.outcome });
    } catch (error) {
      logger.warn('whatsapp_confirmation_buttons_failed', { message: error.message });
    }
  }
  await notify(phoneNumber, text);
};

const requestConfirmation = async ({ phoneNumber, user, intent, notify, selectedContact, db = defaultPrisma }) => {
  const resolveRecipient = createRecipientResolver({ prisma: db, walletService, provision: false });
  const alias = !selectedContact && db.alias?.findUnique
    ? await db.alias.findUnique({
      where: { userId_alias: { userId: user.id, alias: String(intent.recipient).toLowerCase() } },
    })
    : null;
  const phoneCandidate = selectedContact?.target || alias?.target || intent.recipient;
  const recipientPhoneNumber = isValidPhoneNumber(phoneCandidate)
    ? canonicalizePhoneNumber(phoneCandidate)
    : undefined;
  let recipient;
  if (selectedContact) {
    const { label, target } = selectedContact;
    if (validateAddress(target)) {
      recipient = { destination: target, label };
    } else {
      const canonicalPhone = canonicalizePhoneNumber(target);
      const existing = await findExistingWalletByPhone({ prisma: db, phoneNumber: canonicalPhone });
      recipient = {
        destination: existing?.publicKey || null,
        recipientPhoneNumber: canonicalPhone,
        label,
      };
    }
  } else {
    recipient = await resolveRecipient(user, intent.recipient);
  }
  const locale = user.locale || 'en';

  if (!selectedContact && recipient.destination === intent.recipient && !validateAddress(recipient.destination)) {
    const [aliases, contacts] = await Promise.all([
      db.alias.findMany?.({ where: { userId: user.id }, select: { alias: true, target: true } }) || [],
      db.contact?.findMany({ where: { ownerId: user.id, displayName: { not: null } },
        select: { displayName: true, phoneNumber: true } }) || [],
    ]);
    const namedContacts = [
      ...aliases.map(({ alias, target }) => ({ label: alias, target })),
      ...contacts.map(({ displayName, phoneNumber }) => ({ label: displayName, target: phoneNumber })),
    ].filter(({ target }) => validateAddress(target) || isValidPhoneNumber(target));
    const candidates = matchContacts(intent.recipient, namedContacts);
    if (candidates.length) {
      const token = crypto.randomBytes(12).toString('hex');
      await db.user.update({
        where: { id: user.id },
        data: { pendingSend: {
          step: 'AWAITING_CONTACT', token, intent, candidates,
          expiresAt: new Date(Date.now() + PENDING_SEND_TTL_MS).toISOString(),
        } },
      });
      if (candidates.length === 1) {
        await notify(phoneNumber, t('contact_confirm_single', { label: candidates[0].label }, locale));
        return;
      }
      const contactPicker = {
        type: 'list',
        body: { text: t('contact_pick_question', {}, locale) },
        action: {
          button: t('contact_pick_button', {}, locale),
          sections: [{ rows: candidates.map(({ label, target }, i) => ({
            id: `contact:${token}:${i + 1}`,
            title: Array.from(label).slice(0, 24).join(''),
            description: t('contact_pick_destination', { suffix: target.slice(-4) }, locale),
          })) }],
        },
      };
      const choices = candidates.map(({ label, target }, i) => t('contact_pick_choice', {
        index: i + 1, label, suffix: target.slice(-4),
      }, locale));
      const fallbackText = [t('contact_pick_prompt', {}, locale), ...choices].join('\n');
      if (notify === sendTextMessage && config.messageTransport === 'meta') {
        try {
          await sendMetaMessage(phoneNumber, 'interactive', contactPicker, AbortSignal.timeout(3000));
          return;
        } catch {
          logger.warn('whatsapp_contact_picker_failed');
          await notify(phoneNumber, fallbackText);
          return;
        }
      }
      await notify(phoneNumber, fallbackText, { interactive: contactPicker });
      return;
    }
  }

  const resolvedPhone = recipient.recipientPhoneNumber || recipientPhoneNumber;
  if (recipient.destination) {
    if (!validateAddress(String(recipient.destination).trim())) {
      await notify(
        phoneNumber,
        t('invalid_destination', { label: recipient.label }, locale)
      );
      return;
    }
  } else if (!resolvedPhone) {
    await notify(
      phoneNumber,
      t('invalid_destination', { label: recipient.label }, locale)
    );
    return;
  }

  const lookupTarget = recipient.destination || resolvedPhone;
  const hasFindFirst = Boolean(db.transaction?.findFirst && db.alias?.findFirst);

  const previousTx = db.transaction?.findFirst
    ? await db.transaction.findFirst({
        where: recipient.destination
          ? { userId: user.id, destination: recipient.destination, status: 'success' }
          : { userId: user.id, recipientPhoneNumber: resolvedPhone, status: 'success' },
      }).catch(() => null)
    : (db.transaction?.findMany ? (await db.transaction.findMany({
        where: recipient.destination
          ? { userId: user.id, destination: recipient.destination, status: 'success' }
          : { userId: user.id, recipientPhoneNumber: resolvedPhone, status: 'success' },
      }).catch(() => []))[0] : null);

  const isSavedContact = db.alias?.findFirst
    ? await db.alias.findFirst({
        where: {
          userId: user.id,
          target: lookupTarget,
        },
      }).catch(() => null)
    : (db.alias?.findUnique ? await db.alias.findUnique({
        where: { userId_alias: { userId: user.id, alias: String(lookupTarget).toLowerCase() } },
      }).catch(() => null) : null);

  const isFirstTime = !previousTx;
  const isHighRisk = hasFindFirst ? (isFirstTime && !isSavedContact) : false;

  const addressStr = String(lookupTarget).trim();
  const fingerprint = `SDA-FP-${crypto.createHash('sha256').update(addressStr).digest('hex').slice(0, 8).toUpperCase()}`;

  const now = new Date();
  const stateId = `ps_${now.getTime()}_${crypto.randomBytes(4).toString('hex')}`;
  const step = isHighRisk ? 'AWAITING_HIGH_RISK_CONFIRMATION' : 'AWAITING_PIN';

  const rawDisplayCurrency = recipientPhoneNumber && !validateAddress(String(phoneCandidate || '').trim())
    ? getRecipientDisplayCurrency(recipientPhoneNumber)
    : null;
  const quoteTargetCurrency = (
    rawDisplayCurrency
    && rawDisplayCurrency !== intent.asset
    && isTargetCurrencyConfigured(rawDisplayCurrency)
  ) ? rawDisplayCurrency : intent.asset;
  const quoteTxOpt = db?.quote?.create ? { tx: db } : {};

  let quote = null;
  if (quoteTargetCurrency !== intent.asset) {
    quote = await createQuote({
      userId: user.id,
      sourceCurrency: intent.asset,
      targetCurrency: quoteTargetCurrency,
      sourceAmount: intent.amount,
      route: 'stellar',
      provider: 'stellar',
      ...quoteTxOpt,
    }).catch((err) => {
      logger.warn('whatsapp_local_currency_quote_failed', {
        sourceCurrency: intent.asset,
        targetCurrency: quoteTargetCurrency,
        message: err?.message,
      });
      return null;
    });
  }
  if (!quote) {
    quote = await createQuote({
      userId: user.id,
      sourceCurrency: intent.asset,
      targetCurrency: intent.asset,
      sourceAmount: intent.amount,
      route: 'stellar',
      provider: 'stellar',
      ...quoteTxOpt,
    }).catch(() => null);
  }

  const hasDisplayQuote = Boolean(
    quote
    && quote.targetCurrency
    && quote.targetCurrency !== intent.asset
    && quote.targetAmount != null
    && quote.rate != null,
  );
  const quoteFirm = Boolean(quote && (quote.metadata?.firm === true || quote.provider === 'sep38'));

  const webPinToken = generateEphemeralPinToken({ userId: user.id, stateId });
  const webPinUrl = getWebPinEntryUrl(webPinToken);

  const pendingSend = {
    version: 1,
    stateId,
    step,
    amount: intent.amount,
    asset: intent.asset,
    quoteId: quote?.id,
    quoteExpiresAt: quote?.expiresAt && new Date(quote.expiresAt).toISOString(),
    quoteFee: quote?.fee,
    ...(hasDisplayQuote ? {
      targetCurrency: quote.targetCurrency,
      targetAmount: String(quote.targetAmount),
      rate: String(quote.rate),
      quoteFirm,
    } : {}),
    destination: recipient.destination || null,
    alias: recipient.label,
    memo: intent.memo,
    memoType: intent.memoType,
    routeType: 'domestic',
    recipientPhoneNumber: resolvedPhone,
    requestedAt: now.toISOString(),
    expiresAt: pendingSendExpiry(now, quote?.expiresAt).toISOString(),
    isHighRisk,
    highRiskConfirmed: false,
    fingerprint,
    webPinToken,
    webPinUrl,
  };

  await db.user.update({
    where: { id: user.id },
    data: { pendingSend },
  });

  await conversationFsm.saveSession(phoneNumber, {
    state: isHighRisk ? conversationFsm.STATES.AWAITING_CONFIRMATION : conversationFsm.STATES.AWAITING_PIN,
    context: pendingSend,
  }).catch(() => null);

  if (isHighRisk) {
    const warnMsg = t('high_risk_warning', { fingerprint }, locale);
    await sendConfirmationPrompt({
      phoneNumber, user, text: warnMsg, notify, db, locale, withConfirm: true,
    });
  } else {
    const formattedAmount = formatAmountByLocale(intent.amount, intent.asset, locale);
    const memoLine = intent.memo ? `\n${formatMemo(intent, locale)}` : '';
    const quoteLine = buildConfirmationQuoteLines({
      phoneNumber,
      asset: intent.asset,
      quoteFee: quote?.fee,
      quoteExpiresAt: pendingSend.quoteExpiresAt,
      targetCurrency: pendingSend.targetCurrency,
      targetAmount: pendingSend.targetAmount,
      rate: pendingSend.rate,
      quoteFirm: pendingSend.quoteFirm,
      now,
      locale,
    });
    const confirmMsg = t('payment_confirm', {
      amount: formattedAmount,
      asset: intent.asset,
      label: recipient.label,
      memoLine,
      quoteLine,
    }, locale);
    await sendConfirmationPrompt({ phoneNumber, user, text: confirmMsg, notify, db, locale });
  }
};

// Never rethrows the payment error: the pending send is already claimed, so a
// job retry could not pay again and would only see a stray PIN (#1267).
const replyPaymentFailed = async ({ phoneNumber, user, error, transactionId, notify, locale }) => {
  const messageKey = paymentFailureKey(error);
  const reference = transactionId.slice(0, 8).toUpperCase();
  const details = {
    transactionId,
    reference,
    userId: user.id,
    messageKey,
    code: error?.code,
    message: error?.message,
  };
  if (messageKey === FAILURE_KEYS.GENERIC) {
    logger.error('whatsapp_payment_failed_unexpected', details);
    captureException(error, { source: 'whatsapp_payment', transactionId }).catch(() => null);
  } else {
    logger.warn('whatsapp_payment_failed', details);
  }
  // The session still holds the claimed send; left in place, the customer's
  // next message would be checked as a PIN.
  await conversationFsm.clearSession(phoneNumber).catch(() => null);
  await notify(phoneNumber, t(messageKey, { reference }, locale));
};

// pendingSend.alias is a contact name, or the phone number or address the
// customer typed. Only a name is shown as is; the receipt masks the others.
const contactName = (label) =>
  (label && !isValidPhoneNumber(label) && !validateAddress(label) ? label : undefined);

const handlePendingPin = async ({ phoneNumber, user, text, notify, db = defaultPrisma, source }) => {
  // Steps that legitimately have no destination yet (#980 disambiguation and
  // recipient prompts, contact pick). Anything else without a destination
  // falls back to the FSM session (#975).
  const explicitStep = ['AWAITING_CONTACT', 'AWAITING_DISAMBIGUATION', 'AWAITING_RECIPIENT']
    .includes(user.pendingSend?.step);
  // A phone-number recipient has no destination until after the PIN, when the
  // wallet is provisioned.
  if (!user.pendingSend?.destination && !user.pendingSend?.recipientPhoneNumber && !explicitStep) {
    const fsmSession = await conversationFsm.getSession(phoneNumber).catch(() => null);
    if (fsmSession && fsmSession.context && fsmSession.context.destination) {
      user.pendingSend = fsmSession.context;
    } else {
      return false;
    }
  }

  const locale = user.locale || 'en';
  const pendingState = user.pendingSend;
  const lowered = String(text).trim().toLowerCase();
  if (lowered.startsWith('contact:') && pendingState.step !== 'AWAITING_CONTACT') return true;

  if (isCancelReply(text)) {
    await db.user.update({ where: { id: user.id }, data: { pendingSend: Prisma.DbNull } });
    await conversationFsm.clearSession(phoneNumber).catch(() => null);
    await notify(phoneNumber, t('payment_cancelled', {}, locale));
    return true;
  }

  const ttlExpireTime = pendingState.expiresAt
    ? new Date(pendingState.expiresAt).getTime()
    : new Date(pendingState.requestedAt).getTime() + PENDING_SEND_TTL_MS;

  // Also checked against the quote for sends stored before expiresAt was capped.
  if (Date.now() >= Math.min(ttlExpireTime, quoteExpiryMs(pendingState.quoteExpiresAt))) {
    await db.user.update({ where: { id: user.id }, data: { pendingSend: Prisma.DbNull } });
    // Not archived for resuming: the restored send would still be expired, and
    // the resume prompt would swallow the customer's next "send" message.
    await conversationFsm.clearSession(phoneNumber).catch(() => null);
    await notify(phoneNumber, t('payment_expired', {}, locale));
    return true;
  }

  if (pendingState.step === 'AWAITING_DISAMBIGUATION') {
    return handleDisambiguationReply({
      phoneNumber,
      user,
      text,
      notify,
      db,
      requestConfirmation,
    });
  }

  if (pendingState.step === 'AWAITING_RECIPIENT') {
    const recipient = String(text).trim();
    const intent = {
      amount: pendingState.amount,
      asset: pendingState.asset,
      recipient,
    };
    await db.user.update({ where: { id: user.id }, data: { pendingSend: Prisma.DbNull } });
    await requestConfirmation({ phoneNumber, user, intent, notify, db });
    return true;
  }

  if (pendingState.step === 'AWAITING_CONTACT') {
    const { candidates, token, intent } = pendingState;
    let index = 0;
    if (candidates.length === 1 && isConfirmReply(text)) index = 1;
    if (candidates.length > 1 && /^([1-9]|10)$/.test(lowered)) index = Number(lowered);
    if (lowered.startsWith(`contact:${token}:`)) index = Number(lowered.split(':')[2]);
    const selectedContact = Number.isInteger(index) && candidates[index - 1];
    if (!selectedContact) {
      await notify(phoneNumber, t('contact_pick_invalid', {}, locale));
      return true;
    }
    await db.user.update({ where: { id: user.id }, data: { pendingSend: Prisma.DbNull } });
    await requestConfirmation({ phoneNumber, user, intent, selectedContact, notify, db });
    return true;
  }

  const isHighRiskStep = pendingState.step === 'AWAITING_HIGH_RISK_CONFIRMATION' || (pendingState.isHighRisk && !pendingState.highRiskConfirmed);

  if (isHighRiskStep) {
    if (isConfirmReply(text, ['confirm'])) {
      const now = new Date();
      const updatedPending = {
        ...pendingState,
        step: 'AWAITING_PIN',
        highRiskConfirmed: true,
        requestedAt: now.toISOString(),
        expiresAt: pendingSendExpiry(now, pendingState.quoteExpiresAt).toISOString(),
      };
      await db.user.update({
        where: { id: user.id },
        data: { pendingSend: updatedPending },
      });

      const memoLine = updatedPending.memo ? `${formatMemo(updatedPending, locale)}\n` : '';
      const quoteLine = buildConfirmationQuoteLines({
        phoneNumber,
        asset: updatedPending.asset,
        quoteFee: updatedPending.quoteFee,
        quoteExpiresAt: updatedPending.quoteExpiresAt,
        targetCurrency: updatedPending.targetCurrency,
        targetAmount: updatedPending.targetAmount,
        rate: updatedPending.rate,
        quoteFirm: updatedPending.quoteFirm,
        now,
        locale,
      });
      const confirmMsg = t('payment_confirm_high_risk', {
        amount: updatedPending.amount,
        asset: updatedPending.asset,
        fingerprint: updatedPending.fingerprint,
        memoLine,
        quoteLine,
      }, locale);
      await sendConfirmationPrompt({ phoneNumber, user, text: confirmMsg, notify, db, locale });
      return true;
    } else {
      await notify(phoneNumber, t('invalid_high_risk_reply', {}, locale));
      return true;
    }
  }

  // A second tap on the high-risk Confirm button is not a PIN attempt.
  if (lowered === 'confirm_payment') {
    await notify(phoneNumber, t('payment_pin_needed', {}, locale));
    return true;
  }

  // A voice note never verifies a PIN: saying it aloud is not a safe way to enter it.
  if (source === 'voice') {
    await notify(phoneNumber, t('pin_voice_not_accepted', {}, locale));
    return true;
  }

  // Only a 4-6 digit reply is a PIN attempt. "balance", a question or a stale
  // button tap gets a hint and never counts toward the lockout.
  if (!looksLikePin(text)) {
    await notify(phoneNumber, t('pin_reply_hint', {}, locale));
    return true;
  }

  const pinVerification = await processPinVerification({
    prisma: db,
    user,
    rawPin: String(text).trim(),
    notify,
    phoneNumber,
  });

  if (!pinVerification.ok) {
    if (pinVerification.locked && pinVerification.message) {
      await notify(phoneNumber, pinVerification.message);
    } else {
      await notify(phoneNumber, t('pin_failed', {}, locale));
    }
    return true;
  }

  const pending = user.pendingSend;
  if (!(await claimPendingSend({ prisma: db, Prisma, userId: user.id }))) {
    await notify(phoneNumber, t('already_processed', {}, locale));
    return true;
  }

  let destination = pending.destination;
  if (!destination && pending.recipientPhoneNumber) {
    try {
      const wallet = await walletService.createOrGetWallet({
        phoneNumber: pending.recipientPhoneNumber,
      });
      destination = wallet?.publicKey;
      if (!destination) {
        throw new Error('Provisioned wallet did not return a publicKey');
      }
    } catch (error) {
      logger.warn('recipient_wallet_provisioning_failed', {
        recipientPhoneNumber: pending.recipientPhoneNumber,
        message: error?.message,
      });
      await notify(
        phoneNumber,
        t('wallet_prepare_failed', { recipient: pending.recipientPhoneNumber }, locale)
      );
      return true;
    }
  }

  // Chosen here so a failure can be traced to its transaction row and logs.
  const transactionId = crypto.randomUUID();
  let result;
  try {
    result = await executePayment({
      transactionId,
      sender: user,
      recipientPhoneNumber: pending.recipientPhoneNumber,
      destination,
      amount: pending.amount,
      asset: pending.asset,
      memo: pending.memo,
      memoType: pending.memoType,
      routeType: pending.routeType,
      ...(pending.quoteId ? { quoteId: pending.quoteId } : {}),
    });
  } catch (error) {
    await replyPaymentFailed({ phoneNumber, user, error, transactionId, notify, locale });
    return true;
  }

  const standardReceipt = buildStandardReceipt(result.transaction, { mask: true });
  const receiptMsg = `${t('payment_success', {
    status: describeTransaction({ status: result.transaction.status }, locale).status,
    receiptId: standardReceipt.receiptId,
  }, locale)}\n\n${formatChannelReceiptMessage(standardReceipt, {
    locale,
    phoneNumber,
    recipientLabel: contactName(pending.alias),
  })}`;

  const voiceReceipt = notify === sendTextMessage
    ? sendVoiceReceipt({
        phoneNumber,
        transaction: result.transaction,
        voiceReceiptsEnabled: user.voiceReceiptsEnabled,
        locale,
        ledgerConfirmed: result.ledgerConfirmed,
      })
    : Promise.resolve();
  await notify(phoneNumber, receiptMsg, {
    notification: {
      userId: user.id,
      type: 'transaction_receipt',
      referenceType: 'transaction',
      referenceId: result.transaction.id,
    },
  });
  await voiceReceipt;
  queuePdfReceipt(result.transaction.id);
  await conversationFsm.clearSession(phoneNumber).catch(() => null);
  return true;
};

const processMessage = async (phoneNumber, whatsappName, text, options = {}) => {
  const notify = typeof options === 'function' ? options : (options.notify || sendTextMessage);
  const db = options.prisma || defaultPrisma;
  const source = typeof options === 'object' && options ? options.source : undefined;

  const user = await resolveUser(phoneNumber, whatsappName, db);
  const locale = user.locale || 'en';

  const normalized = String(text || '').trim().toLowerCase();
  const activeHandoff = db.supportCase?.findFirst
    ? await findOpenHandoff(db, user.id)
    : null;
  if (activeHandoff) {
    await notify(phoneNumber, t('handoff_active', { caseNumber: activeHandoff.caseNumber }, locale));
    return;
  }

  // Language/locale selection command (#192)
  const langMatch = normalized.match(/^(?:lang|language|langue|idioma)\s+([a-zàáâãäåæçèéêëìíîïñòóôõöøùúûüýÿ]+)$/i);
  if (langMatch) {
    await resetUnrecognizedCount({ prisma: db, user });
    const requestedLang = langMatch[1].toLowerCase();
    const localeMap = new Map([
      ['en', 'en'],
      ['english', 'en'],
      ['fr', 'fr'],
      ['french', 'fr'],
      ['français', 'fr'],
      ['francais', 'fr'],
      ['es', 'es'],
      ['spanish', 'es'],
      ['español', 'es'],
      ['espanol', 'es'],
    ]);
    const newLocale = localeMap.get(requestedLang) || (SUPPORTED_LOCALES.includes(requestedLang) ? requestedLang : null);
    if (newLocale) {
      const updatedUser = await db.user.update({
        where: { id: user.id },
        data: { locale: newLocale },
      });
      user.locale = updatedUser.locale;
      const localeNames = { en: 'English', fr: 'Français', es: 'Español' };
      await notify(phoneNumber, t('lang_updated', { language: localeNames[newLocale] }, newLocale));
    } else {
      const localeNames = { en: 'English', fr: 'Français', es: 'Español' };
      const supportedList = SUPPORTED_LOCALES.map(l => localeNames[l]).join(', ');
      await notify(phoneNumber, t('lang_unsupported', { languages: supportedList }, user.locale));
    }
    return;
  }

  // Spoken receipt preference (#1124)
  const voiceReceiptsEnabled = parseVoiceReceiptCommand(text);
  if (voiceReceiptsEnabled !== null) {
    await resetUnrecognizedCount({ prisma: db, user });
    await db.user.update({ where: { id: user.id }, data: { voiceReceiptsEnabled } });
    await notify(phoneNumber, t(voiceReceiptsEnabled ? 'voice_receipts_on' : 'voice_receipts_off', {}, locale));
    return;
  }

  // Opt-out / Opt-in consent handling (#191)
  const consentCmd = parseConsentCommand(text);
  if (consentCmd.isConsentCommand) {
    await resetUnrecognizedCount({ prisma: db, user });
    // Applies the keyword across every optional category, not just the
    // global flag: a customer who says STOP means stop, and leaving service
    // messages running because they are "useful" is what erodes trust in the
    // keyword (#310).
    const { user: updatedUser } = await applyConsentKeyword({
      userId: user.id,
      phoneNumber,
      consent: consentCmd.consent,
      prisma: db,
    });
    user.messagingConsent = updatedUser.messagingConsent;
    const msgKey = consentCmd.consent === 'opted_out' ? 'opt_out_success' : 'opt_in_success';
    await notify(phoneNumber, t(msgKey, {}, user.locale));
    return;
  }

  // Recurring payment mandates (#1005): schedule/list/pause/resume/cancel and
  // the PIN reply that activates a schedule. A pending one-off send keeps
  // priority for bare PIN replies.
  if (await handleRecurringMessage({
    phoneNumber, user, text, notify, prisma: db, hasPendingSend: Boolean(user.pendingSend?.destination || user.pendingSend?.recipientPhoneNumber),
  })) {
    await resetUnrecognizedCount({ prisma: db, user });
    return;
  }

  // Saved contact nicknames (#1279). Checked before the pending-send step so
  // "save mama +234..." during the PIN prompt is never read as a PIN; the
  // pending send is left untouched.
  if (await handleContactCommand({ phoneNumber, user, text, notify, db })) {
    await resetUnrecognizedCount({ prisma: db, user });
    return;
  }

  if (await handlePendingPin({ phoneNumber, user, text, notify, db, source })) {
    await resetUnrecognizedCount({ prisma: db, user });
    return;
  }

  // Regional KYC automated prompts and verification for Ghana & Kenya (#983)
  const { handleRegionalKycPrompt } = require('../compliance/providers/ghanaKenyaKyc');
  if (await handleRegionalKycPrompt({ phoneNumber, user, text, notify, db })) {
    await resetUnrecognizedCount({ prisma: db, user });
    return;
  }

  // Conversational FSM multi-step flow or expired resume prompt (#975)
  const fsmSession = await conversationFsm.getSession(phoneNumber).catch(() => null);
  if (fsmSession && fsmSession.state !== conversationFsm.STATES.IDLE) {
    await resetUnrecognizedCount({ prisma: db, user });
    const fsmResult = await conversationFsm.handleFsmMessage(phoneNumber, text, {
      notify,
      user,
      locale,
      onRequestQuote: async ({ amount, asset }) => {
        return await createQuote({
          userId: user.id,
          sourceCurrency: asset,
          targetCurrency: asset,
          sourceAmount: amount,
          route: 'stellar',
          provider: 'stellar',
        }).catch(() => null);
      },
    });
    if (fsmResult.handled) return;
  } else if (fsmSession && fsmSession.expired && fsmSession.previousSession) {
    await resetUnrecognizedCount({ prisma: db, user });
    const fsmResult = await conversationFsm.handleFsmMessage(phoneNumber, text, {
      notify,
      user,
      locale,
    });
    if (fsmResult.handled) return;
  }

  if (normalized === 'help') {
    const supportCase = await handoffByRequest({ prisma: db, user });
    await notify(phoneNumber, t('handoff_requested', { caseNumber: supportCase.caseNumber }, locale));
    return;
  }

  if (['hi', 'hello', 'menu'].includes(normalized)) {
    await resetUnrecognizedCount({ prisma: db, user });
    if (!isMessageAllowed({ user, isTransactional: false })) {
      await notify(phoneNumber, t('opted_out_blocked', {}, locale));
      return;
    }
    await notify(phoneNumber, t('welcome_help', {}, locale));
    return;
  }

  if (['corridor', 'corridors'].includes(normalized)) {
    await resetUnrecognizedCount({ prisma: db, user });
    const corridorMenu = buildLocalizedCorridorMenu(locale);
    const fallbackText = t('corridor_list', {}, locale);
    if (notify === sendTextMessage && config.messageTransport === 'meta') {
      try {
        await sendMetaMessage(phoneNumber, 'interactive', corridorMenu, AbortSignal.timeout(3000));
        return;
      } catch {
        logger.warn('whatsapp_corridor_menu_failed');
        await notify(phoneNumber, fallbackText);
        return;
      }
    }
    await notify(phoneNumber, fallbackText, { interactive: corridorMenu });
    return;
  }

  if (normalized.startsWith('corridor:')) {
    await resetUnrecognizedCount({ prisma: db, user });
    const corridor = normalized.replace('corridor:', '').toUpperCase();
    await notify(phoneNumber, t('corridor_selected', {
      corridor,
      currency: corridor.split(/[:\-_]/)[0] || NATIVE_ASSET,
    }, locale));
    return;
  }

  if (normalized.includes('balance')) {
    await resetUnrecognizedCount({ prisma: db, user });
    await walletService.ensureWalletsForUser({ user });
    const balances = await walletService.balancesForUser({ userId: user.id });
    const lines = balances.flatMap((b) => {
      if (b.error) return [t('balance_unavailable', { chain: b.chain, error: b.error }, locale)];
      return (b.assets || []).map((a) => {
        const total = `${a.asset}: ${formatAmountByLocale(a.value, a.asset, locale)}`;
        return a.spendable === undefined ? total : `${total} (${t('balance_spendable', {
          amount: formatAmountByLocale(a.spendable, a.asset, locale),
        }, locale)})`;
      });
    });
    const headerMsg = t('balances_header', { lines: lines.join('\n') }, locale);
    await notify(phoneNumber, headerMsg);
    return;
  }

  if (normalized.includes('receive')) {
    await resetUnrecognizedCount({ prisma: db, user });
    const wallets = await walletService.ensureWalletsForUser({ user });
    const lines = wallets.map((w) => `${w.chain}: ${w.publicKey}`);
    const headerMsg = t('receive_header', { lines: lines.join('\n') }, locale);
    await notify(phoneNumber, headerMsg);
    return;
  }

  if (normalized.includes('history') || normalized.includes('transactions')) {
    await resetUnrecognizedCount({ prisma: db, user });
    const transactions = db.transaction?.findMany ? await db.transaction.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }) : [];
    const lines = transactions.map((tx) => {
      const { type, status } = describeTransaction(tx, locale);
      return `${type}: ${formatAmountByLocale(tx.amount, tx.asset, locale)} - ${status}`;
    });
    const historyText = lines.length ? lines.join('\n') : t('history_empty', {}, locale);
    await notify(phoneNumber, historyText);
    return;
  }

  const ambiguous = detectAmbiguousIntent(text);
  if (ambiguous) {
    await resetUnrecognizedCount({ prisma: db, user });
    await sendDisambiguationPrompt({
      phoneNumber,
      user,
      ambiguousIntent: ambiguous,
      notify,
      db,
      isMetaNotifier: notify === sendTextMessage,
    });
    return;
  }

  const paymentIntent = parsePaymentIntent(text);
  if (paymentIntent) {
    await resetUnrecognizedCount({ prisma: db, user });
    await requestConfirmation({ phoneNumber, user, intent: paymentIntent, notify, db });
    return;
  }

  // Conversational send intent without amount (#975): e.g. "send Ada" or "pay +234..."
  const partialMatch = String(text || '').trim().match(/^(?:send|pay|transfer)\s+(?:to\s+)?([^\s\d]+[\w.-]*)$/i);
  if (partialMatch) {
    const candidateRecipient = partialMatch[1].trim();
    if (candidateRecipient && !['help', 'menu', 'hi', 'hello', 'balance', 'receive', 'history'].includes(candidateRecipient.toLowerCase())) {
      await resetUnrecognizedCount({ prisma: db, user });
      await conversationFsm.transition(phoneNumber, conversationFsm.STATES.AWAITING_AMOUNT, {
        recipient: candidateRecipient,
      });
      await notify(phoneNumber, t('send_amount_prompt', { recipient: candidateRecipient }, locale));
      return;
    }
  }

  // Stale interactive button/list taps whose pending state is already gone (#1257).
  // Answer once without incrementing the unrecognized-message handoff counter.
  if (
    normalized === 'confirm_payment'
    || normalized === 'cancel_payment'
    || normalized.startsWith('disambiguate:')
    || normalized.startsWith('contact:')
  ) {
    await notify(phoneNumber, t('request_expired', {}, locale));
    return;
  }

  // A PIN with no payment waiting for it: a duplicate, or a redelivered job
  // whose payment was already claimed (#1267).
  if (/^\d{4,6}$/.test(normalized)) {
    await notify(phoneNumber, t('already_processed', {}, locale));
    return;
  }

  const handoff = await handoffUnrecognizedMessage({ prisma: db, user });
  if (handoff.escalated) {
    await notify(phoneNumber, t('handoff_escalated', { caseNumber: handoff.supportCase.caseNumber }, locale));
    return;
  }
  await notify(phoneNumber, t('fallback_menu', {}, locale));
};

module.exports = {
  processMessage,
  parsePaymentIntent,
  conversationFsm,
};
