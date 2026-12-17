import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { axe } from 'jest-axe';
import StatusTimeline from './StatusTimeline.jsx';
import { formatDate } from './formatDate.js';

const STEPS = [
  { id: 'received', label: 'Payment received', state: 'complete', timestamp: '2026-12-16T10:00:00Z' },
  { id: 'converted', label: 'Converted to USDC', state: 'complete' },
  {
    id: 'sent',
    label: 'Sent to payout partner',
    state: 'current',
    description: 'Waiting for the partner to confirm.',
    href: 'https://stellar.expert/explorer/public/tx/abc',
    hrefLabel: 'View on Stellar Expert',
  },
  { id: 'paid', label: 'Paid out', state: 'pending' },
];

describe('StatusTimeline', () => {
  it('renders the steps in order in an ordered list', () => {
    render(<StatusTimeline steps={STEPS} />);

    const list = screen.getByRole('list');
    expect(list.tagName).toBe('OL');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Payment received'),
      expect.stringContaining('Converted to USDC'),
      expect.stringContaining('Sent to payout partner'),
      expect.stringContaining('Paid out'),
    ]);
  });

  it('marks only the current step with aria-current="step"', () => {
    render(<StatusTimeline steps={STEPS} />);

    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('aria-current'))).toEqual([null, null, 'step', null]);
  });

  it('states each step status in text, not colour alone', () => {
    render(
      <StatusTimeline
        steps={[
          { id: 'a', label: 'One', state: 'complete' },
          { id: 'b', label: 'Two', state: 'current' },
          { id: 'c', label: 'Three', state: 'pending' },
          { id: 'd', label: 'Four', state: 'failed' },
        ]}
      />,
    );

    const items = screen.getAllByRole('listitem');
    expect(items[0].textContent).toContain('One: Completed');
    expect(items[1].textContent).toContain('Two: In progress');
    expect(items[2].textContent).toContain('Three: Not started');
    expect(items[3].textContent).toContain('Four: Failed');
    // Each state also has an icon, hidden from assistive technology since the text carries it.
    for (const item of items) {
      expect(item.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    }
  });

  it('opens a step link in a new tab safely and says so to screen readers', () => {
    render(<StatusTimeline steps={STEPS} />);

    const link = screen.getByRole('link', { name: /View on Stellar Expert \(opens in a new tab\)/ });
    expect(link.getAttribute('href')).toBe('https://stellar.expert/explorer/public/tx/abc');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('formats timestamps with formatDate and keeps the machine-readable time', () => {
    render(<StatusTimeline steps={STEPS} />);

    const time = screen.getByText(formatDate('2026-12-16T10:00:00Z'));
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2026-12-16T10:00:00Z');
  });

  it('names the list after its title when one is given', () => {
    render(<StatusTimeline steps={STEPS} title="Transfer status" />);

    expect(screen.getByRole('list', { name: 'Transfer status' })).toBeDefined();
  });

  it('animates the current step only when motion is allowed', () => {
    const { container } = render(<StatusTimeline steps={STEPS} />);

    const current = container.querySelector('[aria-current="step"] svg');
    expect(current.getAttribute('class')).toContain('motion-safe:animate-pulse');
    expect(container.innerHTML).not.toMatch(/(^|\s)animate-/);
  });

  it('renders nothing for an empty or missing step list', () => {
    expect(render(<StatusTimeline steps={[]} title="Transfer status" />).container.innerHTML).toBe('');
    expect(render(<StatusTimeline steps={undefined} />).container.innerHTML).toBe('');
  });

  it('has no axe violations', async () => {
    const { container } = render(<StatusTimeline steps={STEPS} title="Transfer status" />);

    const results = await axe(container);
    expect(results.violations).toEqual([]);
  });
});
