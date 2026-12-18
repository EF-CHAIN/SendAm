import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';

/** How long the checkmark stays visible after a successful copy. */
const COPIED_RESET_MS = 2000;
const VISIBLE_CHARS = 4;

/** GABC...WXYZ for long values; shorter values are returned unchanged. */
function truncate(address) {
  if (address.length <= VISIBLE_CHARS * 2 + 3) return address;
  return `${address.slice(0, VISIBLE_CHARS)}...${address.slice(-VISIBLE_CHARS)}`;
}

/** Copy via the async Clipboard API, falling back to execCommand. */
async function copyText(text) {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or insecure context: try the legacy path below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return Boolean(ok);
  } catch {
    return false;
  }
}

/**
 * Build a network-aware Stellar Expert explorer URL for the given address.
 * Contract addresses (C...) link to the contract explorer; all other prefixes
 * (G, M, W) link to the account explorer.
 */
function stellarExpertUrl(address, network) {
  const networkPath = network === 'testnet' ? 'testnet' : 'public';
  const resourceType = address.startsWith('C') ? 'contract' : 'account';
  return `https://stellar.expert/explorer/${networkPath}/${resourceType}/${address}`;
}

/**
 * Renders a Stellar public key as `GABC...WXYZ` with the full address in a
 * tooltip, a one-click copy action, and an optional Stellar Expert deep link.
 *
 * Supports G..., M..., C..., and W... prefixes cleanly.
 *
 * Renders nothing for an empty or non-string address.
 *
 * @param {Object} props
 * @param {string} props.address - full 56-character public key
 * @param {string} [props.className] - extra classes for the wrapper
 * @param {'public'|'testnet'} [props.network='public'] - Stellar network for the explorer link
 * @param {boolean} [props.showExplorerLink=true] - whether to render the Stellar Expert link
 */
export default function StellarAddress({
  address,
  className = '',
  network = 'public',
  showExplorerLink = true,
}) {
  const [status, setStatus] = useState('idle'); // 'idle' | 'copied' | 'failed'
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  const handleCopy = useCallback(async () => {
    const ok = await copyText(address);
    setStatus(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus('idle'), COPIED_RESET_MS);
  }, [address]);

  if (typeof address !== 'string' || address.length === 0) return null;

  const Icon = status === 'copied' ? Check : Copy;
  const explorerUrl = showExplorerLink ? stellarExpertUrl(address, network) : null;

  return (
    <span
      className={`inline-flex items-center gap-1 ${className}`.trim()}
    >
      <button
        type="button"
        title={address}
        aria-label={`Copy Stellar address ${address}`}
        onClick={handleCopy}
        className="inline-flex items-center gap-1 whitespace-nowrap font-mono text-sm hover:underline focus-visible:outline focus-visible:outline-2"
        data-testid="copy-button"
      >
        <span>{truncate(address)}</span>
        <Icon size={14} aria-hidden="true" data-testid={status === 'copied' ? 'copied-icon' : 'copy-icon'} />
        <span role="status" className="sr-only">
          {status === 'copied' && 'Address copied'}
          {status === 'failed' && 'Copy failed'}
        </span>
      </button>
      {explorerUrl && (
        <a
          href={explorerUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={`View on Stellar Expert`}
          aria-label={`View Stellar address ${address} on Stellar Expert`}
          className="inline-flex items-center text-slate-500 hover:text-primary focus-visible:outline focus-visible:outline-2"
          data-testid="explorer-link"
        >
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
    </span>
  );
}