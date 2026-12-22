import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchTransfers } from './api';
import * as transferStatus from './transferStatus';

/**
 * Reads this session's transfers from the API (#1278). `refresh()` is called
 * after every reply; while any transfer is pending it keeps polling, and it
 * stops once they are all settled or failed.
 */
export default function useTransferStatus(phoneNumber) {
  const [transfers, setTransfers] = useState([]);
  const sinceRef = useRef(null);
  const timerRef = useRef(null);
  const activeRef = useRef(false);

  useEffect(() => {
    activeRef.current = Boolean(phoneNumber);
    sinceRef.current = phoneNumber ? new Date().toISOString() : null;
    setTransfers([]);
    return () => {
      activeRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [phoneNumber]);

  const refresh = useCallback(async () => {
    if (!phoneNumber || !activeRef.current) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;

    let keepPolling = false;
    try {
      const recent = transferStatus.transfersSince(await fetchTransfers(phoneNumber), sinceRef.current);
      if (!activeRef.current) return;
      setTransfers(recent);
      keepPolling = recent.some(transferStatus.isTransferPending);
    } catch {
      // A failed read keeps the last known state; try again only if something was pending.
      keepPolling = true;
    }
    if (keepPolling && activeRef.current) {
      timerRef.current = setTimeout(refresh, transferStatus.TRANSFER_POLL_INTERVAL_MS);
    }
  }, [phoneNumber]);

  return { transfers, latest: transfers[0] ?? null, refresh };
}
