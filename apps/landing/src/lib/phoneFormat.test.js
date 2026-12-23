import { describe, expect, it } from 'vitest';
import { COUNTRY_PRESETS, formatE164 } from './phoneFormat.js';

const presetByCode = (code) => COUNTRY_PRESETS.find((c) => c.code === code);

describe('phoneFormat', () => {
  it('exposes complete African, UK/European, and US country presets with matching validation regexes', () => {
    const codes = COUNTRY_PRESETS.map((c) => c.code);
    expect(codes).toEqual(expect.arrayContaining(['NG', 'GH', 'KE', 'GB', 'US']));

    for (const preset of COUNTRY_PRESETS) {
      expect(preset.flag.trim().length).toBeGreaterThan(0);
      expect(preset.name.trim().length).toBeGreaterThan(0);
      expect(preset.dialCode).toMatch(/^\+\d+$/);
      expect(preset.placeholder.startsWith(preset.dialCode)).toBe(true);

      const compactPlaceholder = preset.placeholder.replace(/\s+/g, '');
      expect(preset.regex.test(compactPlaceholder)).toBe(true);
    }
  });

  it('formats Nigerian, Ghanaian, and Kenyan numbers and strips duplicate dial-code prefixes', () => {
    const ng = presetByCode('NG');
    const gh = presetByCode('GH');
    const ke = presetByCode('KE');

    expect(formatE164('8012345678', ng)).toBe('+234 801 234 5678');
    expect(formatE164('+2348012345678', ng)).toBe('+234 801 234 5678');

    expect(formatE164('241987654', gh)).toBe('+233 24 198 7654');
    expect(formatE164('+233 24-198-7654', gh)).toBe('+233 24 198 7654');

    expect(formatE164('712345678', ke)).toBe('+254 712 345 678');
    expect(formatE164('254712345678', ke)).toBe('+254 712 345 678');
  });

  it('formats UK and US numbers with national spacing and handles partial, empty, or overlong inputs', () => {
    const gb = presetByCode('GB');
    const us = presetByCode('US');

    expect(formatE164('7911123456', gb)).toBe('+44 7911 123 456');
    expect(formatE164('+447911123456', gb)).toBe('+44 7911 123 456');

    expect(formatE164('(202) 555-0123', us)).toBe('+1 202 555 0123');
    expect(formatE164('+1 202 555 0123', us)).toBe('+1 202 555 0123');

    // Empty or non-digit input returns just the dialCode
    expect(formatE164('', us)).toBe('+1');
    expect(formatE164('---', gb)).toBe('+44');
    expect(formatE164('+234', presetByCode('NG'))).toBe('+234');

    // Overlong input is capped cleanly
    expect(formatE164('202555012399999', us)).toBe('+1 202 555 0123');
  });
});
