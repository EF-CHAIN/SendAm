import { lazy, Suspense, useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronUp, Copy, Check, Code } from 'lucide-react';
import { getAdminTransaction, getTransactionEvents } from '@/lib/adminApi';
import { formatDate } from '@shared/formatDate';
import { formatAmountSafe } from '@shared/formatCurrency.js';
import StatusBadge from '@/components/StatusBadge';
import PayoutStatusBadge from '@/components/PayoutStatusBadge';
import PaymentPathVisualizer from '@/components/PaymentPathVisualizer';
import Loader from '@shared/Loader';
import { exportReceiptPdf } from '@/lib/receiptPdf';
import { Download, FileCode, ExternalLink } from 'lucide-react';

// @stellar/stellar-sdk (~900 KB) is only needed once an operator opens the decoder,
// so keep it out of the TransactionDetail route chunk.
const XdrDecoderModal = lazy(() => import('@/components/XdrDecoderModal'));

const Field = ({ label, value, mono = false, children }) => (
  <div className="py-3 sm:grid sm:grid-cols-3 sm:gap-4">
    <dt className="text-sm font-medium text-gray-500">{label}</dt>
    <dd className={`mt-1 text-sm text-gray-900 sm:mt-0 sm:col-span-2 ${mono ? 'font-mono break-all' : ''}`}>
      {children ?? (value !== undefined && value !== null ? String(value) : <span className="text-gray-400">—</span>)}
    </dd>
  </div>
);

const renderJsonWithSyntaxHighlighting = (jsonStr) => {
  if (!jsonStr) return null;
  const jsonRegex = /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*":?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;
  const parts = [];
  let lastIndex = 0;
  let match;

  while ((match = jsonRegex.exec(jsonStr)) !== null) {
    if (match.index > lastIndex) {
      parts.push(jsonStr.substring(lastIndex, match.index));
    }

    const token = match[0];
    if (token.endsWith(':')) {
      const keyStr = token.slice(0, -1);
      parts.push(
        <span key={match.index} className="text-purple-300 font-semibold">
          {keyStr}
        </span>
      );
      parts.push(':');
    } else if (token.startsWith('"')) {
      parts.push(
        <span key={match.index} className="text-emerald-300">
          {token}
        </span>
      );
    } else if (token === 'true' || token === 'false') {
      parts.push(
        <span key={match.index} className="text-amber-300 font-medium">
          {token}
        </span>
      );
    } else if (token === 'null') {
      parts.push(
        <span key={match.index} className="text-rose-400 italic">
          {token}
        </span>
      );
    } else {
      parts.push(
        <span key={match.index} className="text-sky-300 font-mono">
          {token}
        </span>
      );
    }

    lastIndex = jsonRegex.lastIndex;
  }

  if (lastIndex < jsonStr.length) {
    parts.push(jsonStr.substring(lastIndex));
  }

  return parts;
};

const PAYMENT_EVENT_LABELS = {
  'payment.initiated': 'Payment initiated',
  'payment.created': 'Payment created',
  'payment.quoted': 'Quote generated',
  'payment.validated': 'Payment validated',
  'payment.processing': 'Processing started',
  'payment.submitted': 'Submitted to Stellar',
  'payment.settled': 'Settled on Stellar',
  'payment.completed': 'Payment completed',
  'payment.succeeded': 'Payment succeeded',
  'payment.failed': 'Payment failed',
  'payment.cancelled': 'Payment cancelled',
  'payment.expired': 'Payment expired',
  'payment.reversed': 'Payment reversed',
  'payment.retried': 'Payment retried',
};

const formatEventLabel = (eventType) => PAYMENT_EVENT_LABELS[eventType] || eventType || 'Unknown event';

/**
 * Transaction detail / drill-down page.
 * Route: /transactions/:id
 * Closes #324 — operator can inspect every field of a transaction including
 * the explorer link, route metadata, and the linked user phone.
 * Closes #585 — client-side Stellar Horizon XDR transaction envelope decoder and visualizer.
 */
export default function TransactionDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [tx, setTx] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showRawJson, setShowRawJson] = useState(false);
  const [copied, setCopied] = useState(false);
  const [isDecoderOpen, setIsDecoderOpen] = useState(false);
  const [eventsState, setEventsState] = useState({ id: null, items: [], error: false });

  useEffect(() => {
    const fetchTx = async () => {
      setLoading(true);
      try {
        const res = await getAdminTransaction(id);
        setTx(res.data);
      } catch (err) {
        setError(err.response?.data?.message || err.message || 'Failed to load transaction');
      } finally {
        setLoading(false);
      }
    };
    fetchTx();
  }, [id]);

  useEffect(() => {
    let active = true;
    getTransactionEvents(id)
      .then((res) => {
        if (!active) return;
        const raw = res?.data?.items || res?.data || [];
        const sorted = [...raw].sort(
          (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
        );
        setEventsState({ id, items: sorted, error: false });
      })
      .catch(() => {
        if (!active) return;
        setEventsState({ id, items: [], error: true });
      });
    return () => { active = false; };
  }, [id]);

  const eventsLoading = eventsState.id !== id;
  const eventsError = !eventsLoading && eventsState.error;
  const timelineEvents = eventsLoading ? [] : eventsState.items;

  const handleCopyJson = async (e) => {
    if (e) e.stopPropagation();
    if (!tx) return;
    const jsonString = JSON.stringify(tx, null, 2);
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(jsonString);
      } else {
        const textArea = document.createElement('textarea');
        textArea.value = jsonString;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy JSON payload:', err);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-20" aria-label="Loading transaction">
        <Loader />
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-6">
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="mb-4 text-sm text-primary hover:underline"
        >
          ← Back
        </button>
        <div className="p-4 bg-red-50 text-red-600 border border-red-200 rounded" role="alert">
          {error}
        </div>
      </div>
    );
  }

  if (!tx) return null;

  const rawXdr =
    tx.envelopeXdr ||
    tx.metadata?.envelopeXdr ||
    tx.metadata?.xdr ||
    tx.txEnvelope ||
    '';

  const isTestnet =
    tx.network === 'testnet' ||
    tx.metadata?.network === 'testnet' ||
    (typeof tx.explorerUrl === 'string' && tx.explorerUrl.includes('testnet')) ||
    import.meta.env?.VITE_STELLAR_NETWORK === 'testnet';

  const networkPath = isTestnet ? 'testnet' : 'public';
  const horizonHost = isTestnet ? 'horizon-testnet.stellar.org' : 'horizon.stellar.org';

  const stellarExpertUrl = tx.txHash
    ? `https://stellar.expert/explorer/${networkPath}/tx/${tx.txHash}`
    : tx.explorerUrl || null;

  const horizonUrl = tx.txHash
    ? `https://${horizonHost}/transactions/${tx.txHash}`
    : null;

  return (
    <div className="min-w-0">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-4 min-w-0">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="text-sm text-primary hover:underline flex-shrink-0"
            aria-label="Back to transactions"
          >
            ← Back
          </button>
          <h1 className="text-xl sm:text-2xl font-bold truncate">
            Transaction Detail
          </h1>
          <StatusBadge status={tx.status} />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {stellarExpertUrl && (
            <a
              href={stellarExpertUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg shadow-sm hover:bg-slate-50 transition"
              aria-label="View on Stellar.Expert"
            >
              <ExternalLink className="w-4 h-4 text-slate-500" />
              <span>View on Stellar.Expert</span>
            </a>
          )}
          {horizonUrl && (
            <a
              href={horizonUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg shadow-sm hover:bg-slate-50 transition"
              aria-label="View Horizon JSON"
            >
              <ExternalLink className="w-4 h-4 text-slate-500" />
              <span>View Horizon JSON</span>
            </a>
          )}
          <button
            type="button"
            onClick={() => setIsDecoderOpen(true)}
            className="inline-flex items-center gap-2 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold rounded-xl shadow-sm transition-colors"
            aria-label="Decode Stellar XDR"
          >
            <FileCode className="w-4 h-4" />
            <span>Decode XDR</span>
          </button>
          <button
            type="button"
            onClick={() => exportReceiptPdf(tx)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg shadow-sm hover:bg-slate-50 transition"
            aria-label="Download PDF Receipt"
          >
            <Download className="w-4 h-4 text-slate-500" />
            <span>Download PDF Receipt</span>
          </button>
        </div>
      </div>

      {isDecoderOpen && (
        <Suspense fallback={null}>
          <XdrDecoderModal
            isOpen={isDecoderOpen}
            onClose={() => setIsDecoderOpen(false)}
            initialXdr={rawXdr}
            txHash={tx.txHash || tx._id || tx.id}
          />
        </Suspense>
      )}

      <div className="bg-white dark:bg-slate-900 shadow-sm border border-gray-200 dark:border-slate-800 rounded-xl overflow-hidden">
        {/* Core identifiers */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-b border-gray-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Identifiers</h2>
        </div>
        <dl className="divide-y divide-gray-100 dark:divide-slate-800 px-4">
          <Field label="ID" value={tx._id || tx.id} mono />
          <Field label="Idempotency Key" value={tx.idempotencyKey} mono />
          <Field label="Tx Hash" value={tx.txHash} mono />
          <Field label="Provider Tx ID" value={tx.providerTransactionId} mono />
          <Field label="Explorer">
            <div className="flex flex-wrap items-center gap-2">
              {stellarExpertUrl ? (
                <a
                  href={stellarExpertUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline break-all"
                  aria-label="View on Stellar.Expert"
                >
                  <span>Stellar.Expert ({networkPath})</span>
                  <ExternalLink className="w-3.5 h-3.5 flex-shrink-0" />
                </a>
              ) : null}
              {stellarExpertUrl && horizonUrl ? <span className="text-gray-300 dark:text-slate-600">·</span> : null}
              {horizonUrl ? (
                <a
                  href={horizonUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline break-all"
                  aria-label="View Horizon JSON"
                >
                  <span>Horizon API</span>
                  <ExternalLink className="w-3.5 h-3.5 flex-shrink-0" />
                </a>
              ) : null}
              {!stellarExpertUrl && !horizonUrl && <span className="text-gray-400">—</span>}
            </div>
          </Field>
        </dl>

        {/* Monetary */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-t border-b border-gray-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Amount</h2>
        </div>
        <dl className="divide-y divide-gray-100 dark:divide-slate-800 px-4">
          <Field label="Type">
            <span className="capitalize font-medium text-slate-900 dark:text-slate-100">{tx.type}</span>
          </Field>
          <Field label="Amount">
            <span className="font-bold text-slate-900 dark:text-slate-100">{formatAmountSafe(tx.amount, tx.asset)}</span>
          </Field>
          <Field label="Fiat Amount">
            {tx.fiatAmount
              ? <span className="text-slate-900 dark:text-slate-100">{formatAmountSafe(tx.fiatAmount, tx.fiatCurrency)}</span>
              : <span className="text-gray-400">—</span>}
          </Field>
          <Field label="Quote ID" value={tx.quoteId} mono />
        </dl>

        <PaymentPathVisualizer tx={tx} />

        {/* Routing */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-t border-b border-gray-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Routing</h2>
        </div>
        <dl className="divide-y divide-gray-100 dark:divide-slate-800 px-4">
          <Field label="Rail">
            <span className="capitalize text-slate-900 dark:text-slate-100">{tx.rail || '—'}</span>
          </Field>
          <Field label="Route Type">
            <span className="capitalize text-slate-900 dark:text-slate-100">{tx.routeType || '—'}</span>
          </Field>
          <Field label="Destination" value={tx.destination} mono />
          <Field label="Recipient Phone" value={tx.recipientPhoneNumber} />
        </dl>

        {/* Payout */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-t border-b border-gray-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Payout</h2>
        </div>
        <dl className="divide-y divide-gray-100 dark:divide-slate-800 px-4">
          {tx.metadata?.payout ? (
            <>
              <Field label="Partner" value={tx.metadata.payout.partner} />
              <Field label="Status">
                <PayoutStatusBadge status={tx.metadata.payout.status} />
              </Field>
              <Field label="Reference" value={tx.metadata.payout.reference} mono />
              <Field
                label="Last Update"
                value={tx.metadata.payout.updatedAt ? formatDate(tx.metadata.payout.updatedAt) : null}
              />
              {tx.metadata.payout.failureReason && (
                <Field label="Failure Reason" value={tx.metadata.payout.failureReason} />
              )}
            </>
          ) : (
            <Field label="Payout">
              <span className="text-gray-500">Not applicable</span>
            </Field>
          )}
        </dl>

        {/* Parties */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-t border-b border-gray-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Parties</h2>
        </div>
        <dl className="divide-y divide-gray-100 dark:divide-slate-800 px-4">
          <Field label="Sender Phone">
            {tx.userId?.phoneNumber
              ? (
                <button
                  type="button"
                  onClick={() => navigate(
                    tx.userId?.id || tx.userId?._id
                      ? `/users/${encodeURIComponent(tx.userId.id || tx.userId._id)}`
                      : `/users?phone=${encodeURIComponent(tx.userId.phoneNumber)}`
                  )}
                  className="text-primary hover:underline text-left"
                >
                  {tx.userId.phoneNumber}
                </button>
              )
              : <span className="text-gray-400">—</span>}
          </Field>
          <Field label="User ID" value={typeof tx.userId === 'string' ? tx.userId : tx.userId?.id} mono />
        </dl>

        {/* Timestamps */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-t border-b border-gray-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Timestamps</h2>
        </div>
        <dl className="divide-y divide-gray-100 dark:divide-slate-800 px-4">
          <Field label="Created" value={formatDate(tx.createdAt)} />
          <Field label="Updated" value={formatDate(tx.updatedAt)} />
        </dl>

        {/* Event Timeline */}
        <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-t border-b border-gray-200 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Event Timeline</h2>
        </div>
        <div className="px-4 py-4">
          {eventsLoading ? (
            <p className="text-sm text-gray-500" role="status">Loading timeline events…</p>
          ) : eventsError ? (
            <p className="text-sm text-red-600" role="alert">Unable to load timeline events for this transfer.</p>
          ) : timelineEvents.length === 0 ? (
            <p className="text-sm text-gray-500">No recorded events for this transfer</p>
          ) : (
            <ol className="space-y-3 border-l-2 border-gray-200 dark:border-slate-700 pl-4" aria-label="Transfer event timeline">
              {timelineEvents.map((event) => {
                const eventTxHash = event.payload?.txHash;
                const eventExplorerUrl = eventTxHash
                  ? `https://stellar.expert/explorer/${networkPath}/tx/${eventTxHash}`
                  : null;
                return (
                  <li key={event.id || `${event.eventType}-${event.createdAt}`} className="text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-semibold text-gray-900 dark:text-slate-100">
                        {formatEventLabel(event.eventType)}
                      </span>
                      <span className="text-xs text-gray-500">
                        {event.createdAt ? formatDate(event.createdAt) : '—'}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-3 text-xs text-gray-600 dark:text-gray-400">
                      {event.actorType && <span>Actor: {event.actorType}</span>}
                      {eventExplorerUrl && (
                        <a
                          href={eventExplorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-primary hover:underline font-medium"
                        >
                          <span>View on Stellar.Expert</span>
                          <ExternalLink className="w-3 h-3" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        {/* Metadata */}
        {tx.metadata && Object.keys(tx.metadata).length > 0 && (
          <>
            <div className="px-4 py-3 bg-gray-50 dark:bg-slate-800/60 border-t border-b border-gray-200 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Metadata</h2>
            </div>
            <div className="px-4 py-4">
              <pre className="text-xs font-mono bg-gray-50 dark:bg-slate-950 p-3 rounded border border-gray-200 dark:border-slate-800 overflow-x-auto whitespace-pre-wrap break-all text-slate-800 dark:text-slate-200">
                {JSON.stringify(tx.metadata, null, 2)}
              </pre>
            </div>
          </>
        )}

        {/* Raw JSON Payload (Collapsible) */}
        <div className="border-t border-gray-200">
          <div className="px-4 py-3 bg-gray-50 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setShowRawJson(!showRawJson)}
              className="flex items-center gap-2 text-sm font-semibold text-gray-700 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded"
              aria-expanded={showRawJson}
            >
              <Code className="w-4 h-4 text-gray-500 flex-shrink-0" />
              <span>View Raw JSON</span>
              {showRawJson ? (
                <ChevronUp className="w-4 h-4 text-gray-500 ml-1 flex-shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-gray-500 ml-1 flex-shrink-0" />
              )}
            </button>
            <button
              type="button"
              onClick={handleCopyJson}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1 transition-colors shadow-sm"
              aria-label="Copy JSON"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-green-600" />
                  <span className="text-green-600 font-semibold">Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-gray-500" />
                  <span>Copy JSON</span>
                </>
              )}
            </button>
          </div>
          {showRawJson && (
            <div className="p-4 bg-gray-900 text-gray-100 overflow-x-auto">
              <pre className="text-xs font-mono whitespace-pre-wrap break-all leading-relaxed">
                {renderJsonWithSyntaxHighlighting(JSON.stringify(tx, null, 2))}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

