import { useEffect, useRef, useState } from 'react';

const HORIZON_URLS = {
  testnet: 'https://horizon-testnet.stellar.org',
  public: 'https://horizon.stellar.org',
};
const MAX_CONCURRENT_REQUESTS = 4;

function configuredNetwork() {
  return import.meta.env.VITE_STELLAR_NETWORK === 'public' ? 'public' : 'testnet';
}

async function fetchNativeBalance(network, publicKey) {
  const res = await fetch(`${HORIZON_URLS[network]}/accounts/${encodeURIComponent(publicKey)}`);
  if (res.status === 404) return { status: 'not_funded' };
  if (!res.ok) throw new Error(`Horizon responded with ${res.status}`);
  const account = await res.json();
  const native = account.balances?.find((b) => b.asset_type === 'native');
  const balance = Number(native?.balance);
  if (!Number.isFinite(balance)) throw new Error('Horizon response had no native balance');
  return { status: 'funded', balance };
}

/**
 * Native XLM balances for the wallets on screen, read straight from Horizon
 * because the admin API does not return them. Returns a map of public key to
 * { status: 'loading' | 'funded' | 'not_funded' | 'error', balance? }.
 * Wallets on a different network than VITE_STELLAR_NETWORK are left out.
 */
export function useHorizonBalances(wallets) {
  const [balances, setBalances] = useState({});
  // Results (and requests in flight) are kept for as long as the page is mounted.
  const cache = useRef(new Map());
  const queue = useRef([]);
  const active = useRef(0);

  useEffect(() => {
    const network = configuredNetwork();

    const drain = () => {
      while (active.current < MAX_CONCURRENT_REQUESTS && queue.current.length > 0) {
        const publicKey = queue.current.shift();
        active.current += 1;
        fetchNativeBalance(network, publicKey)
          .catch(() => ({ status: 'error' }))
          .then((result) => {
            active.current -= 1;
            // Errors are not cached, so showing the wallet again retries it.
            if (result.status === 'error') cache.current.delete(publicKey);
            else cache.current.set(publicKey, result);
            setBalances((prev) => ({ ...prev, [publicKey]: result }));
            drain();
          });
      }
    };

    // Forget wallets that left the screen before their request started.
    for (const publicKey of queue.current) cache.current.delete(publicKey);
    queue.current = [];

    for (const { publicKey, network: walletNetwork } of wallets) {
      if (!publicKey || walletNetwork !== network || cache.current.has(publicKey)) continue;
      cache.current.set(publicKey, { status: 'loading' });
      queue.current.push(publicKey);
      setBalances((prev) => ({ ...prev, [publicKey]: { status: 'loading' } }));
    }
    drain();
  }, [wallets]);

  return balances;
}
