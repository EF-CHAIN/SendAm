import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  sessionBroadcast,
  SessionEventType,
  clearSessionTiming,
  getLastActivity,
  getSessionDeadline,
  getSessionExpiry,
  recordActivity,
  setSessionExpiry,
} from "./sessionBroadcast";

describe("sessionBroadcast multi-tab synchronization", () => {
  beforeEach(() => {
    sessionBroadcast.close();
  });

  it("allows subscribing and receiving broadcast events", () => {
    const listener = vi.fn();
    const unsubscribe = sessionBroadcast.subscribe(listener);

    sessionBroadcast._notify(SessionEventType.AUTH_LOGOUT, {
      reason: "session_expired",
    });

    expect(listener).toHaveBeenCalledWith(SessionEventType.AUTH_LOGOUT, {
      reason: "session_expired",
    });

    unsubscribe();
    sessionBroadcast._notify(SessionEventType.AUTH_LOGIN, {
      token: "new_token",
    });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("broadcasts AUTH_LOGIN and AUTH_LOGOUT across channels", () => {
    // In node/JSDOM mock, verifying postMessage invocation
    const mockPostMessage = vi.fn();
    sessionBroadcast.channel = { postMessage: mockPostMessage, close: vi.fn() };

    sessionBroadcast.broadcast(SessionEventType.AUTH_LOGOUT);
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: SessionEventType.AUTH_LOGOUT,
        timestamp: expect.any(Number),
      }),
    );

    sessionBroadcast.broadcast(SessionEventType.AUTH_LOGIN, {
      token: "jwt_123",
    });
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: SessionEventType.AUTH_LOGIN,
        payload: { token: "jwt_123" },
      }),
    );
  });
});

describe("shared session timing (#1177)", () => {
  const IDLE = 15 * 60 * 1000;
  const T0 = Date.parse("2026-12-19T10:00:00.000Z");

  beforeEach(() => {
    localStorage.clear();
  });

  it("records activity in storage every tab reads, at most once per 5 seconds", () => {
    recordActivity({ now: T0 });
    expect(localStorage.getItem("adminLastActivityAt")).toBe(String(T0));

    recordActivity({ now: T0 + 4000 });
    expect(getLastActivity()).toBe(T0);

    recordActivity({ now: T0 + 5000 });
    expect(getLastActivity()).toBe(T0 + 5000);

    recordActivity({ now: T0 + 5001, force: true });
    expect(getLastActivity()).toBe(T0 + 5001);
  });

  it("ends the session at the idle limit from the latest activity in any tab", () => {
    recordActivity({ now: T0, force: true });
    expect(getSessionDeadline("tok", IDLE)).toBe(T0 + IDLE);

    // Another tab writes the same key.
    localStorage.setItem("adminLastActivityAt", String(T0 + 60000));
    expect(getSessionDeadline("tok", IDLE)).toBe(T0 + 60000 + IDLE);
  });

  it("uses the server expiry when it comes before the idle limit", () => {
    recordActivity({ now: T0, force: true });
    setSessionExpiry("tok", new Date(T0 + 60000).toISOString());

    expect(getSessionExpiry("tok")).toBe(T0 + 60000);
    expect(getSessionDeadline("tok", IDLE)).toBe(T0 + 60000);
  });

  it("ignores an expiry stored for a different token", () => {
    recordActivity({ now: T0, force: true });
    setSessionExpiry("old_token", new Date(T0 - 1000).toISOString());

    expect(getSessionExpiry("new_token")).toBeNull();
    expect(getSessionDeadline("new_token", IDLE)).toBe(T0 + IDLE);
  });

  it("clears both values on sign-out", () => {
    recordActivity({ now: T0, force: true });
    setSessionExpiry("tok", new Date(T0).toISOString());

    clearSessionTiming();

    expect(getLastActivity()).toBe(0);
    expect(getSessionExpiry("tok")).toBeNull();
  });
});
