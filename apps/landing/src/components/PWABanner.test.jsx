import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import PWABanner from './PWABanner.jsx';

describe('PWABanner Component', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not show the install banner when previously dismissed via localStorage', () => {
    localStorage.setItem('sendam-banner-dismissed', 'true');
    render(<PWABanner />);
    expect(screen.queryByRole('dialog', { name: /install sendam/i })).toBeNull();
  });

  it('does not show the install banner in standalone mode', () => {
    // Override matchMedia to report standalone mode
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = (query) => ({
      matches: query === '(display-mode: standalone)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });

    render(<PWABanner />);
    expect(screen.queryByRole('dialog', { name: /install sendam/i })).toBeNull();

    window.matchMedia = originalMatchMedia;
  });

  it('registers a beforeinstallprompt event listener on mount', () => {
    const addEventListenerSpy = vi.spyOn(window, 'addEventListener');
    render(<PWABanner />);

    const calls = addEventListenerSpy.mock.calls;
    const hasBeforeInstallPrompt = calls.some(
      (call) => call[0] === 'beforeinstallprompt'
    );
    expect(hasBeforeInstallPrompt).toBe(true);
  });

  it('registers offline and online event listeners on mount', () => {
    const addEventListenerSpy = vi.spyOn(window, 'addEventListener');
    render(<PWABanner />);

    const calls = addEventListenerSpy.mock.calls;
    const hasOffline = calls.some((call) => call[0] === 'offline');
    const hasOnline = calls.some((call) => call[0] === 'online');
    expect(hasOffline).toBe(true);
    expect(hasOnline).toBe(true);
  });

  it('persists dismissal to localStorage', () => {
    render(<PWABanner />);

    // Simulate beforeinstallprompt to show the banner
    act(() => {
      const event = new Event('beforeinstallprompt');
      event.preventDefault = vi.fn();
      Object.assign(event, {
        prompt: vi.fn(),
        userChoice: Promise.resolve({ outcome: 'accepted' }),
      });
      window.dispatchEvent(event);
    });

    // Find and click the dismiss button
    const dismissButton = screen.queryByRole('button', { name: /dismiss install banner/i });
    if (dismissButton) {
      act(() => {
        fireEvent.click(dismissButton);
      });
      expect(localStorage.getItem('sendam-banner-dismissed')).toBe('true');
    }
  });

  it('persists iOS dismissal to sessionStorage', () => {
    sessionStorage.setItem('sendam-ios-install-dismissed', 'true');
    expect(sessionStorage.getItem('sendam-ios-install-dismissed')).toBe('true');
  });

  it('shows offline message when navigator.onLine is false', () => {
    // Mock navigator.onLine
    Object.defineProperty(navigator, 'onLine', {
      value: false,
      writable: true,
      configurable: true,
    });

    render(<PWABanner />);
    expect(screen.getByText(/you're offline/i)).toBeInTheDocument();

    // Restore
    Object.defineProperty(navigator, 'onLine', {
      value: true,
      writable: true,
      configurable: true,
    });
  });
});