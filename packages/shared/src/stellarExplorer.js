/**
 * Network-aware Stellar explorer and Horizon URL helpers.
 *
 * Defaults safely to `testnet` unless the caller explicitly specifies
 * `'public'` or `'mainnet'`.
 */

const STELLAR_EXPERT_BASE = 'https://stellar.expert/explorer';
const HORIZON_TESTNET_BASE = 'https://horizon-testnet.stellar.org';
const HORIZON_PUBLIC_BASE = 'https://horizon.stellar.org';

const VALID_EXPLORER_KINDS = new Set(['tx', 'account']);
const HORIZON_RESOURCE_BY_KIND = {
  tx: 'transactions',
  account: 'accounts',
};

/**
 * Normalizes a Stellar network identifier.
 * Only `'public'` and `'mainnet'` (case-insensitive) resolve to `'public'`;
 * all other values (including undefined/empty/unknown) default to `'testnet'`.
 *
 * @param {string} [network]
 * @returns {'testnet' | 'public'}
 */
export function normalizeNetwork(network) {
  if (typeof network !== 'string') return 'testnet';
  const normalized = network.trim().toLowerCase();
  if (normalized === 'public' || normalized === 'mainnet') {
    return 'public';
  }
  return 'testnet';
}

/**
 * Builds a Stellar.Expert explorer URL for a transaction or account.
 *
 * @param {Object} [params]
 * @param {string} [params.network] - `'testnet'` (default), `'public'`, or `'mainnet'`
 * @param {'tx' | 'account'} [params.kind='tx'] - Resource kind
 * @param {string} [params.id] - Transaction hash or Stellar account public key
 * @returns {string | null} Explorer URL or `null` when `id` or `kind` is invalid
 */
export function explorerUrl({ network, kind = 'tx', id } = {}) {
  if (typeof id !== 'string') return null;
  const trimmedId = id.trim();
  if (!trimmedId) return null;
  if (!VALID_EXPLORER_KINDS.has(kind)) return null;

  const normalizedNetwork = normalizeNetwork(network);
  return `${STELLAR_EXPERT_BASE}/${normalizedNetwork}/${kind}/${encodeURIComponent(trimmedId)}`;
}

/**
 * Builds a Stellar Horizon REST API URL for a transaction or account.
 *
 * @param {Object} [params]
 * @param {string} [params.network] - `'testnet'` (default), `'public'`, or `'mainnet'`
 * @param {'tx' | 'account'} [params.kind='tx'] - Resource kind
 * @param {string} [params.id] - Transaction hash or Stellar account public key
 * @returns {string | null} Horizon URL or `null` when `id` or `kind` is invalid
 */
export function horizonUrl({ network, kind = 'tx', id } = {}) {
  if (typeof id !== 'string') return null;
  const trimmedId = id.trim();
  if (!trimmedId) return null;

  const resource = HORIZON_RESOURCE_BY_KIND[kind];
  if (!resource) return null;

  const normalizedNetwork = normalizeNetwork(network);
  const base = normalizedNetwork === 'public' ? HORIZON_PUBLIC_BASE : HORIZON_TESTNET_BASE;
  return `${base}/${resource}/${encodeURIComponent(trimmedId)}`;
}
