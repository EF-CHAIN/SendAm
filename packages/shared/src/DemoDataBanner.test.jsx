import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { isMockMode } from './mockMode.js';
import DemoDataBanner, { DEMO_BANNER_TEXT } from './DemoDataBanner.jsx';

describe('isMockMode', () => {
  it('returns true only when DEV is true and VITE_USE_MSW is "true"', () => {
    expect(isMockMode({ DEV: true, VITE_USE_MSW: 'true' })).toBe(true);
    expect(isMockMode({ DEV: false, VITE_USE_MSW: 'true' })).toBe(false);
    expect(isMockMode({ DEV: true, VITE_USE_MSW: 'false' })).toBe(false);
    expect(isMockMode({ DEV: true })).toBe(false);
    expect(isMockMode({})).toBe(false);
  });
});

describe('DemoDataBanner', () => {
  it('renders nothing when mock mode is disabled', () => {
    const { container } = render(<DemoDataBanner enabled={false} />);
    expect(container.innerHTML).toBe('');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('renders a non-dismissible status banner when mock mode is enabled', () => {
    render(<DemoDataBanner enabled={true} />);
    const banner = screen.getByRole('status');
    expect(banner.textContent).toBe(DEMO_BANNER_TEXT);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
