import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_URL,
  GITHUB_URL,
  STELLAR_URL,
  WHATSAPP_COMING_SOON_LABEL,
  WHATSAPP_FALLBACK_HREF,
  isWhatsAppConfigured,
  normalizeAdminUrl,
  normalizeWhatsAppNumber,
  whatsappCta,
  whatsappUrl,
} from './links.js';

describe('whatsappUrl', () => {
  it('falls back to the open wa.me chat when no number is configured', () => {
    // apps/landing/.env.example ships VITE_WHATSAPP_NUMBER unset, and the
    // test environment doesn't set it either, so this exercises the default.
    expect(whatsappUrl('create wallet')).toBe('https://wa.me/?text=create%20wallet');
  });

  it('defaults the message to "create wallet" when called with no arguments', () => {
    expect(whatsappUrl()).toBe('https://wa.me/?text=create%20wallet');
  });

  it('URL-encodes the prefilled message', () => {
    expect(whatsappUrl('send 25000 NGN to Ada')).toBe(
      'https://wa.me/?text=send%2025000%20NGN%20to%20Ada'
    );
  });
});

describe('configured link constants', () => {
  it('exposes an admin URL with a safe local default', () => {
    expect(ADMIN_URL).toBe('http://localhost:3001');
  });

  it('exposes the project GitHub and Stellar links', () => {
    expect(GITHUB_URL).toBe('https://github.com/Gozirimdev/SendAm');
    expect(STELLAR_URL).toBe('https://stellar.org');
  });
});

describe('normalizeAdminUrl', () => {
  it('falls back when the variable is undefined, empty, or blank', () => {
    expect(normalizeAdminUrl(undefined)).toBe('http://localhost:3001');
    expect(normalizeAdminUrl('')).toBe('http://localhost:3001');
    expect(normalizeAdminUrl('   ')).toBe('http://localhost:3001');
  });

  it('trims and keeps a configured URL', () => {
    expect(normalizeAdminUrl('https://admin.sendam.io')).toBe('https://admin.sendam.io');
    expect(normalizeAdminUrl('  https://admin.sendam.io  ')).toBe('https://admin.sendam.io');
  });
});

describe('normalizeWhatsAppNumber', () => {
  it('treats unset, blank, or non-numeric values as not configured', () => {
    for (const value of [undefined, null, '', '   ', 'not-a-number', '+', '12345']) {
      expect(normalizeWhatsAppNumber(value)).toBe('');
    }
  });

  it('keeps digits only from the common international formats', () => {
    expect(normalizeWhatsAppNumber('2348012345678')).toBe('2348012345678');
    expect(normalizeWhatsAppNumber(' +234 801 234 5678 ')).toBe('2348012345678');
    expect(normalizeWhatsAppNumber('+1 (555) 010-0000')).toBe('15550100000');
  });
});

describe('WhatsApp CTA without a configured number', () => {
  it('reports the number as not configured', () => {
    expect(isWhatsAppConfigured).toBe(false);
  });

  it('points the CTA at How it works with the coming-soon label, in the same tab', () => {
    expect(whatsappCta('create wallet')).toEqual({
      configured: false,
      href: WHATSAPP_FALLBACK_HREF,
      label: WHATSAPP_COMING_SOON_LABEL,
      external: false,
    });
    expect(WHATSAPP_FALLBACK_HREF).toBe('#how-it-works');
    expect(WHATSAPP_COMING_SOON_LABEL).toBe('WhatsApp bot coming soon');
  });
});

describe('WhatsApp CTA with a configured number', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const loadWithNumber = async (number) => {
    vi.stubEnv('VITE_WHATSAPP_NUMBER', number);
    vi.resetModules();
    return import('./links.js');
  };

  it('reports the number as configured and deep-links to that chat', async () => {
    const links = await loadWithNumber('+234 801 234 5678');
    expect(links.isWhatsAppConfigured).toBe(true);
    expect(links.whatsappUrl('create wallet')).toBe('https://wa.me/2348012345678?text=create%20wallet');
  });

  it('builds an external CTA with the given label', async () => {
    const links = await loadWithNumber('2348012345678');
    expect(links.whatsappCta('send 10 USDC', 'Start on WhatsApp')).toEqual({
      configured: true,
      href: 'https://wa.me/2348012345678?text=send%2010%20USDC',
      label: 'Start on WhatsApp',
      external: true,
    });
  });

  it('still treats an invalid value as not configured', async () => {
    const links = await loadWithNumber('call us');
    expect(links.isWhatsAppConfigured).toBe(false);
    expect(links.whatsappCta().href).toBe('#how-it-works');
  });
});
