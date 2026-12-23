import { describe, expect, it } from 'vitest';
import { maskPhoneNumber } from './maskPhoneNumber.js';

describe('maskPhoneNumber', () => {
  it('returns an empty string for null, undefined, or empty inputs', () => {
    expect(maskPhoneNumber('')).toBe('');
    expect(maskPhoneNumber(null)).toBe('');
    expect(maskPhoneNumber(undefined)).toBe('');
  });

  it('masks middle digits on E.164 international phone numbers while preserving country prefix and last 4 digits', () => {
    const maskedNg = maskPhoneNumber('+2348012344219');
    expect(maskedNg).toBe('+234 ••• ••• 4219');
    expect(maskedNg).not.toContain('801');
    expect(maskedNg).not.toContain('2344');

    const maskedKe = maskPhoneNumber('+254712987654');
    expect(maskedKe).toBe('+254 ••• ••• 7654');
    expect(maskedKe).not.toContain('712');
    expect(maskedKe).not.toContain('987');

    const maskedGh = maskPhoneNumber('  +233 24 198 7654  ');
    expect(maskedGh).toBe('+233 ••• ••• 7654');
    expect(maskedGh).not.toContain('198');
  });

  it('masks national phone numbers without exposing any middle digits or country prefix', () => {
    const maskedNational = maskPhoneNumber('08012344219');
    expect(maskedNational).toBe('••• ••• 4219');
    expect(maskedNational).not.toContain('080');
    expect(maskedNational).not.toContain('123');
  });

  it('fully masks short numbers below the 8-digit safety threshold', () => {
    expect(maskPhoneNumber('1234567')).toBe('•••');
    expect(maskPhoneNumber('+123456')).toBe('•••');
    expect(maskPhoneNumber('999')).toBe('•••');
    expect(maskPhoneNumber('---')).toBe('•••');
  });

  it('partially masks numbers starting right at the 8-digit threshold', () => {
    expect(maskPhoneNumber('12345678')).toBe('••• ••• 5678');
    expect(maskPhoneNumber('+12345678')).toBe('+123 ••• ••• 5678');
  });

  it('returns the trimmed original number when isRevealed is truthy', () => {
    expect(maskPhoneNumber('+2348012344219', true)).toBe('+2348012344219');
    expect(maskPhoneNumber('  08012344219  ', true)).toBe('08012344219');
  });
});
