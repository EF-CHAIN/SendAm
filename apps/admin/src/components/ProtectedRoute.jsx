import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { getToken, isAuthenticated, setToken, removeToken } from "@/lib/auth";
import {
  sessionBroadcast,
  SessionEventType,
  clearSessionTiming,
  getSessionDeadline,
  recordActivity,
  setSessionExpiry,
} from "@/lib/sessionBroadcast";
import { adminLogout, renewAdminSession } from "@/lib/adminApi";

const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
// The banner shows this long before the session ends and leaves the page usable.
const WARNING_MS = 2 * 60 * 1000;
const ACTIVITY_EVENTS = ["mousemove", "mousedown", "keydown", "touchstart", "scroll"];

const formatCountdown = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

export default function ProtectedRoute({ children }) {
  const navigate = useNavigate();
  const [authed, setAuthed] = useState(() => isAuthenticated());
  // Seconds left once inside the warning window, otherwise null.
  const [warningSeconds, setWarningSeconds] = useState(null);

  useEffect(() => {
    // Synchronize authentication status with localStorage and other tabs.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- re-sync with localStorage on mount
    setAuthed(isAuthenticated());

    const unsubscribe = sessionBroadcast.subscribe((type, payload) => {
      if (type === SessionEventType.AUTH_LOGOUT) {
        removeToken({ broadcast: false });
        setAuthed(false);
        navigate("/login");
      } else if (type === SessionEventType.AUTH_LOGIN && payload?.token) {
        setToken(payload.token, { broadcast: false });
        setAuthed(true);
      }
    });

    return () => unsubscribe();
  }, [navigate]);

  useEffect(() => {
    if (!authed) {
      navigate("/login");
    }
  }, [authed, navigate]);

  useEffect(() => {
    if (!authed) return undefined;

    // Opening an admin page is activity, and it replaces any timestamp left
    // over from an earlier session.
    recordActivity({ force: true });
    let expiring = false;

    const expireSession = async () => {
      try {
        await adminLogout();
      } catch {
        // Clear the local session even if the server is unreachable.
      } finally {
        removeToken();
        clearSessionTiming();
        setAuthed(false);
        navigate("/login", { replace: true });
      }
    };

    // Every tab reads the same deadline, so activity in one tab keeps the
    // others signed in and they all warn and expire together.
    const checkDeadline = () => {
      if (expiring) return;
      const remaining = getSessionDeadline(getToken(), IDLE_TIMEOUT_MS) - Date.now();
      if (remaining <= 0) {
        expiring = true;
        setWarningSeconds(null);
        expireSession();
        return;
      }
      setWarningSeconds(remaining <= WARNING_MS ? Math.ceil(remaining / 1000) : null);
    };

    const onActivity = () => recordActivity();
    ACTIVITY_EVENTS.forEach((eventName) => window.addEventListener(eventName, onActivity, { passive: true }));
    const interval = window.setInterval(checkDeadline, 1000);
    const unsubscribe = sessionBroadcast.subscribe((type) => {
      if (type === SessionEventType.TOKEN_REFRESH) checkDeadline();
    });

    return () => {
      window.clearInterval(interval);
      ACTIVITY_EVENTS.forEach((eventName) => window.removeEventListener(eventName, onActivity));
      unsubscribe();
    };
  }, [authed, navigate]);

  const stayLoggedIn = async () => {
    try {
      const session = await renewAdminSession();
      setSessionExpiry(session?.token, session?.expiresAt);
      recordActivity({ force: true });
      setWarningSeconds(null);
      sessionBroadcast.broadcast(SessionEventType.TOKEN_REFRESH, { expiresAt: session?.expiresAt ?? null });
    } catch {
      removeToken();
      clearSessionTiming();
      setAuthed(false);
      navigate("/login", { replace: true });
    }
  };

  if (!authed) return null;

  return (
    <>
      {children}
      {warningSeconds !== null && (
        <div
          role="region"
          aria-labelledby="session-expiry-title"
          data-testid="session-expiry-banner"
          className="fixed inset-x-0 bottom-0 z-[1000] flex flex-wrap items-center justify-between gap-3 border-t border-amber-300 bg-amber-50 px-4 py-3 text-slate-900 shadow-lg"
        >
          <div>
            <p id="session-expiry-title" role="alert" className="font-semibold">
              Your session is about to end.
            </p>
            <p className="text-sm">
              You will be logged out in <strong>{formatCountdown(warningSeconds)}</strong>. Activity in any admin tab keeps you signed in.
            </p>
          </div>
          <button
            type="button"
            onClick={stayLoggedIn}
            className="rounded-lg bg-slate-900 px-4 py-2 font-medium text-white"
          >
            Stay Logged In
          </button>
        </div>
      )}
    </>
  );
}
