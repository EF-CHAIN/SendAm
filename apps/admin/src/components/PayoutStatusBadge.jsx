import {
  CheckCircle2,
  CircleDashed,
  Clock,
  HelpCircle,
  Loader2,
  RotateCcw,
  XCircle,
} from 'lucide-react';

// Mirrors StatusBadge.jsx: status is conveyed with text, icon, and AAA-contrast colour.
const PAYOUT_STATUS_STYLES = {
  not_started: {
    label: 'Not started',
    container: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200',
    Icon: CircleDashed,
  },
  pending: {
    label: 'Pending',
    container: 'bg-yellow-100 dark:bg-yellow-950/50 text-yellow-900 dark:text-yellow-300',
    Icon: Clock,
  },
  processing: {
    label: 'Processing',
    container: 'bg-sky-100 dark:bg-sky-950/50 text-sky-900 dark:text-sky-300',
    Icon: Loader2,
  },
  paid: {
    label: 'Paid',
    container: 'bg-green-100 dark:bg-green-950/50 text-green-900 dark:text-green-300',
    Icon: CheckCircle2,
  },
  failed: {
    label: 'Failed',
    container: 'bg-red-100 dark:bg-red-950/50 text-red-900 dark:text-red-300',
    Icon: XCircle,
  },
  returned: {
    label: 'Returned',
    container: 'bg-amber-100 dark:bg-amber-950/50 text-amber-900 dark:text-amber-300',
    Icon: RotateCcw,
  },
};

const UNKNOWN_STYLE = {
  container: 'bg-gray-100 dark:bg-slate-800 text-gray-800 dark:text-gray-200',
  Icon: HelpCircle,
};

export default function PayoutStatusBadge({ status }) {
  const key = typeof status === 'string' && status ? status.toLowerCase() : undefined;
  const style = PAYOUT_STATUS_STYLES[key] || UNKNOWN_STYLE;
  const Icon = style.Icon;
  const text = style.label || (status ? String(status) : 'Unknown');

  return (
    <span
      className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-full ${style.container}`}
      data-payout-status={key ?? 'unknown'}
    >
      <Icon size={12} aria-hidden="true" data-testid="payout-status-icon" />
      {text}
    </span>
  );
}
