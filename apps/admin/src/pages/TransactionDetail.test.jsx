import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import TransactionDetail from './TransactionDetail';
import { describe, it, expect, vi } from 'vitest';
import { axe } from 'jest-axe';
import * as adminApi from '@/lib/adminApi';

vi.mock('@/lib/receiptPdf', () => ({
  exportReceiptPdf: vi.fn(),
}));

describe('TransactionDetail Component - Explorer Deep Links', () => {
  it('renders dynamic Stellar.Expert and Horizon deep-links for testnet transaction', async () => {
    vi.spyOn(adminApi, 'getAdminTransaction').mockResolvedValueOnce({
      data: {
        _id: 'tx_testnet_1',
        txHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
        network: 'testnet',
        status: 'completed',
        amount: '50.00',
        asset: 'USDC',
        type: 'transfer',
        createdAt: '2026-10-20T10:00:00Z',
      },
    });

    render(
      <MemoryRouter initialEntries={['/transactions/tx_testnet_1']}>
        <Routes>
          <Route path="/transactions/:id" element={<TransactionDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Transaction Detail')).toBeInTheDocument();
    });

    // Check Stellar.Expert deep-link buttons/links
    const stellarExpertLinks = screen.getAllByRole('link', { name: /view on stellar\.expert/i });
    expect(stellarExpertLinks.length).toBeGreaterThan(0);
    for (const link of stellarExpertLinks) {
      expect(link).toHaveAttribute(
        'href',
        'https://stellar.expert/explorer/testnet/tx/abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890'
      );
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }

    // Check Horizon JSON deep-link buttons/links
    const horizonLinks = screen.getAllByRole('link', { name: /view horizon json/i });
    expect(horizonLinks.length).toBeGreaterThan(0);
    for (const link of horizonLinks) {
      expect(link).toHaveAttribute(
        'href',
        'https://horizon-testnet.stellar.org/transactions/abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890'
      );
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
  });

  it('renders public network deep-links when network is public', async () => {
    vi.spyOn(adminApi, 'getAdminTransaction').mockResolvedValueOnce({
      data: {
        _id: 'tx_pub_1',
        txHash: '9876543210fedcba9876543210fedcba9876543210fedcba9876543210fedcba',
        network: 'public',
        status: 'completed',
        amount: '100.00',
        asset: 'XLM',
        type: 'transfer',
        createdAt: '2026-10-20T10:00:00Z',
      },
    });

    render(
      <MemoryRouter initialEntries={['/transactions/tx_pub_1']}>
        <Routes>
          <Route path="/transactions/:id" element={<TransactionDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Transaction Detail')).toBeInTheDocument();
    });

    const stellarExpertLinks = screen.getAllByRole('link', { name: /view on stellar\.expert/i });
    expect(stellarExpertLinks[0]).toHaveAttribute(
      'href',
      'https://stellar.expert/explorer/public/tx/9876543210fedcba9876543210fedcba9876543210fedcba9876543210fedcba'
    );

    const horizonLinks = screen.getAllByRole('link', { name: /view horizon json/i });
    expect(horizonLinks[0]).toHaveAttribute(
      'href',
      'https://horizon.stellar.org/transactions/9876543210fedcba9876543210fedcba9876543210fedcba9876543210fedcba'
    );
  });
});

describe('TransactionDetail payout section', () => {
  const renderDetail = (id) => render(
    <MemoryRouter initialEntries={[`/transactions/${id}`]}>
      <Routes>
        <Route path="/transactions/:id" element={<TransactionDetail />} />
      </Routes>
    </MemoryRouter>
  );

  it('shows Not applicable when metadata.payout is absent', async () => {
    vi.spyOn(adminApi, 'getAdminTransaction').mockResolvedValueOnce({
      data: {
        _id: 'tx_no_payout',
        type: 'deposit',
        amount: '10',
        asset: 'USDC',
        status: 'success',
        createdAt: '2026-12-16T10:00:00Z',
      },
    });
    const { container } = renderDetail('tx_no_payout');
    expect(await screen.findByRole('heading', { name: 'Payout' })).toBeInTheDocument();
    expect(screen.getByText('Not applicable')).toBeInTheDocument();
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });

  it.each([
    ['not_started', 'Not started'],
    ['pending', 'Pending'],
    ['processing', 'Processing'],
    ['paid', 'Paid'],
    ['failed', 'Failed'],
    ['returned', 'Returned'],
  ])('renders payout status %s as %s with partner and reference', async (raw, label) => {
    vi.spyOn(adminApi, 'getAdminTransaction').mockResolvedValueOnce({
      data: {
        _id: `tx_p_${raw}`,
        type: 'withdrawal',
        amount: '50',
        asset: 'USDC',
        status: 'success',
        createdAt: '2026-12-16T10:00:00Z',
        metadata: {
          payout: {
            partner: 'Flutterwave',
            status: raw,
            reference: `FLW-${raw}`,
            updatedAt: '2026-12-16T11:00:00Z',
            failureReason: raw === 'failed' ? 'Rejected by bank' : null,
          },
        },
      },
    });
    const { container } = renderDetail(`tx_p_${raw}`);
    expect(await screen.findByText('Flutterwave')).toBeInTheDocument();
    expect(container.querySelector(`[data-payout-status="${raw}"]`)).toHaveTextContent(label);
    expect(screen.getByText(`FLW-${raw}`)).toBeInTheDocument();
    if (raw === 'failed') {
      expect(screen.getByText('Rejected by bank')).toBeInTheDocument();
    }
  });

  it('falls back to a neutral badge for unknown payout status and passes axe', async () => {
    vi.spyOn(adminApi, 'getAdminTransaction').mockResolvedValueOnce({
      data: {
        _id: 'tx_p_unknown',
        type: 'withdrawal',
        amount: '50',
        asset: 'USDC',
        status: 'success',
        createdAt: '2026-12-16T10:00:00Z',
        metadata: {
          payout: {
            partner: 'Paystack',
            status: 'unknown_xyz',
            reference: 'PST-XYZ',
            updatedAt: '2026-12-16T11:00:00Z',
          },
        },
      },
    });
    const { container } = renderDetail('tx_p_unknown');
    expect(await screen.findByText('Paystack')).toBeInTheDocument();
    const badge = container.querySelector('[data-payout-status="unknown_xyz"]');
    expect(badge).toHaveTextContent('unknown_xyz');
    expect(badge.className).toContain('bg-gray-100');
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
