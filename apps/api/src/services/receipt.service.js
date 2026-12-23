const prisma = require('../common/prisma');
const { t } = require('../i18n/messages');
const { formatAmountByLocale, formatDateByLocale, getTimeZoneForPhone } = require('../i18n/formatters');

// Transaction.type values, including the SEP-6 and SEP-24 spellings.
const TYPE_ALIASES = { send: 'send', refund: 'refund', deposit: 'deposit', withdraw: 'withdrawal', withdrawal: 'withdrawal' };

// Transaction.status values, including the ones the anchor clients write.
const STATUS_ALIASES = {
  processing: 'on_its_way',
  pending: 'on_its_way',
  success: 'success',
  completed: 'success',
  settled: 'success',
  failed: 'failed',
  expired: 'expired',
  cancelled: 'cancelled',
  reversed: 'reversed',
  refunded: 'reversed',
  resolved: 'resolved',
  escalated: 'review',
};

const STATUS_EMOJI = { on_its_way: '⏳', success: '✅', reversed: '↩️', resolved: 'ℹ️', review: 'ℹ️' };

// A status this does not know is shown as under review, never as the raw word.
const statusKind = (status) => STATUS_ALIASES[status] || 'review';

/**
 * Plain words for a transaction's type and status, for example
 * { type: 'Withdrawal', status: 'paid out' }.
 */
const describeTransaction = ({ type = 'send', status }, locale = 'en') => {
  const typeName = TYPE_ALIASES[type] || 'send';
  const kind = statusKind(status);
  let statusKey = `tx_status_${kind}`;
  if (['success', 'failed', 'expired', 'cancelled'].includes(kind)) {
    // Deposits and refunds come to the customer, so they are "received".
    statusKey += ['deposit', 'refund'].includes(typeName) ? '_received' : `_${typeName}`;
  } else if (kind === 'reversed' && typeName === 'deposit') {
    statusKey += '_deposit';
  }
  return { type: t(`tx_type_${typeName}`, {}, locale), status: t(statusKey, {}, locale) };
};

const maskValue = (value) => {
  if (!value) return null;
  if (value.length <= 7) return '***';
  return value.slice(0, 4) + '*'.repeat(Math.max(value.length - 8, 3)) + value.slice(-4);
};

/**
 * Builds a standardized receipt structure with complete financial metadata.
 */
const buildStandardReceipt = (transaction, options = {}) => {
  const meta = transaction.metadata || {};
  const isMasked = options.mask !== false;

  const senderRaw = transaction.user?.phoneNumber || transaction.senderAddress || null;
  const recipientRaw = transaction.recipientPhoneNumber || transaction.destination || null;

  const sender = isMasked ? maskValue(senderRaw) : senderRaw;
  const recipient = isMasked ? maskValue(recipientRaw) : recipientRaw;

  const timestamp = transaction.createdAt
    ? new Date(transaction.createdAt).toISOString()
    : new Date().toISOString();

  const receiptId = transaction.id?.startsWith('SDA-') ? transaction.id : `SDA-${transaction.id}`;

  return {
    receiptId,
    transactionId: transaction.id,
    transactionHash: transaction.txHash || 'pending',
    asset: transaction.asset || 'XLM',
    amount: meta.pathPayment?.sourceDebit || transaction.amount || '0',
    fee: meta.fee || '0.0000000',
    status: transaction.status || 'success',
    timestamp,
    time: timestamp,
    parties: {
      sender,
      recipient,
    },
    recipient,
    sender,
    receiptUrl: transaction.explorerUrl || `https://send-am-web.vercel.app/receipt/${receiptId}`,
    quoteId: transaction.quoteId || null,
    metadata: {
      rail: transaction.rail || 'stellar',
      memo: meta.memo || null,
      memoType: meta.memoType || null,
      network: transaction.network || null,
      assetIssuer: transaction.assetIssuer || null,
      ...(meta.pathPayment ? { pathPayment: meta.pathPayment } : {}),
      ...(meta.loyalty ? { loyalty: meta.loyalty } : {}),
    },
  };
};

/**
 * Formats a standardized confirmation message for WhatsApp and messaging channels.
 *
 * @param {object} receipt - from buildStandardReceipt
 * @param {object} [options]
 * @param {string} [options.locale='en']
 * @param {string} [options.type='send'] - Transaction.type
 * @param {string} [options.recipientLabel] - contact name; defaults to the receipt's masked recipient
 * @param {string} [options.phoneNumber] - reader's number, used to pick their time zone (else UTC)
 */
const formatChannelReceiptMessage = (receipt, { locale = 'en', type = 'send', recipientLabel, phoneNumber } = {}) => {
  const described = describeTransaction({ type, status: receipt.status }, locale);
  const row = (key, value) => `• *${t(key, {}, locale)}* ${value}`;
  const time = formatDateByLocale(receipt.timestamp, locale, {
    timeZone: getTimeZoneForPhone(phoneNumber),
    timeZoneName: 'short',
  });

  const lines = [
    `${STATUS_EMOJI[statusKind(receipt.status)] || '❌'} *${described.type}*`,
    '━━━━━━━━━━━━━━━━━━━━',
    row('receipt_id', `\`${receipt.receiptId}\``),
    row('receipt_status', described.status),
    row('receipt_amount', formatAmountByLocale(receipt.amount, receipt.asset, locale)),
    row('receipt_fee', formatAmountByLocale(receipt.fee, receipt.asset, locale)),
    row('receipt_recipient', recipientLabel || receipt.recipient || t('receipt_recipient_unknown', {}, locale)),
    row('receipt_time', time),
  ];

  if (receipt.transactionHash && receipt.transactionHash !== 'pending') {
    lines.push(row('receipt_tx_hash', `\`${receipt.transactionHash.slice(0, 10)}...${receipt.transactionHash.slice(-6)}\``));
  }

  lines.push('━━━━━━━━━━━━━━━━━━━━');
  lines.push(t('receipt_verify', { url: `https://send-am-web.vercel.app/receipt/${receipt.receiptId}` }, locale));

  return lines.join('\n');
};

/**
 * Emits a receipt delivery confirmation event.
 */
const recordReceiptDeliveryEvent = async ({
  receiptId,
  transactionId,
  userId,
  channel = 'whatsapp',
  status = 'dispatched',
  recipient,
  providerMessageId = null,
  db = prisma,
}) => {
  try {
    if (db.notification && db.notification.create) {
      await db.notification.create({
        data: {
          userId: userId || null,
          channel,
          type: 'transaction_receipt',
          recipient: recipient || 'unknown',
          body: `Receipt ${receiptId} delivery event: ${status}`,
          status,
          providerMessageId,
          referenceType: 'transaction',
          referenceId: transactionId || receiptId,
          sentAt: new Date(),
        },
      });
    }
  } catch (err) {
    // Non-blocking delivery audit logging
    console.warn(`[ReceiptService] Failed to record receipt delivery event: ${err.message}`);
  }
};

module.exports = {
  maskValue,
  buildStandardReceipt,
  describeTransaction,
  formatChannelReceiptMessage,
  recordReceiptDeliveryEvent,
};
