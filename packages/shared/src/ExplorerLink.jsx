import { ExternalLink } from 'lucide-react';
import { explorerUrl, horizonUrl, normalizeNetwork } from './stellarExplorer.js';

/**
 * Network-aware external link for Stellar.Expert or Horizon resources.
 *
 * Always includes the resolved Stellar network (`testnet` or `public`) in its
 * accessible name and opens safely in a new tab with `noopener noreferrer`.
 * Renders nothing when no valid target URL can be resolved.
 *
 * @param {Object} props
 * @param {string} [props.network] - Stellar network (`'testnet'` default; `'public'` / `'mainnet'` for mainnet)
 * @param {'tx' | 'account'} [props.kind='tx'] - Stellar resource kind
 * @param {string} [props.id] - Transaction hash or account public key
 * @param {'explorer' | 'horizon'} [props.provider='explorer'] - Target link service
 * @param {string} [props.href] - Optional explicit URL override
 * @param {string} [props.label] - Optional custom accessible label (network appended if omitted)
 * @param {string} [props.className] - Additional CSS classes
 * @param {boolean} [props.showIcon=true] - Whether to display the trailing external-link icon
 * @param {import('react').ReactNode} [props.children] - Optional custom visible link contents
 */
export default function ExplorerLink({
  network,
  kind = 'tx',
  id,
  provider = 'explorer',
  href,
  label,
  className = '',
  showIcon = true,
  children,
}) {
  const normalizedNetwork = normalizeNetwork(network);
  const resolvedHref =
    href ||
    (provider === 'horizon'
      ? horizonUrl({ network: normalizedNetwork, kind, id })
      : explorerUrl({ network: normalizedNetwork, kind, id }));

  if (!resolvedHref) return null;

  const defaultLabel =
    provider === 'horizon'
      ? `View Horizon JSON (${normalizedNetwork})`
      : kind === 'account'
        ? `View account on Stellar.Expert (${normalizedNetwork})`
        : `View on Stellar.Expert (${normalizedNetwork})`;

  const accessibleLabel = label
    ? label.toLowerCase().includes(normalizedNetwork)
      ? label
      : `${label} (${normalizedNetwork})`
    : defaultLabel;

  const defaultText =
    provider === 'horizon'
      ? 'Horizon API'
      : `Stellar.Expert (${normalizedNetwork})`;

  return (
    <a
      href={resolvedHref}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={accessibleLabel}
      className={
        className ||
        'inline-flex items-center gap-1 text-primary hover:underline break-all'
      }
    >
      {children ?? <span>{defaultText}</span>}
      {showIcon && <ExternalLink className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />}
    </a>
  );
}
