import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { axe } from 'jest-axe';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import WalletDetail from './WalletDetail';
import * as adminApi from '@/lib/adminApi';

const renderPage = (id = 'w1') => render(
  <MemoryRouter initialEntries={[`/wallets/${id}`]}>
    <Routes>
      <Route path="/wallets/:id" element={<WalletDetail />} />
    </Routes>
  </MemoryRouter>
);

describe('WalletDetail page', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders loaded wallet details with owner link and passes axe scan', async () => {
    vi.spyOn(adminApi, 'getAdminWallet').mockResolvedValueOnce({
      data: {
        id: 'w1',
        publicKey: 'GABC1234',
        chain: 'stellar',
        network: 'testnet',
        fundingState: 'succeeded',
        trustlineState: 'succeeded',
        createdAt: '2026-12-01T00:00:00Z',
        userId: { id: 'u1', phoneNumber: '***5678' },
      },
    });

    const { container } = renderPage('w1');
    expect(await screen.findByRole('heading', { name: 'Wallet Detail' })).toBeInTheDocument();
    expect(screen.getByText('GABC1234')).toBeInTheDocument();
    expect(screen.getAllByText('succeeded')).toHaveLength(2);
    expect(screen.getByRole('link', { name: '***5678' })).toHaveAttribute('href', '/users/u1');

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it('renders not found state on 404', async () => {
    vi.spyOn(adminApi, 'getAdminWallet').mockRejectedValueOnce({ response: { status: 404 } });
    renderPage('missing');
    expect(await screen.findByRole('alert')).toHaveTextContent('Wallet not found');
  });

  it('renders sanitized error state on failure', async () => {
    vi.spyOn(adminApi, 'getAdminWallet').mockRejectedValueOnce({ response: { status: 500 } });
    renderPage('err');
    expect(await screen.findByRole('alert')).toHaveTextContent('A server error occurred');
  });
});
