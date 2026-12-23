import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import CurrencyCalculator from '../components/CurrencyCalculator.jsx';
import { CORRIDORS, CORRIDOR_HUBS } from './corridors.js';
import {
  EXCHANGE_RATES,
  SOURCE_CURRENCIES,
  TARGET_CURRENCIES,
} from './currencyConstants.js';

// Every currency the landing page can name, from the calculator's own lists.
const KNOWN_CODES = new Set([...SOURCE_CURRENCIES, ...TARGET_CURRENCIES].map((c) => c.code));
const ISO_4217_SHAPE = /^[A-Z]{3}$/;
// A flag emoji is two regional indicator symbols (U+1F1E6 to U+1F1FF).
const FLAG_EMOJI = /^[\u{1F1E6}-\u{1F1FF}]{2}$/u;

describe('CORRIDOR_HUBS', () => {
  const hubs = Object.entries(CORRIDOR_HUBS);

  it('keys each hub by its own id', () => {
    for (const [key, hub] of hubs) expect(hub.id).toBe(key);
  });

  it('gives every hub a known currency, a name, a country and a flag', () => {
    for (const [, hub] of hubs) {
      expect(hub.currency, hub.id).toMatch(ISO_4217_SHAPE);
      expect(KNOWN_CODES.has(hub.currency), `${hub.id} uses ${hub.currency}`).toBe(true);
      expect(hub.name.trim(), hub.id).not.toBe('');
      expect(hub.country.trim(), hub.id).not.toBe('');
      expect(hub.flag, hub.id).toMatch(FLAG_EMOJI);
    }
  });

  it('places every hub on the globe with valid coordinates', () => {
    for (const [, hub] of hubs) {
      expect(hub.lat, hub.id).toBeGreaterThanOrEqual(-90);
      expect(hub.lat, hub.id).toBeLessThanOrEqual(90);
      expect(hub.lng, hub.id).toBeGreaterThanOrEqual(-180);
      expect(hub.lng, hub.id).toBeLessThanOrEqual(180);
    }
  });
});

describe('CORRIDORS', () => {
  it('has unique, non-empty ids', () => {
    const ids = CORRIDORS.map((c) => c.id);
    expect(ids.every((id) => typeof id === 'string' && id.trim() !== '')).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('connects two different known hubs', () => {
    const hubs = Object.values(CORRIDOR_HUBS);
    for (const corridor of CORRIDORS) {
      expect(hubs, corridor.id).toContain(corridor.from);
      expect(hubs, corridor.id).toContain(corridor.to);
      expect(corridor.from.id, corridor.id).not.toBe(corridor.to.id);
    }
  });

  it('labels each pair with its two hubs\u2019 currencies', () => {
    for (const corridor of CORRIDORS) {
      expect(corridor.pair, corridor.id).toBe(`${corridor.from.currency} / ${corridor.to.currency}`);
    }
  });

  it('sends from a source currency to a target currency with a published rate', () => {
    const sources = new Set(SOURCE_CURRENCIES.map((c) => c.code));
    const targets = new Set(TARGET_CURRENCIES.map((c) => c.code));
    for (const { id, from, to } of CORRIDORS) {
      expect(sources.has(from.currency), `${id} sends ${from.currency}`).toBe(true);
      expect(targets.has(to.currency), `${id} pays out ${to.currency}`).toBe(true);
      expect(EXCHANGE_RATES[from.currency]?.[to.currency], `${id} rate`).toBeGreaterThan(0);
    }
  });
});

describe('currencyConstants', () => {
  it('lists each currency once with a code, symbol, label and flag', () => {
    const all = [...SOURCE_CURRENCIES, ...TARGET_CURRENCIES];
    expect(new Set(all.map((c) => c.code)).size).toBe(all.length);
    for (const currency of all) {
      expect(currency.code).toMatch(ISO_4217_SHAPE);
      expect(currency.symbol.trim(), currency.code).not.toBe('');
      expect(currency.label.trim(), currency.code).not.toBe('');
      expect(currency.flag, currency.code).toMatch(FLAG_EMOJI);
    }
  });

  it('has a positive rate for every source and target pair', () => {
    for (const { code: source } of SOURCE_CURRENCIES) {
      for (const { code: target } of TARGET_CURRENCIES) {
        expect(EXCHANGE_RATES[source]?.[target], `${source} -> ${target}`).toBeGreaterThan(0);
      }
    }
  });

  it('only stores rates between listed currencies', () => {
    for (const [source, targets] of Object.entries(EXCHANGE_RATES)) {
      expect(KNOWN_CODES.has(source), source).toBe(true);
      for (const target of Object.keys(targets)) expect(KNOWN_CODES.has(target), target).toBe(true);
    }
  });

  it('covers the pair the calculator opens with', () => {
    const { container } = render(createElement(CurrencyCalculator));

    // Read the pair from the rendered rate line ("1 USD = 1,550 NGN"). The
    // selects are no use here: React shows the first option when the state
    // matches none, so an unknown default would still look valid.
    const [, source, target] = container.textContent.match(/1 ([A-Z]{3}) = [\d.,]+ ([A-Z]{3})/) || [];

    expect(SOURCE_CURRENCIES.map((c) => c.code)).toContain(source);
    expect(TARGET_CURRENCIES.map((c) => c.code)).toContain(target);
    expect(EXCHANGE_RATES[source]?.[target]).toBeGreaterThan(0);
  });
});
