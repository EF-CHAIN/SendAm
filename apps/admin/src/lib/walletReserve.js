export const LOW_RESERVE_THRESHOLD_XLM = 20;
// Stellar base fee per transaction is 100 stroops (0.00001 XLM)
export const STELLAR_BASE_FEE_XLM = 0.00001;
const STROOPS_PER_XLM = 10_000_000;
const BASE_FEE_STROOPS = 100;

export const HORIZON_URLS = {
  testnet: 'https://horizon-testnet.stellar.org',
  public: 'https://horizon.stellar.org',
};

const horizonBalanceCache = new Map();

export function clearHorizonBalanceCache() {
  horizonBalanceCache.clear();
}

export function getHorizonUrl(network) {
  const configured = network || import.meta.env?.VITE_STELLAR_NETWORK || 'testnet';
  const normalized = String(configured).toLowerCase();
  if (normalized === 'public' || normalized === 'mainnet') {
    return HORIZON_URLS.public;
  }
  return HORIZON_URLS.testnet;
}

export async function fetchHorizonNativeBalance(publicKey, { network, fetchFn = globalThis.fetch } = {}) {
  if (!publicKey || typeof fetchFn !== 'function') {
    return { status: 'error', balance: null };
  }
  const baseUrl = getHorizonUrl(network);
  const cacheKey = `${baseUrl}:${publicKey}`;
  if (horizonBalanceCache.has(cacheKey)) {
    return horizonBalanceCache.get(cacheKey);
  }

  try {
    const res = await fetchFn(`${baseUrl}/accounts/${encodeURIComponent(publicKey)}`);
    let result;
    if (res.status === 404) {
      result = { status: 'not_found', balance: null };
    } else if (!res.ok) {
      result = { status: 'error', balance: null };
    } else {
      const data = await res.json();
      const native = Array.isArray(data?.balances)
        ? data.balances.find((b) => b.asset_type === 'native' || b.asset === 'XLM')
        : null;
      const val = native ? Number(native.balance) : NaN;
      result = Number.isFinite(val)
        ? { status: 'ok', balance: val }
        : { status: 'error', balance: null };
    }
    horizonBalanceCache.set(cacheKey, result);
    return result;
  } catch {
    return { status: 'error', balance: null };
  }
}

export async function fetchHorizonBalances(wallets, { concurrency = 4, network, fetchFn = globalThis.fetch } = {}) {
  const results = {};
  const list = Array.isArray(wallets) ? wallets.filter((w) => w?.publicKey) : [];
  if (list.length === 0) return results;

  const uniqueKeys = [...new Set(list.map((w) => w.publicKey))];
  let index = 0;

  const worker = async () => {
    while (index < uniqueKeys.length) {
      const current = uniqueKeys[index];
      index += 1;
      results[current] = await fetchHorizonNativeBalance(current, { network, fetchFn });
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, uniqueKeys.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export function getWalletXlmBalance(wallet) {
  if (!wallet) return null;
  if (wallet.xlmBalance !== undefined && wallet.xlmBalance !== null) {
    const val = Number(wallet.xlmBalance);
    return isNaN(val) ? null : val;
  }
  if (wallet.balance !== undefined && wallet.balance !== null) {
    const val = Number(wallet.balance);
    return isNaN(val) ? null : val;
  }
  if (wallet.nativeBalance !== undefined && wallet.nativeBalance !== null) {
    const val = Number(wallet.nativeBalance);
    return isNaN(val) ? null : val;
  }
  if (Array.isArray(wallet.balances)) {
    const native = wallet.balances.find((b) => b.asset_type === 'native' || b.asset === 'XLM');
    if (native) {
      const val = Number(native.balance || native.amount || 0);
      return isNaN(val) ? null : val;
    }
  }
  return null;
}

export function calculateTxCapacity(xlmBalance) {
  if (xlmBalance === null || isNaN(xlmBalance)) return null;
  // Available above 1 XLM minimum base reserve. Done in integer stroops because
  // dividing XLM floats (e.g. 1 / 0.00001) lands just below the true integer.
  const spendableStroops = Math.max(0, Math.round((xlmBalance - 1) * STROOPS_PER_XLM));
  return Math.floor(spendableStroops / BASE_FEE_STROOPS);
}
