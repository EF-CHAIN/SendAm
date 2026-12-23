import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONSENT_STORAGE_KEY,
  getStoredConsent,
  hasAnalyticsConsent,
  hasConsentBeenGiven,
  saveConsent,
} from './consentStorage.js';

describe('consentStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns null and false flags before any consent decision is stored', () => {
    expect(getStoredConsent()).toBeNull();
    expect(hasConsentBeenGiven()).toBe(false);
    expect(hasAnalyticsConsent()).toBe(false);
  });

  it('persists preferences, stamps version and ISO timestamp, and dispatches sendam-consent-updated', () => {
    const listener = vi.fn();
    window.addEventListener('sendam-consent-updated', listener);

    const saved = saveConsent({ analytics: true, marketing: false });
    window.removeEventListener('sendam-consent-updated', listener);

    expect(saved).toMatchObject({
      necessary: true,
      analytics: true,
      marketing: false,
      version: '1.0',
    });
    expect(Number.isNaN(Date.parse(saved.timestamp))).toBe(false);
    expect(getStoredConsent()).toEqual(saved);
    expect(hasConsentBeenGiven()).toBe(true);
    expect(hasAnalyticsConsent()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].detail).toEqual(saved);
  });

  it('returns null safely when stored JSON is corrupted', () => {
    localStorage.setItem(CONSENT_STORAGE_KEY, '{corrupted-json');
    expect(getStoredConsent()).toBeNull();
    expect(hasConsentBeenGiven()).toBe(false);
    expect(hasAnalyticsConsent()).toBe(false);
  });

  it('never throws when localStorage throws QuotaExceededError or SecurityError in private browsing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      const err = new DOMException('Storage disabled in private mode', 'SecurityError');
      throw err;
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      const err = new DOMException('Quota exceeded', 'QuotaExceededError');
      throw err;
    });

    expect(() => getStoredConsent()).not.toThrow();
    expect(getStoredConsent()).toBeNull();
    expect(hasConsentBeenGiven()).toBe(false);
    expect(hasAnalyticsConsent()).toBe(false);

    const listener = vi.fn();
    window.addEventListener('sendam-consent-updated', listener);
    let result;
    expect(() => {
      result = saveConsent({ analytics: true, marketing: true });
    }).not.toThrow();
    window.removeEventListener('sendam-consent-updated', listener);

    expect(result).toMatchObject({
      necessary: true,
      analytics: true,
      marketing: true,
      version: '1.0',
    });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
