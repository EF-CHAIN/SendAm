import { describe, expect, it } from 'vitest';
import { CORRIDORS, CORRIDOR_HUBS } from './corridors.js';
import {
  EXCHANGE_RATES,
  PRESET_AMOUNTS,
  SOURCE_CURRENCIES,
  TARGET_CURRENCIES,
  getExchangeRate,
} from './currencyConstants.js';

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

describe('corridors and currencyConstants', () => {
  it('defines valid hub metadata with 3-letter ISO currency codes, non-empty labels, flags, and bounded coordinates', () => {
    const hubEntries = Object.entries(CORRIDOR_HUBS);
    expect(hubEntries.length).toBeGreaterThan(0);

    for (const [key, hub] of hubEntries) {
      expect(hub.id).toBe(key);
      expect(hub.name.trim().length).toBeGreaterThan(0);
      expect(hub.country.trim().length).toBeGreaterThan(0);
      expect(hub.flag.trim().length).toBeGreaterThan(0);
      expect(hub.currency).toMatch(ISO_CURRENCY_RE);
      expect(hub.lat).toBeGreaterThanOrEqual(-90);
      expect(hub.lat).toBeLessThanOrEqual(90);
      expect(hub.lng).toBeGreaterThanOrEqual(-180);
      expect(hub.lng).toBeLessThanOrEqual(180);
    }
  });

  it('ensures every corridor has a unique ID, valid ISO currency codes, non-empty labels, and published FX rates', () => {
    expect(CORRIDORS.length).toBeGreaterThan(0);
    const ids = new Set();

    for (const corridor of CORRIDORS) {
      expect(corridor.id.trim().length).toBeGreaterThan(0);
      expect(ids.has(corridor.id)).toBe(false);
      ids.add(corridor.id);

      expect(corridor.from).toBeDefined();
      expect(corridor.to).toBeDefined();
      expect(corridor.from.currency).toMatch(ISO_CURRENCY_RE);
      expect(corridor.to.currency).toMatch(ISO_CURRENCY_RE);
      expect(corridor.from.name.trim().length).toBeGreaterThan(0);
      expect(corridor.to.name.trim().length).toBeGreaterThan(0);

      expect(corridor.pair).toBe(`${corridor.from.currency} / ${corridor.to.currency}`);
      expect(corridor.avgSpeed.trim().length).toBeGreaterThan(0);
      expect(corridor.fee.trim().length).toBeGreaterThan(0);
      expect(corridor.rail.trim().length).toBeGreaterThan(0);
      expect(corridor.status.trim().length).toBeGreaterThan(0);

      expect(EXCHANGE_RATES[corridor.from.currency]?.[corridor.to.currency]).toBeGreaterThan(0);
    }
  });

  it('includes the CurrencyCalculator default USD -> NGN pair and complete metadata on all source and target currencies', () => {
    const sourceCodes = SOURCE_CURRENCIES.map((c) => c.code);
    const targetCodes = TARGET_CURRENCIES.map((c) => c.code);

    expect(sourceCodes).toContain('USD');
    expect(targetCodes).toContain('NGN');
    expect(EXCHANGE_RATES.USD?.NGN).toBeGreaterThan(0);
    expect(PRESET_AMOUNTS).toContain(100);

    for (const currency of [...SOURCE_CURRENCIES, ...TARGET_CURRENCIES]) {
      expect(currency.code).toMatch(ISO_CURRENCY_RE);
      expect(currency.symbol.trim().length).toBeGreaterThan(0);
      expect(currency.label.trim().length).toBeGreaterThan(0);
      expect(currency.flag.trim().length).toBeGreaterThan(0);
    }
  });

  it('resolves direct, reciprocal, identical, and unknown pairs in getExchangeRate', () => {
    expect(getExchangeRate('USD', 'NGN')).toBe(EXCHANGE_RATES.USD.NGN);
    expect(getExchangeRate('NGN', 'USD')).toBeCloseTo(1 / EXCHANGE_RATES.USD.NGN, 10);
    expect(getExchangeRate('USD', 'USD')).toBe(1);
    expect(getExchangeRate('', 'NGN')).toBe(1);
    expect(getExchangeRate('JPY', 'ZAR')).toBe(1);
  });
});
