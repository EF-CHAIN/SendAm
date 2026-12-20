import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { axe } from 'jest-axe';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import UserDetail from './UserDetail';
import * as adminApi from '@/lib/adminApi';

const renderPage = (id = 'u1') => render(
  <MemoryRouter initialEntries={[`/users/${id}`]}>
    <Routes>
      <Route path="/users/:id" element={<UserDetail />} />
    </Routes>
  </MemoryRouter>
);

describe('UserDetail page', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders loaded user profile with wallets and passes axe scan', async () => {
    vi.spyOn(adminApi, 'getAdminUser').mockResolvedValueOnce({
      data: {
        id: 'u1',
        phoneNumber: '***5678',
        whatsappName: 'Ada',
        createdAt: '2026-12-01T00:00:00Z',
        wallets: [
          { id: 'w1', chain: 'stellar', network: 'testnet', publicKey: 'GABC1234', fundingState: 'succeeded', trustlineState: 'succeeded' },
        ],
      },
    });

    const { container } = renderPage('u1');
    expect(await screen.findByRole('heading', { name: 'User Detail' })).toBeInTheDocument();
    expect(screen.getByText('***5678')).toBeInTheDocument();
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'GABC1234' })).toHaveAttribute('href', '/wallets/w1');

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it('renders not found state on 404', async () => {
    vi.spyOn(adminApi, 'getAdminUser').mockRejectedValueOnce({ response: { status: 404 } });
    renderPage('missing');
    expect(await screen.findByRole('alert')).toHaveTextContent('User not found');
  });

  it('renders sanitized error state on failure', async () => {
    vi.spyOn(adminApi, 'getAdminUser').mockRejectedValueOnce({ response: { status: 500 } });
    renderPage('err');
    expect(await screen.findByRole('alert')).toHaveTextContent('A server error occurred');
  });
});
