import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import ProtectedRoute from "./ProtectedRoute";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setToken, removeToken } from "../lib/auth";
import {
  sessionBroadcast,
  SessionEventType,
  getSessionExpiry,
  recordActivity,
  setSessionExpiry,
} from "../lib/sessionBroadcast";
import { adminLogin } from "../lib/adminApi"; // Ensures interceptor is attached
import { server } from "../mocks/server";
import { http, HttpResponse } from "msw";

const TestDashboard = () => <div data-testid="dashboard">Dashboard</div>;
const TestLogin = () => <div data-testid="login-page">Login Page</div>;

const renderApp = (initialRoute = "/") => {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <Routes>
        <Route path="/login" element={<TestLogin />} />
        <Route
          path="/"
          element={
            <ProtectedRoute>
              <TestDashboard />
            </ProtectedRoute>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
};

describe("ProtectedRoute & Session Expiry", () => {
  beforeEach(() => {
    removeToken();
  });

  it("redirects to login if not authenticated", () => {
    renderApp();
    expect(screen.getByTestId("login-page")).toBeInTheDocument();
    expect(screen.queryByTestId("dashboard")).not.toBeInTheDocument();
  });

  it("renders children if authenticated", () => {
    setToken("valid_token");
    renderApp();
    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
    expect(screen.queryByTestId("login-page")).not.toBeInTheDocument();
  });

  it("handles session expiry (401 from API) via adminApi interceptor", async () => {
    setToken("expired_token");

    server.use(
      http.post("*/api/admin/login", () => {
        return HttpResponse.json({ message: "Unauthorized" }, { status: 401 });
      }),
    );

    try {
      await adminLogin("operator@example.com", "wrong");
    } catch (e) {
      console.log("CAUGHT ERROR", e.message, e.response?.status);
    }

    expect(localStorage.getItem("adminToken")).toBeNull();
  });

  it("triggers immediate redirect to login when AUTH_LOGOUT is received via BroadcastChannel", async () => {
    setToken("valid_token");
    const { sessionBroadcast, SessionEventType } =
      await import("../lib/sessionBroadcast");

    renderApp();
    expect(screen.getByTestId("dashboard")).toBeInTheDocument();

    // Simulate incoming cross-tab logout broadcast
    sessionBroadcast._notify(SessionEventType.AUTH_LOGOUT);

    await waitFor(() => {
      expect(screen.getByTestId("login-page")).toBeInTheDocument();
      expect(screen.queryByTestId("dashboard")).not.toBeInTheDocument();
    });
  });
});

// #1177: one deadline shared by every tab. "Another tab" is simulated the way a
// real one acts: it writes the shared activity timestamp or posts a broadcast.
describe("Cross-tab session timing (#1177)", () => {
  const MINUTE = 60 * 1000;
  const advance = (ms) => act(async () => {
    vi.advanceTimersByTime(ms);
  });
  const banner = () => screen.queryByTestId("session-expiry-banner");

  beforeEach(() => {
    removeToken({ broadcast: false });
    localStorage.clear();
    setToken("valid_token", { broadcast: false });
    // Only the session clock is faked; MSW keeps its real timers.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows a banner two minutes before the end and leaves the page usable", async () => {
    renderApp();

    await advance(13 * MINUTE - 1000);
    expect(banner()).not.toBeInTheDocument();

    await advance(1000);
    expect(banner()).toHaveTextContent("logged out in 2:00");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stay Logged In" })).toBeInTheDocument();
  });

  it("keeps an idle tab signed in while another tab is in use", async () => {
    const logout = vi.fn();
    server.use(http.post("*/api/admin/logout", () => {
      logout();
      return HttpResponse.json({ success: true });
    }));
    renderApp();

    await advance(10 * MINUTE);
    recordActivity({ force: true }); // the operator types in another tab
    await advance(10 * MINUTE);

    expect(banner()).not.toBeInTheDocument();
    expect(screen.getByTestId("dashboard")).toBeInTheDocument();
    expect(logout).not.toHaveBeenCalled();
  });

  it("clears the banner when there is activity in another tab", async () => {
    renderApp();
    await advance(13 * MINUTE + 30 * 1000);
    expect(banner()).toBeInTheDocument();

    recordActivity({ force: true });
    await advance(1000);
    expect(banner()).not.toBeInTheDocument();
  });

  it("signs every tab out after 15 minutes with no activity anywhere", async () => {
    const broadcast = vi.spyOn(sessionBroadcast, "broadcast");
    renderApp();

    await advance(15 * MINUTE);

    await waitFor(() => expect(screen.getByTestId("login-page")).toBeInTheDocument());
    expect(localStorage.getItem("adminToken")).toBeNull();
    expect(broadcast).toHaveBeenCalledWith(SessionEventType.AUTH_LOGOUT);
  });

  it("Stay Logged In renews, stores the new expiry and tells the other tabs", async () => {
    const expiresAt = new Date(Date.now() + 12 * 60 * MINUTE).toISOString();
    server.use(http.post("*/api/admin/session/renew", () => (
      HttpResponse.json({ data: { token: "renewed_token", expiresAt } })
    )));
    const broadcast = vi.spyOn(sessionBroadcast, "broadcast");
    renderApp();
    await advance(13 * MINUTE);

    fireEvent.click(screen.getByRole("button", { name: "Stay Logged In" }));

    await waitFor(() => expect(banner()).not.toBeInTheDocument());
    expect(broadcast).toHaveBeenCalledWith(SessionEventType.TOKEN_REFRESH, { expiresAt });
    expect(getSessionExpiry("renewed_token")).toBe(Date.parse(expiresAt));

    // The idle clock restarted at the click.
    await advance(12 * MINUTE);
    expect(banner()).not.toBeInTheDocument();
  });

  it("clears the banner as soon as another tab renews", async () => {
    renderApp();
    await advance(13 * MINUTE);
    expect(banner()).toBeInTheDocument();

    // What the renewing tab does: record activity, then broadcast.
    recordActivity({ force: true });
    act(() => {
      sessionBroadcast._notify(SessionEventType.TOKEN_REFRESH, { expiresAt: null });
    });

    expect(banner()).not.toBeInTheDocument();
  });

  it("warns before the server expiry even while the operator is active", async () => {
    setSessionExpiry("valid_token", new Date(Date.now() + 5 * MINUTE).toISOString());
    renderApp();

    await advance(2 * MINUTE);
    recordActivity({ force: true });
    await advance(MINUTE);

    expect(banner()).toHaveTextContent("logged out in 2:00");
  });
});
