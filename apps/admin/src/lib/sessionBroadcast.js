/**
 * Multi-tab Session Synchronization and Single-Sign-Out manager
 * using BroadcastChannel API ('sendam_admin_session').
 *
 * Broadcasts and listens for:
 * - AUTH_LOGOUT: Operator logged out or session expired in one tab -> triggers immediate redirect to /login across all open tabs.
 * - AUTH_LOGIN: Operator logged in -> synchronizes tokens and active session across tabs.
 * - TOKEN_REFRESH: Session renewed in one tab -> other tabs re-check the shared deadline and clear any warning.
 * - PERMISSIONS_UPDATE: Roles or effective permissions modified.
 *
 * Session timing (last activity, server expiry) lives in localStorage so every
 * tab, including one opened later, reads the same deadline. Without it each tab
 * kept its own idle timer, and a forgotten tab signed out the one in use.
 */

export const SessionEventType = {
  AUTH_LOGOUT: "AUTH_LOGOUT",
  AUTH_LOGIN: "AUTH_LOGIN",
  TOKEN_REFRESH: "TOKEN_REFRESH",
  PERMISSIONS_UPDATE: "PERMISSIONS_UPDATE",
};

const CHANNEL_NAME = "sendam_admin_session";

class SessionBroadcastManager {
  constructor() {
    this.channel = null;
    this.listeners = new Set();
    this._initChannel();
  }

  _initChannel() {
    if (
      typeof window !== "undefined" &&
      typeof window.BroadcastChannel !== "undefined"
    ) {
      try {
        this.channel = new window.BroadcastChannel(CHANNEL_NAME);
        this.channel.onmessage = (event) => {
          const { type, payload } = event.data || {};
          if (type) {
            this._notify(type, payload);
          }
        };
      } catch (err) {
        console.warn("BroadcastChannel initialization failed:", err);
      }
    }
  }

  _notify(type, payload) {
    for (const listener of this.listeners) {
      try {
        listener(type, payload);
      } catch (err) {
        console.error("Error in session broadcast listener:", err);
      }
    }
  }

  /**
   * Broadcast an event to all other open tabs.
   *
   * @param {string} type - Event type from SessionEventType
   * @param {Object} [payload={}] - Associated payload data
   */
  broadcast(type, payload = {}) {
    if (this.channel) {
      try {
        this.channel.postMessage({
          type,
          payload,
          timestamp: Date.now(),
        });
      } catch (err) {
        console.warn(`Failed to broadcast ${type}:`, err);
      }
    }
  }

  /**
   * Subscribe to session broadcast messages.
   *
   * @param {Function} callback - (type, payload) => void
   * @returns {Function} unsubscribe function
   */
  subscribe(callback) {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  /**
   * Closes the broadcast channel.
   */
  close() {
    if (this.channel) {
      try {
        this.channel.close();
      } catch {
        // Channel may already be closed; nothing to do.
      }
      this.channel = null;
    }
    this.listeners.clear();
  }
}

export const sessionBroadcast = new SessionBroadcastManager();

const LAST_ACTIVITY_KEY = "adminLastActivityAt";
const SESSION_EXPIRY_KEY = "adminSessionExpiry";
// Activity events fire many times a second; one write per window is enough.
const ACTIVITY_WRITE_INTERVAL_MS = 5000;

const storage = () => (typeof window !== "undefined" ? window.localStorage : null);

export const getLastActivity = () => Number(storage()?.getItem(LAST_ACTIVITY_KEY)) || 0;

/**
 * Record operator activity for every open tab. Throttled unless `force`.
 */
export const recordActivity = ({ force = false, now = Date.now() } = {}) => {
  const last = getLastActivity();
  if (!force && last <= now && now - last < ACTIVITY_WRITE_INTERVAL_MS) return;
  storage()?.setItem(LAST_ACTIVITY_KEY, String(now));
};

/**
 * Store the server's expiry for this token. Bound to the token so a value left
 * over from an earlier session is never applied to a new one.
 */
export const setSessionExpiry = (token, expiresAt) => {
  if (!token || !expiresAt) return;
  storage()?.setItem(SESSION_EXPIRY_KEY, JSON.stringify({ token, expiresAt }));
};

export const getSessionExpiry = (token) => {
  try {
    const stored = JSON.parse(storage()?.getItem(SESSION_EXPIRY_KEY) || "null");
    if (!token || stored?.token !== token) return null;
    const expiresAt = Date.parse(stored.expiresAt);
    return Number.isFinite(expiresAt) ? expiresAt : null;
  } catch {
    return null;
  }
};

export const clearSessionTiming = () => {
  storage()?.removeItem(LAST_ACTIVITY_KEY);
  storage()?.removeItem(SESSION_EXPIRY_KEY);
};

/**
 * When the session ends: the idle limit counted from the last activity in any
 * tab, or the server expiry for this token if that comes first.
 */
export const getSessionDeadline = (token, idleTimeoutMs) => {
  const idleDeadline = getLastActivity() + idleTimeoutMs;
  const expiresAt = getSessionExpiry(token);
  return expiresAt === null ? idleDeadline : Math.min(idleDeadline, expiresAt);
};
