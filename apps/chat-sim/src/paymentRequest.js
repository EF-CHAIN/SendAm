/**
 * Minimal validation for SEP-0007 payment and transaction URIs.
 *
 * SEP-0043 defines a web-wallet API, not a payment URI scheme; QR requests
 * therefore carry a SEP-0007 `web+stellar:` URI.
 */
function getQueryParam(query, name) {
  for (const part of query.split('&')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    try {
      const key = decodeURIComponent(part.slice(0, separator).replace(/\+/g, ' '));
      if (key === name) {
        return decodeURIComponent(part.slice(separator + 1).replace(/\+/g, ' '));
      }
    } catch {
      return '';
    }
  }
  return '';
}

export function normalizeSep7Uri(value) {
  if (typeof value !== 'string') return '';
  const uri = value.trim();
  if (!uri || uri.length > 2000 || !/^web\+stellar:(pay|tx)\?/i.test(uri)) {
    return '';
  }

  const queryStart = uri.indexOf('?');
  if (queryStart < 0 || queryStart === uri.length - 1) return '';

  const operation = uri.slice('web+stellar:'.length, queryStart).toLowerCase();
  const query = uri.slice(queryStart + 1);

  if (operation === 'pay' && !/^(?:G[A-Z2-7]{55}|M[A-Z2-7]{68})$/.test(getQueryParam(query, 'destination'))) return '';
  if (operation === 'tx' && !getQueryParam(query, 'xdr')) return '';

  return uri;
}

export function isValidSep7Uri(value) {
  return normalizeSep7Uri(value) !== '';
}

/**
 * Build a SEP-0007 payment URI only when the simulator has enough real data.
 * Native XLM needs no issuer; issued assets are intentionally not guessed.
 */
export function buildSep7PaymentUri({ destination, amount, asset } = {}) {
  const isStellarAddress = /^(?:G[A-Z2-7]{55}|M[A-Z2-7]{68})$/.test(destination || '');
  const numericAmount = Number(amount);
  if (!isStellarAddress || !Number.isFinite(numericAmount) || numericAmount <= 0) return '';
  if (typeof asset !== 'string' || asset.toUpperCase() !== 'XLM') return '';

  return `web+stellar:pay?destination=${encodeURIComponent(destination)}&amount=${encodeURIComponent(String(numericAmount))}`;
}

export const DEFAULT_QUOTE_TTL_MS = 60_000;

/**
 * Build a structured fee & FX breakdown quote preview card for the simulator (#1186).
 */
export function buildQuotePreviewCard({
  amount,
  asset = 'USDC',
  targetCurrency = 'NGN',
  fxRate = 1,
  fee = null,
  recipient = null,
  estimatedDelivery = '~5 seconds (Stellar)',
  quoteTtlMs = DEFAULT_QUOTE_TTL_MS,
  createdAtMs = Date.now(),
} = {}) {
  const numericAmount = Number(amount);
  const safeAmount = Number.isFinite(numericAmount) && numericAmount > 0 ? numericAmount : 0;
  const numericRate = Number(fxRate);
  const safeRate = Number.isFinite(numericRate) && numericRate > 0 ? numericRate : 1;
  const numericFee = fee !== null && fee !== undefined ? Number(fee) : Number((safeAmount * 0.01).toFixed(2));
  const safeFee = Number.isFinite(numericFee) && numericFee >= 0 ? numericFee : 0;
  const netSend = Math.max(0, safeAmount - safeFee);
  const receiveAmount = Number((netSend * safeRate).toFixed(2));
  const ttl = Number.isFinite(quoteTtlMs) && quoteTtlMs > 0 ? quoteTtlMs : DEFAULT_QUOTE_TTL_MS;

  return {
    sendAmount: safeAmount,
    sendAsset: String(asset || 'USDC').toUpperCase(),
    fxRate: safeRate,
    fee: Number(safeFee.toFixed(2)),
    receiveAmount,
    targetCurrency: String(targetCurrency || 'NGN').toUpperCase(),
    recipient: recipient || null,
    estimatedDelivery,
    createdAtMs,
    expiresAtMs: createdAtMs + ttl,
  };
}

/**
 * Compute live countdown and Confirm-button lock state for a quote preview card (#1186).
 */
export function getQuoteCountdownState(quoteCard, nowMs = Date.now()) {
  if (!quoteCard || !Number.isFinite(quoteCard.expiresAtMs)) {
    return { expired: true, remainingSeconds: 0, label: 'Quote expired', confirmDisabled: true };
  }
  const remainingMs = quoteCard.expiresAtMs - nowMs;
  if (remainingMs <= 0) {
    return { expired: true, remainingSeconds: 0, label: 'Quote expired', confirmDisabled: true };
  }
  const remainingSeconds = Math.ceil(remainingMs / 1000);
  return {
    expired: false,
    remainingSeconds,
    label: `Expires in ${remainingSeconds}s`,
    confirmDisabled: false,
  };
}
