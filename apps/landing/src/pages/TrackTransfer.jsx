import { useState, useEffect, useCallback } from 'react';
import { useParams, Link } from 'react-router-dom';
import { CheckCircle2, Clock, XCircle, ExternalLink, RefreshCw, ArrowLeft } from 'lucide-react';
import api from '@shared/api.js';
import Loader from '@shared/Loader.jsx';
import { formatCurrency } from '@shared/formatCurrency.js';
import { formatDate } from '@shared/formatDate.js';

function getExplorerTxUrl(transactionHash, network) {
  if (!transactionHash || transactionHash === 'pending') return null;
  const normalized = String(network || 'testnet').toLowerCase();
  const segment = normalized === 'public' || normalized === 'mainnet' ? 'public' : 'testnet';
  return `https://stellar.expert/explorer/${segment}/tx/${encodeURIComponent(transactionHash)}`;
}

function formatReceiptAmount(amount, asset) {
  if (amount == null || !asset) return '—';
  try {
    return formatCurrency(amount, asset);
  } catch {
    return `${amount} ${asset}`;
  }
}

function buildTimeline(status, transactionHash) {
  const normalized = String(status || '').toLowerCase();
  const isFailed = normalized === 'failed' || normalized === 'error' || normalized === 'reversed';
  const isSettled = normalized === 'completed' || normalized === 'settled' || normalized === 'succeeded';
  const hasHash = Boolean(transactionHash && transactionHash !== 'pending');

  return [
    {
      key: 'received',
      label: 'Transfer received',
      state: 'done',
    },
    {
      key: 'submitted',
      label: 'Submitted to Stellar',
      state: hasHash || isSettled ? 'done' : isFailed ? 'skipped' : 'current',
    },
    {
      key: 'final',
      label: isFailed ? 'Failed' : 'Settled',
      state: isFailed ? 'failed' : isSettled ? 'done' : 'pending',
    },
  ];
}

function StepIcon({ state }) {
  if (state === 'done') {
    return <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" aria-hidden="true" />;
  }
  if (state === 'failed') {
    return <XCircle className="w-5 h-5 text-red-600 shrink-0" aria-hidden="true" />;
  }
  return (
    <Clock
      className={`w-5 h-5 shrink-0 ${state === 'current' ? 'text-amber-600' : 'text-gray-400'}`}
      aria-hidden="true"
    />
  );
}

export default function TrackTransfer() {
  const { id } = useParams();
  const [attempt, setAttempt] = useState(0);
  const requestKey = `${id || ''}:${attempt}`;
  const [result, setResult] = useState({ key: null, receipt: null, errorKind: null });

  const loading = result.key !== requestKey;
  const receipt = loading ? null : result.receipt;
  const errorKind = loading ? null : result.errorKind;

  // Prevent search engines from indexing individual receipt pages.
  useEffect(() => {
    const existing = document.querySelector('meta[name="robots"]');
    const created = !existing;
    const meta = existing || document.createElement('meta');
    const prevContent = existing ? existing.getAttribute('content') : null;
    meta.setAttribute('name', 'robots');
    meta.setAttribute('content', 'noindex');
    if (created) document.head.appendChild(meta);

    return () => {
      if (created) {
        meta.remove();
      } else if (prevContent === null) {
        meta.removeAttribute('content');
      } else {
        meta.setAttribute('content', prevContent);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;

    api
      .get(`/receipts/${encodeURIComponent(id || '')}`)
      .then((res) => {
        if (!active) return;
        const payload = res?.data?.data || res?.data || null;
        if (!payload) {
          setResult({ key: requestKey, receipt: null, errorKind: 'not_found' });
          return;
        }
        setResult({ key: requestKey, receipt: payload, errorKind: null });
      })
      .catch((err) => {
        if (!active) return;
        const status = err?.response?.status;
        const nextError = status === 400 ? 'invalid' : status === 404 ? 'not_found' : 'network';
        setResult({ key: requestKey, receipt: null, errorKind: nextError });
      });

    return () => {
      active = false;
    };
  }, [id, requestKey]);

  const handleRetry = useCallback(() => setAttempt((c) => c + 1), []);

  const timeline = receipt ? buildTimeline(receipt.status, receipt.transactionHash) : [];
  const explorerUrl = receipt
    ? getExplorerTxUrl(receipt.transactionHash, receipt.metadata?.network)
    : null;

  return (
    <div className="container mx-auto max-w-2xl px-4 py-12 sm:py-16">
      <div className="mb-6">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-primary"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          Back to home
        </Link>
      </div>

      <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-dark mb-2">
        Track Transfer
      </h1>
      <p className="text-sm text-slate-600 mb-8 font-mono break-all">
        Receipt ID: {id}
      </p>

      {loading && (
        <div className="flex justify-center py-16">
          <Loader size={32} />
        </div>
      )}

      {!loading && errorKind === 'invalid' && (
        <div
          role="alert"
          className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-amber-900"
        >
          <h2 className="text-base font-bold mb-1">Invalid receipt ID</h2>
          <p className="text-sm">
            Please double-check the receipt link you received and try again.
          </p>
        </div>
      )}

      {!loading && errorKind === 'not_found' && (
        <div
          role="alert"
          className="rounded-xl border border-slate-200 bg-white p-6 text-slate-800 shadow-sm"
        >
          <h2 className="text-base font-bold mb-1">Transfer not found</h2>
          <p className="text-sm text-slate-600">
            We could not find a public receipt matching this ID.
          </p>
        </div>
      )}

      {!loading && errorKind === 'network' && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-6 text-red-900 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
        >
          <div>
            <h2 className="text-base font-bold mb-1">Unable to load transfer status</h2>
            <p className="text-sm">
              There was a network problem contacting the SendAm API. Please try again.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRetry}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-red-700 hover:bg-red-800 text-white text-sm font-semibold shrink-0"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            Retry
          </button>
        </div>
      )}

      {!loading && receipt && (
        <div className="space-y-6">
          <section
            aria-label="Transfer summary"
            className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-3 pb-4 border-b border-slate-100">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Amount
                </p>
                <p className="text-2xl sm:text-3xl font-extrabold text-dark">
                  {formatReceiptAmount(receipt.amount, receipt.asset)}
                </p>
              </div>
              <span className="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-800 capitalize">
                {receipt.status || 'unknown'}
              </span>
            </div>

            <dl className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
              <div>
                <dt className="text-xs font-medium text-slate-500">From</dt>
                <dd className="font-mono text-slate-900 mt-0.5">{receipt.sender || '—'}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-500">To</dt>
                <dd className="font-mono text-slate-900 mt-0.5">{receipt.recipient || '—'}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-500">Timestamp</dt>
                <dd className="text-slate-900 mt-0.5">
                  {receipt.timestamp ? formatDate(receipt.timestamp) : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-500">Network</dt>
                <dd className="text-slate-900 mt-0.5 capitalize">
                  {receipt.metadata?.network || 'testnet'}
                </dd>
              </div>
            </dl>

            {explorerUrl && (
              <div className="mt-5 pt-4 border-t border-slate-100">
                <a
                  href={explorerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline"
                >
                  View on Stellar Explorer
                  <ExternalLink className="w-4 h-4" aria-hidden="true" />
                </a>
              </div>
            )}
          </section>

          <section
            aria-labelledby="timeline-heading"
            className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
          >
            <h2 id="timeline-heading" className="text-base font-bold text-dark mb-4">
              Transfer Timeline
            </h2>
            <ol className="space-y-3">
              {timeline.map((step) => (
                <li key={step.key} className="flex items-center gap-3">
                  <StepIcon state={step.state} />
                  <span
                    className={`text-sm font-medium ${
                      step.state === 'failed'
                        ? 'text-red-700'
                        : step.state === 'done'
                          ? 'text-slate-900'
                          : 'text-slate-500'
                    }`}
                  >
                    {step.label}
                  </span>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
    </div>
  );
}
