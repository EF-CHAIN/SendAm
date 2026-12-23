import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import Loader from './Loader.jsx';

describe('Loader', () => {
  it('renders with accessible role="status" and polite live region', () => {
    render(<Loader />);

    const status = screen.getByRole('status');
    expect(status).toBeTruthy();
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.getAttribute('aria-label')).toBe('Loading');
    expect(screen.getByText('Loading data, please wait...').className).toContain('sr-only');
  });

  it('applies default size and className to the spinner svg', () => {
    const { container } = render(<Loader />);

    const svg = container.querySelector('svg');
    expect(svg).toBeTruthy();
    expect(svg.getAttribute('width')).toBe('24');
    expect(svg.getAttribute('height')).toBe('24');
    expect(svg.getAttribute('class')).toContain('animate-spin');
    expect(svg.getAttribute('class')).toContain('text-primary');
  });

  it('accepts custom size and className props', () => {
    const { container } = render(<Loader size={40} className="text-emerald-600" />);

    const svg = container.querySelector('svg');
    expect(svg.getAttribute('width')).toBe('40');
    expect(svg.getAttribute('height')).toBe('40');
    expect(svg.getAttribute('class')).toContain('text-emerald-600');
  });
});
