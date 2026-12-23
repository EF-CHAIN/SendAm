// Maps an executePayment error to the reply the sender gets (#1267).
//
// Every key except GENERIC tells the customer that no money was sent, so an
// error may only be matched here when that is certain. Anything else, such as a
// submission whose outcome is unknown, must stay GENERIC.
const { classifyStellarFailure, STELLAR_ERROR_CODES } = require('../payment/refundEngine');

const FAILURE_KEYS = Object.freeze({
  QUOTE: 'payment_failed_quote',
  LIMIT: 'payment_failed_limit',
  KYC: 'payment_failed_kyc',
  BLOCKED: 'payment_failed_blocked',
  UNAVAILABLE: 'payment_failed_unavailable',
  RECIPIENT: 'payment_failed_recipient',
  FUNDS: 'payment_failed_funds',
  REJECTED: 'payment_failed_rejected',
  GENERIC: 'payment_failed_generic',
});

const KEY_BY_CODE = Object.freeze({
  VELOCITY_LIMIT_EXCEEDED: FAILURE_KEYS.LIMIT,
  SANCTIONS_REVIEW: FAILURE_KEYS.BLOCKED,
  SANCTIONS_NAME_REQUIRED: FAILURE_KEYS.BLOCKED,
  CRITICAL_RISK_BLOCK: FAILURE_KEYS.BLOCKED,
  STEP_UP_REQUIRED: FAILURE_KEYS.BLOCKED,
  ACCOUNT_DEACTIVATED: FAILURE_KEYS.BLOCKED,
  SANCTIONS_UNAVAILABLE: FAILURE_KEYS.UNAVAILABLE,
  COMPLIANCE_CASE_UNAVAILABLE: FAILURE_KEYS.UNAVAILABLE,
  VELOCITY_AMOUNT_UNAVAILABLE: FAILURE_KEYS.UNAVAILABLE,
  VELOCITY_LIMITS_UNAVAILABLE: FAILURE_KEYS.UNAVAILABLE,
});

// enforceTransactionPolicy, the orchestrator and the Stellar adapter throw
// these as plain Errors, so the message is all there is to match on. A trustline
// message is always about the recipient: only their account gets one mid-payment.
const KEY_BY_MESSAGE = [
  [/exceeds your tier \d+ (single transaction|daily) limit/i, FAILURE_KEYS.LIMIT],
  [/^KYC approval is required/i, FAILURE_KEYS.KYC],
  [/compliance review|custody review|sanctions (screening|review|match)|\bPEP match|static (blocked|review) list/i, FAILURE_KEYS.BLOCKED],
  [/^Destination (must be|account does not exist)|\btrustline\b/i, FAILURE_KEYS.RECIPIENT],
];

const KEY_BY_STELLAR_REASON = Object.freeze({
  [STELLAR_ERROR_CODES.MISSING_OR_EXPIRED_TRUSTLINE]: FAILURE_KEYS.RECIPIENT,
  [STELLAR_ERROR_CODES.OP_NO_DESTINATION]: FAILURE_KEYS.RECIPIENT,
  [STELLAR_ERROR_CODES.OP_LINE_FULL]: FAILURE_KEYS.RECIPIENT,
  [STELLAR_ERROR_CODES.OP_UNDERFUNDED]: FAILURE_KEYS.FUNDS,
  [STELLAR_ERROR_CODES.INVALID_MEMO]: FAILURE_KEYS.REJECTED,
  [STELLAR_ERROR_CODES.TX_FAILED]: FAILURE_KEYS.REJECTED,
  // A bad sequence can mean an earlier, timed-out attempt already settled.
  [STELLAR_ERROR_CODES.TX_BAD_SEQ]: FAILURE_KEYS.GENERIC,
});

const paymentFailureKey = (error) => {
  if (error?.name === 'QuoteError') return FAILURE_KEYS.QUOTE;
  if (Object.hasOwn(KEY_BY_CODE, error?.code ?? '')) return KEY_BY_CODE[error.code];

  const message = String(error?.message || '');
  const matched = KEY_BY_MESSAGE.find(([pattern]) => pattern.test(message));
  if (matched) return matched[1];

  // The classifier groups these with the recipient's trustline, but they mean
  // the sender does not hold the asset.
  const operations = error?.response?.data?.extras?.result_codes?.operations;
  if (Array.isArray(operations) && operations.includes('op_src_no_trust')) return FAILURE_KEYS.FUNDS;

  return KEY_BY_STELLAR_REASON[classifyStellarFailure(error).reason] || FAILURE_KEYS.GENERIC;
};

module.exports = { FAILURE_KEYS, paymentFailureKey };
