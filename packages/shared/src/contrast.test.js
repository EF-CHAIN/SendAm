import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WCAG_AA_NORMAL_TEXT,
  contrastRatio,
  findLowContrastElements,
  parseRgb,
  relativeLuminance,
  startDevContrastCheck,
} from './contrast.js';

describe('contrast WCAG helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('exposes the standard WCAG AA 4.5:1 normal-text threshold', () => {
    expect(WCAG_AA_NORMAL_TEXT).toBe(4.5);
  });

  it('computes relative luminance for 3-digit and 6-digit hex values and handles malformed hex gracefully', () => {
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 5);
    expect(relativeLuminance('#000')).toBeCloseTo(0, 5);
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 5);
    expect(relativeLuminance('#fff')).toBeCloseTo(1, 5);
    expect(relativeLuminance('  #808080  ')).toBeGreaterThan(0.2);
    expect(Number.isNaN(relativeLuminance('#zzzzzz'))).toBe(true);
    expect(Number.isNaN(relativeLuminance('not-a-hex'))).toBe(true);
  });

  it('calculates WCAG AA and AAA contrast ratios symmetrically', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 2);
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 2);
    expect(contrastRatio('#1e293b', '#1e293b')).toBeCloseTo(1, 5);

    // Passes AA (>= 4.5) and AAA (>= 7.0)
    expect(contrastRatio('#0f172a', '#ffffff')).toBeGreaterThanOrEqual(7.0);

    // Passes AA (>= 4.5) but below AAA (< 7.0)
    const midRatio = contrastRatio('#595959', '#ffffff');
    expect(midRatio).toBeGreaterThanOrEqual(7.0);
    const aaOnly = contrastRatio('#757575', '#ffffff');
    expect(aaOnly).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
    expect(aaOnly).toBeLessThan(7.0);

    // Fails AA (< 4.5)
    expect(contrastRatio('#94a3b8', '#ffffff')).toBeLessThan(WCAG_AA_NORMAL_TEXT);
  });

  it('parses rgb() and rgba() strings and returns null for unsupported CSS tokens', () => {
    expect(parseRgb('rgb(15, 23, 42)')).toEqual({ r: 15, g: 23, b: 42, a: 1 });
    expect(parseRgb('rgba(255, 128, 0, 0.5)')).toEqual({ r: 255, g: 128, b: 0, a: 0.5 });
    expect(parseRgb('rgb(10 20 30 / 25%)')).toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
    expect(parseRgb('transparent')).toBeNull();
    expect(parseRgb('oklch(0.7 0.1 180)')).toBeNull();
    expect(parseRgb('')).toBeNull();
  });

  it('identifies low-contrast text elements while skipping hidden, transparent, or high-contrast nodes', () => {
    const container = document.createElement('div');
    container.style.backgroundColor = 'rgb(255, 255, 255)';

    const bad = document.createElement('p');
    bad.id = 'low-contrast-copy';
    bad.style.color = 'rgb(200, 200, 200)';
    bad.textContent = 'Hard to read text';

    const good = document.createElement('span');
    good.id = 'high-contrast-copy';
    good.style.color = 'rgb(15, 23, 42)';
    good.textContent = 'Clear accessible text';

    const hidden = document.createElement('p');
    hidden.style.display = 'none';
    hidden.style.color = 'rgb(240, 240, 240)';
    hidden.textContent = 'Hidden low contrast';

    container.append(bad, good, hidden);
    document.body.appendChild(container);

    const aaFailures = findLowContrastElements(container);
    expect(aaFailures).toHaveLength(1);
    expect(aaFailures[0].description).toBe('p#low-contrast-copy');
    expect(aaFailures[0].required).toBe(WCAG_AA_NORMAL_TEXT);
    expect(aaFailures[0].ratio).toBeLessThan(WCAG_AA_NORMAL_TEXT);

    const aaaFailures = findLowContrastElements(container, { threshold: 21 });
    expect(aaaFailures.map((f) => f.description)).toContain('span#high-contrast-copy');
  });

  it('runs startDevContrastCheck only in devMode and supports timer cleanup', () => {
    vi.useFakeTimers();
    const logger = {
      groupCollapsed: vi.fn(),
      warn: vi.fn(),
      groupEnd: vi.fn(),
    };

    expect(startDevContrastCheck({ devMode: false, logger })).toBeNull();

    const root = document.createElement('div');
    root.style.backgroundColor = 'rgb(255, 255, 255)';
    const low = document.createElement('span');
    low.style.color = 'rgb(210, 210, 210)';
    low.textContent = 'Failing dev node';
    root.appendChild(low);
    document.body.appendChild(root);

    const stop = startDevContrastCheck({ root, delay: 250, devMode: true, logger });
    expect(typeof stop).toBe('function');

    vi.advanceTimersByTime(250);
    expect(logger.groupCollapsed).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.groupEnd).toHaveBeenCalledTimes(1);
  });
});
