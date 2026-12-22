// Real transfer status for the simulator (#1278). Everything the inspector and
// the status card show about a payment comes from GET /api/sim/transfers/:phone,
// never from local timers.
import { PaymentEvent, PaymentState } from './engine/paymentStateMachine';

/** How often the simulator re-reads a transfer while it is still pending. */
export const TRANSFER_POLL_INTERVAL_MS = 2000;

const SETTLED = new Set(['success', 'completed', 'settled', 'confirmed']);
const FAILED = new Set(['failed', 'rejected', 'reversed', 'expired', 'cancelled', 'canceled', 'error']);

/** 'settled', 'failed' or 'pending' for any status string the API returns. */
export function transferPhase(status) {
  const value = String(status || '').toLowerCase();
  if (SETTLED.has(value)) return 'settled';
  if (FAILED.has(value)) return 'failed';
  return 'pending';
}

export function isTransferPending(transfer) {
  return Boolean(transfer) && transferPhase(transfer.status) === 'pending';
}

/** Plain words for the status card. */
export function transferStatusLabel(status) {
  const phase = transferPhase(status);
  if (phase === 'settled') return 'Settled';
  if (phase === 'failed') return 'Failed';
  const value = String(status || '').toLowerCase();
  if (value === 'processing' || value === 'submitted' || value === 'submitting') return 'Sending';
  return 'Pending';
}

/** Only transfers made during this simulator session, newest first. */
export function transfersSince(transfers, sinceIso) {
  const since = sinceIso ? new Date(sinceIso).getTime() : 0;
  return (Array.isArray(transfers) ? transfers : [])
    .filter((transfer) => new Date(transfer.createdAt).getTime() >= since)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

const BEFORE_AUTHORIZE = [PaymentState.AWAITING_PIN, PaymentState.RATE_QUOTED];
const IN_FLIGHT = [PaymentState.AUTHORIZING, PaymentState.SUBMITTING, PaymentState.SETTLING_STELLAR];

/**
 * The state machine events that move the inspector to where the backend says
 * the transfer is. Returns [] when the inspector is already there, or is not
 * following a payment at all.
 */
export function machineEventsForTransfer(transfer, state) {
  if (!transfer) return [];
  const phase = transferPhase(transfer.status);
  const before = BEFORE_AUTHORIZE.includes(state);
  const inFlight = IN_FLIGHT.includes(state);
  if (!before && !inFlight) return [];

  if (phase === 'pending') {
    if (before) return [[PaymentEvent.AUTHORIZE], [PaymentEvent.SUBMIT]];
    return state === PaymentState.AUTHORIZING ? [[PaymentEvent.SUBMIT]] : [];
  }
  const final = phase === 'settled'
    ? [PaymentEvent.STELLAR_SUCCESS, { txHash: transfer.txHash || undefined }]
    : [PaymentEvent.STELLAR_FAILED, { error: `Transfer ${transfer.status}` }];
  return before ? [[PaymentEvent.AUTHORIZE], final] : [final];
}
