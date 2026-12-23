import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { http, HttpResponse } from 'msw';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Wallets from './Wallets';
import { clearHorizonBalanceCache, getHorizonUrl } from '@/lib/walletReserve';
import { server } from '@/mocks/server';

const renderPage = () => render(
  <MemoryRouter>
    <Wallets />
  </MemoryRouter>
);

const withWallets = (wallets) => {
  server.use(
    http.get('*/api/admin/wallets', () =>
      HttpResponse.json({
        data: wallets,
        pagination: { limit: 50, nextCursor: null, prevCursor: null, hasMore: false, total: wallets.length },
      })
    )
  );
};

const KEY_200 = 'GHORIZONOK1111111111111111111111111111111111111111111111';
const KEY_404 = 'GHORIZON404222222222222222222222222222222222222222222222';
const KEY_ERR = 'GHORIZONERR333333333333333333333333333333333333333333333';

describe('Wallets real states and Horizon balances', () => {
  beforeEach(() => {
    clearHorizonBalanceCache();
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes(KEY_200)) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            balances: [{ asset_type: 'native', balance: '12.5000000' }],
          }),
        };
      }
      if (String(url).includes(KEY_404)) {
        return { ok: false, status: 404 };
      }
      if (String(url).includes(KEY_ERR)) {
        return { ok: false, status: 500 };
      }
      return { ok: false, status: 404 };
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearHorizonBalanceCache();
  });

  it('uses testnet Horizon by default and public Horizon when configured', () => {
    expect(getHorizonUrl('testnet')).toBe('https://horizon-testnet.stellar.org');
    expect(getHorizonUrl('public')).toBe('https://horizon.stellar.org');
  });

  it('renders fundingState and trustlineState breakdowns with real values and exposes real filter options', async () => {
    withWallets([
      { _id: 'w1', publicKey: KEY_200, network: 'testnet', fundingState: 'succeeded', trustlineState: 'succeeded', createdAt: '2026-01-01T00:00:00Z', userId: { phoneNumber: '+1' } },
      { _id: 'w2', publicKey: KEY_404, network: 'testnet', fundingState: 'pending', trustlineState: 'pending', createdAt: '2026-01-01T00:00:00Z', userId: { phoneNumber: '+2' } },
      { _id: 'w3', publicKey: KEY_ERR, network: 'public', fundingState: 'in_progress', trustlineState: 'failed', createdAt: '2026-01-01T00:00:00Z', userId: { phoneNumber: '+3' } },
    ]);
    renderPage();

    await screen.findByRole('heading', { name: /wallet provisioning states/i });

    expect(screen.getByRole('progressbar', { name: /Funding State Succeeded: 33%/i })).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: /Funding State Pending: 33%/i })).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: /Funding State In Progress: 33%/i })).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: /Trustline State Failed: 33%/i })).toBeInTheDocument();

    const fundingSelect = screen.getByLabelText('Funding');
    const optionValues = Array.from(fundingSelect.querySelectorAll('option')).map((o) => o.value).filter(Boolean);
    expect(optionValues).toEqual(['pending', 'in_progress', 'succeeded', 'failed']);

    expect(screen.getByRole('columnheader', { name: 'Trustline' })).toBeInTheDocument();
  });

  it('displays Horizon 200 balance (with low-reserve warning), 404 Not funded, and error state', async () => {
    withWallets([
      { _id: 'w1', publicKey: KEY_200, network: 'testnet', fundingState: 'succeeded', trustlineState: 'succeeded', createdAt: '2026-01-01T00:00:00Z', userId: { phoneNumber: '+1' } },
      { _id: 'w2', publicKey: KEY_404, network: 'testnet', fundingState: 'pending', trustlineState: 'pending', createdAt: '2026-01-01T00:00:00Z', userId: { phoneNumber: '+2' } },
      { _id: 'w3', publicKey: KEY_ERR, network: 'testnet', fundingState: 'failed', trustlineState: 'failed', createdAt: '2026-01-01T00:00:00Z', userId: { phoneNumber: '+3' } },
    ]);
    renderPage();

    await waitFor(() => {
      expect(screen.getAllByText('12.50 XLM').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getByRole('region', { name: /low xlm reserve warning/i })).toBeInTheDocument();
    expect(screen.getByText('Not funded')).toBeInTheDocument();
    expect(screen.getByText('Error')).toBeInTheDocument();
  });
});
