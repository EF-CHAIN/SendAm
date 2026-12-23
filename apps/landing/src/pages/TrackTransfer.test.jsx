import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { axe } from 'jest-axe';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import api from '@shared/api.js';
import TrackTransfer from './TrackTransfer.jsx';

vi.mock('@shared/api.js', () => ({
  default: {
    get: vi.fn(),
  },
  getPendingRetryCount: vi.fn(() => 0),
  retryPendingRequests: vi.fn(async () => 0),
}));

const renderTrack = (id = 'SDA-test123') => render(
  <MemoryRouter initialEntries={[`/receipt/${id}`]}>
    <Routes>
      <Route path="/receipt/:id" element={<TrackTransfer />} />
    </Routes>
  </MemoryRouter>
);

describe('TrackTransfer page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    const robots = document.querySelector('meta[name="robots"]');
    if (robots) robots.remove();
  });

  it('sets noindex meta tag while mounted and cleans it up on unmount', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'completed',
        amount: '50.00',
        asset: 'USDC',
        transactionHash: 'abc123',
        sender: '+234***1111',
        recipient: '+234***2222',
        timestamp: '2026-12-16T10:00:00Z',
        metadata: { network: 'testnet' },
      },
    });
    const { unmount } = renderTrack();
    await screen.findByText('50 USDC');
    expect(document.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe('noindex');
    unmount();
    expect(document.querySelector('meta[name="robots"]')).toBeNull();
  });

  it('shows loading state before API responds', () => {
    api.get.mockReturnValue(new Promise(() => {}));
    renderTrack();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('renders a settled receipt with explorer link and passes axe scan', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'completed',
        amount: '125.50',
        asset: 'USDC',
        transactionHash: 'deadbeef1234',
        sender: '+234***1111',
        recipient: '+234***2222',
        timestamp: '2026-12-16T10:00:00Z',
        metadata: { network: 'testnet' },
      },
    });
    const { container } = renderTrack('SDA-settled');
    expect(await screen.findByText('125.5 USDC')).toBeInTheDocument();
    expect(screen.getByText('+234***1111')).toBeInTheDocument();
    expect(screen.getByText('+234***2222')).toBeInTheDocument();
    expect(screen.getByText('Settled')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /view on stellar explorer/i }))
      .toHaveAttribute('href', 'https://stellar.expert/explorer/testnet/tx/deadbeef1234');

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it('renders a pending receipt without an explorer link', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'pending',
        amount: '20',
        asset: 'XLM',
        transactionHash: 'pending',
        sender: '+234***1111',
        recipient: '+234***2222',
        timestamp: '2026-12-16T10:00:00Z',
        metadata: { network: 'testnet' },
      },
    });
    renderTrack('SDA-pending');
    expect(await screen.findByText('20 XLM')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /view on stellar explorer/i })).not.toBeInTheDocument();
  });

  it('renders a failed receipt timeline', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        status: 'failed',
        amount: '15',
        asset: 'USDC',
        transactionHash: 'pending',
        sender: '+234***1111',
        recipient: '+234***2222',
        timestamp: '2026-12-16T10:00:00Z',
        metadata: { network: 'testnet' },
      },
    });
    renderTrack('SDA-failed');
    expect(await screen.findByText('15 USDC')).toBeInTheDocument();
    expect(screen.getAllByText(/failed/i).length).toBeGreaterThanOrEqual(2);
  });

  it('handles 404 not found and 400 invalid id responses', async () => {
    api.get.mockRejectedValueOnce({ response: { status: 404 } });
    const { unmount } = renderTrack('SDA-missing');
    expect(await screen.findByRole('alert')).toHaveTextContent('Transfer not found');
    unmount();

    api.get.mockRejectedValueOnce({ response: { status: 400 } });
    renderTrack('bad!!id');
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid receipt ID');
  });

  it('shows network error with retry that re-fetches', async () => {
    api.get.mockRejectedValueOnce(new Error('Network Error'));
    api.get.mockResolvedValueOnce({
      data: {
        status: 'completed',
        amount: '10',
        asset: 'XLM',
        transactionHash: 'txhash99',
        sender: '+1***1111',
        recipient: '+1***2222',
        timestamp: '2026-12-16T10:00:00Z',
        metadata: { network: 'public' },
      },
    });
    renderTrack('SDA-retry');
    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    await userEvent.click(retryBtn);
    await waitFor(() => expect(screen.getByText('10 XLM')).toBeInTheDocument());
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('shows the public receipt page when VITE_ENABLE_TRACK_PAGE flag is off', async () => {
    vi.stubEnv('VITE_ENABLE_TRACK_PAGE', 'false');
    api.get.mockRejectedValue(Object.assign(new Error('not found'), { response: { status: 404 } }));
    const { default: App } = await import('../App.jsx');
    const { unmount } = render(
      <MemoryRouter initialEntries={['/receipt/SDA-flag-off']}>
        <App />
      </MemoryRouter>
    );
    expect(await screen.findByRole('heading', { name: /payment receipt/i })).toBeInTheDocument();
    // Receipt owns its robots meta tag, so unmount before afterEach removes it.
    unmount();
    vi.unstubAllEnvs();
  });
});
