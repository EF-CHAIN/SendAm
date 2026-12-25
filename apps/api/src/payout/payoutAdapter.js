'use strict';

/**
 * Provider-neutral contract for local-currency bank payout partners (#1241).
 *
 * @typedef {'pending' | 'processing' | 'paid' | 'failed' | 'reversed'} PayoutStatus
 *
 * @typedef {Object} PayoutQuote
 * @property {string} quoteId - Unique quote identifier from the partner.
 * @property {string} rate - FX conversion rate as a positive decimal string.
 * @property {string} targetAmount - Net recipient payout amount as a decimal string.
 * @property {string} fee - Partner payout fee in targetCurrency as a decimal string.
 * @property {string} expiresAt - ISO-8601 UTC timestamp after which the quote expires.
 * @property {boolean} [simulated] - True when produced by a non-live sandbox adapter.
 *
 * @typedef {Object} PayoutRecipient
 * @property {string} accountNumber - Destination bank account number.
 * @property {string} bankCode - Destination bank routing/NIP code.
 * @property {string} accountName - Verified account holder name.
 *
 * @typedef {Object} PayoutAdapter
 * @property {(params: { sourceAsset: string, sourceAmount: string, targetCurrency: string }) => Promise<PayoutQuote>} quote
 * @property {(params: { quoteId: string, reference: string, recipient: PayoutRecipient, targetAmount: string }) => Promise<{ partnerReference: string, status: PayoutStatus, simulated?: boolean }>} initiatePayout
 * @property {(partnerReference: string) => Promise<{ status: PayoutStatus, failureReason?: string, updatedAt: string, simulated?: boolean }>} getPayoutStatus
 * @property {(params: { rawBody: string | Buffer, headers: Record<string, string | string[] | undefined> }) => Promise<{ eventId: string, partnerReference: string, reference?: string, status: PayoutStatus, failureReason?: string, updatedAt: string, simulated?: boolean }>} verifyConfirmation
 */

const PAYOUT_STATUSES = Object.freeze([
  'pending',
  'processing',
  'paid',
  'failed',
  'reversed',
]);

const REQUIRED_ADAPTER_METHODS = Object.freeze([
  'quote',
  'initiatePayout',
  'getPayoutStatus',
  'verifyConfirmation',
]);

/**
 * Asserts that `adapter` implements the full PayoutAdapter contract at startup.
 *
 * @param {unknown} adapter - Candidate payout adapter instance.
 * @returns {PayoutAdapter} Validated adapter instance.
 */
function assertPayoutAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('Payout adapter must be a non-null object.');
  }

  const missing = REQUIRED_ADAPTER_METHODS.filter(
    (method) => typeof adapter[method] !== 'function',
  );
  if (missing.length > 0) {
    throw new TypeError(
      `Invalid payout adapter: missing required method(s): ${missing.join(', ')}.`,
    );
  }

  return adapter;
}

module.exports = {
  PAYOUT_STATUSES,
  REQUIRED_ADAPTER_METHODS,
  assertPayoutAdapter,
};
