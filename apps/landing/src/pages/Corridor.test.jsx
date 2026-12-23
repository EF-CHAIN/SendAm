import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { axe } from '../test/axe.js';
import Corridor from './Corridor.jsx';
import { CORRIDORS } from '@/lib/corridors.js';

function renderCorridor(id) {
  return render(
    <MemoryRouter initialEntries={[`/corridors/${id}`]}>
      <main>
        <Routes>
          <Route path="/corridors/:id" element={<Corridor />} />
        </Routes>
      </main>
    </MemoryRouter>,
  );
}

const description = () => document.querySelector('meta[name="description"]')?.getAttribute('content');

describe('Corridor page', () => {
  beforeEach(() => {
    document.title = 'SendAm | Send money like you send a text';
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'description');
    meta.setAttribute('content', 'Site description');
    document.head.appendChild(meta);
  });

  afterEach(() => {
    document.querySelectorAll('meta[name="description"]').forEach((m) => m.remove());
  });

  it('shows a known corridor: pair, availability, steps, what the recipient gets, and a WhatsApp CTA', () => {
    renderCorridor('uk-ng');

    expect(screen.getByRole('heading', { level: 1, name: 'Send money from the United Kingdom to Nigeria' })).toBeInTheDocument();
    expect(screen.getByText('GBP / NGN')).toBeInTheDocument();
    expect(screen.getByTestId('corridor-availability')).toHaveTextContent('Availability: Testnet preview');
    expect(screen.getByTestId('corridor-availability')).toHaveTextContent(/no real money moves yet/);
    expect(screen.getByRole('heading', { name: 'How a transfer works' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').length).toBeGreaterThanOrEqual(4);
    expect(screen.getByText(/receives NGN, their local currency, paid out by a local payout partner/)).toBeInTheDocument();
    expect(screen.getByText(/never handle crypto/)).toBeInTheDocument();

    const cta = screen.getByRole('link', { name: /Chat with SendAm on WhatsApp/ });
    expect(cta.getAttribute('href')).toMatch(/^https:\/\/wa\.me\/.*\?text=send%20money%20to%20Nigeria$/);
    expect(cta).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('makes no speed, fee or uptime claims', () => {
    const corridor = CORRIDORS.find((c) => c.id === 'eu-ke');
    const { container } = renderCorridor('eu-ke');

    const text = container.textContent;
    expect(text).not.toContain(corridor.avgSpeed);
    expect(text).not.toContain(corridor.fee);
    expect(text).not.toMatch(/uptime|seconds|instant|\d+(\.\d+)?s\b/i);
  });

  it('renders NotFound for an unknown corridor', () => {
    renderCorridor('xx-yy');

    expect(screen.getByRole('heading', { name: /page not found/i })).toBeInTheDocument();
    expect(screen.queryByTestId('corridor-availability')).toBeNull();
  });

  it('sets the title and meta description per corridor, and restores them on leave', () => {
    const { unmount } = renderCorridor('us-gh');

    expect(document.title).toBe('Send money from the United States to Ghana (USD / GHS) | SendAm');
    expect(description()).toMatch(/from the United States to Ghana .* GHS in local currency through a payout partner/);

    unmount();
    expect(document.title).toBe('SendAm | Send money like you send a text');
    expect(description()).toBe('Site description');
  });

  it('every corridor has a page with an availability label', () => {
    for (const corridor of CORRIDORS) {
      const { unmount } = renderCorridor(corridor.id);
      expect(screen.getByTestId('corridor-availability')).toHaveTextContent(/Availability: \w+/);
      unmount();
    }
  });

  it('has no axe violations', async () => {
    const { container } = renderCorridor('uk-ke');

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});

describe('corridor availability data', () => {
  it('gives every corridor an availability with a label', async () => {
    const { AVAILABILITY_BY_CORRIDOR, CORRIDOR_AVAILABILITY } = await import('@/lib/corridorAvailability.js');
    for (const corridor of CORRIDORS) {
      expect(CORRIDOR_AVAILABILITY[AVAILABILITY_BY_CORRIDOR[corridor.id]]).toBeDefined();
    }
  });
});
