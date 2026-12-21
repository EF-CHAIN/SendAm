import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Check, Copy, RefreshCw } from 'lucide-react';
import api from '@shared/api';
import Loader from '@shared/Loader';
import { formatCurrency } from '@shared/formatCurrency.js';

const COMPLETE = {
  label: 'Payment complete',
  detail: 'This payment went through.',
  badge: 'bg-emerald-100 text-emerald-800',
};
const PENDING = {
  label: 'Payment in progress',
  detail: 'This payment has not finished yet. Check again in a few minutes.',
  badge: 'bg-amber-50 text-amber-900',
};
const FAILED = {
  label: 'Payment failed',
  detail: 'This payment did not go through.',
  badge: 'bg-red-50 text-red-900',
};
const CANCELLED = {
  label: 'Payment cancelled',
  detail: 'This payment was cancelled before it was sent.',
  badge: 'bg-slate-100 text-slate-800',
};
const REVERSED = {
  label: 'Payment reversed',
  detail: 'This payment was reversed after it was made.',
  badge: 'bg-slate-100 text-slate-800',
};
const UNKNOWN = {
  label: 'Status unavailable',
  detail: 'We cannot tell how this payment ended. Ask the sender or check again later.',
  badge: 'bg-slate-100 text-slate-800',
};

// Same groups as normalizePaymentStatus in apps/api/src/payment/markFailed.js.
const STATUSES = {
  success: COMPLETE,
  settled: COMPLETE,
  completed: COMPLETE,
  resolved: COMPLETE,
  pending: PENDING,
  processing: PENDING,
  submitted: PENDING,
  in_progress: PENDING,
  failed: FAILED,
  rejected: FAILED,
  expired: FAILED,
  cancelled: CANCELLED,
  canceled: CANCELLED,
  superseded: CANCELLED,
  reversed: REVERSED,
};

const EXPLORER = 'https://stellar.expert/explorer/';

function explorerUrl({ transactionHash, receiptUrl, metadata }) {
  if (!transactionHash || transactionHash === 'pending') return null;
  // receiptUrl is the stored explorer link when the payment has one, and it
  // already points at the right network. Otherwise it is this page's own URL.
  if (receiptUrl?.startsWith(EXPLORER)) return receiptUrl;
  const network = ['public', 'mainnet'].includes(metadata?.network) ? 'public' : 'testnet';
  return `${EXPLORER}${network}/tx/${encodeURIComponent(transactionHash)}`;
}

function formatAmount(amount, asset) {
  try {
    return formatCurrency(amount, asset);
  } catch {
    return `${amount} ${asset}`;
  }
}

// `undefined` picks the viewer's own locale; the long time style names the zone.
function formatTime(timestamp) {
  const date = new Date(timestamp);
  if (!timestamp || Number.isNaN(date.getTime())) return 'Not available';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(date);
}

function CopyLinkButton() {
  const [status, setStatus] = useState('idle');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    let next = 'copied';
    try {
      await navigator.clipboard.writeText(window.location.origin + window.location.pathname);
    } catch {
      next = 'failed';
    }
    setStatus(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus('idle'), 3000);
  };

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" onClick={copy} className={BUTTON}>
        {status === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
        Copy link
      </button>
      <span role="status" className="text-sm text-slate-700">
        {status === 'copied' && 'Link copied'}
        {status === 'failed' && 'Could not copy. Copy the link from your address bar.'}
      </span>
    </div>
  );
}

const BUTTON = 'inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 shadow-sm hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';
const CARD = 'rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8';

function ReceiptDetails({ receipt, onRefresh }) {
  const status = STATUSES[receipt.status] || UNKNOWN;
  const explorer = explorerUrl(receipt);
  const rows = [
    ['From', receipt.sender || 'Not available'],
    ['To', receipt.recipient || 'Not available'],
    ['Time', formatTime(receipt.timestamp)],
    ['Receipt ID', receipt.receiptId],
  ];

  return (
    <div className={CARD}>
      <span className={`inline-block rounded-full px-3 py-1 text-sm font-semibold ${status.badge}`}>
        {status.label}
      </span>
      <p className="mt-4 break-words text-3xl font-extrabold text-dark">
        {formatAmount(receipt.amount, receipt.asset)}
      </p>
      <p className="mt-1 text-slate-700">{status.detail}</p>

      <dl className="mt-6">
        {rows.map(([label, value]) => (
          <div key={label} className="border-t border-slate-100 py-3 sm:flex sm:justify-between sm:gap-6">
            <dt className="text-sm text-slate-600">{label}</dt>
            <dd className="break-all text-sm font-medium text-slate-900 sm:text-right">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <CopyLinkButton />
        {status === PENDING && (
          <button type="button" onClick={onRefresh} className={BUTTON}>
            <RefreshCw size={16} aria-hidden="true" />
            Check again
          </button>
        )}
        {explorer && (
          <a href={explorer} target="_blank" rel="noopener noreferrer" className={BUTTON}>
            View on Stellar explorer
          </a>
        )}
      </div>
    </div>
  );
}

export default function Receipt() {
  const { id } = useParams();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState({});
  const request = `${id}:${attempt}`;
  const { receipt, error } = result.request === request ? result : {};

  useEffect(() => {
    let active = true;
    api.get(`/receipts/${encodeURIComponent(id)}`).then(
      (res) => {
        const found = res.data?.data?.receipt;
        if (active) setResult({ request, ...(found ? { receipt: found } : { error: 'failed' }) });
      },
      (err) => {
        // The API answers 400 when the id in the link is malformed.
        const missing = [400, 404].includes(err.response?.status);
        if (active) setResult({ request, error: missing ? 'missing' : 'failed' });
      },
    );
    return () => {
      active = false;
    };
  }, [id, request]);

  const retry = () => setAttempt((n) => n + 1);

  return (
    <div className="container mx-auto max-w-2xl px-4 py-12">
      {/* React hoists this into <head>: receipts should not be indexed. */}
      <meta name="robots" content="noindex" />
      <h1 className="mb-6 text-3xl font-extrabold tracking-tight text-dark">Payment receipt</h1>

      {!receipt && !error && (
        <div className="flex justify-center py-20"><Loader size={36} /></div>
      )}
      {receipt && <ReceiptDetails receipt={receipt} onRefresh={retry} />}
      {error === 'missing' && (
        <div role="alert" className={CARD}>
          <h2 className="text-lg font-bold text-dark">Receipt not found</h2>
          <p className="mt-1 text-slate-700">
            Check that the link is complete, or ask the person who sent it to share it again.
          </p>
        </div>
      )}
      {error === 'failed' && (
        <div role="alert" className={CARD}>
          <h2 className="text-lg font-bold text-dark">Unable to load this receipt</h2>
          <p className="mb-4 mt-1 text-slate-700">
            We could not reach SendAm. This does not mean the payment failed.
          </p>
          <button type="button" onClick={retry} className={BUTTON}>
            <RefreshCw size={16} aria-hidden="true" />
            Try again
          </button>
        </div>
      )}
    </div>
  );
}
