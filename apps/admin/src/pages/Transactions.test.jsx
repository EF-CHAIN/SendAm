import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Transactions from './Transactions';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { http, HttpResponse } from 'msw';
import { axe } from 'jest-axe';
import { server } from '../mocks/server';

const renderPage = () => render(
  <MemoryRouter>
    <Transactions />
  </MemoryRouter>
);

describe('Transactions Component', () => {
  it('displays loading state initially', () => {
    renderPage();
    expect(screen.getByText('Transactions')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('renders data table after successful fetch', async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument();
    });

    expect(screen.getByText('100 USDC')).toBeInTheDocument();
    expect(screen.getAllByText('Completed')).toHaveLength(3);
    // The total appears both in the page header badge and in the pagination bar.
    expect(screen.getAllByText('Total: 3').length).toBeGreaterThan(0);
  });

  it('renders empty state on a later cursor page', async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument();
    });

    const nextButton = screen.getByRole('button', { name: /next/i });
    await userEvent.click(nextButton);

    await waitFor(() => {
      expect(screen.getByText('No records found.')).toBeInTheDocument();
    });
  });

  it('restores filter state from the URL', async () => {
    // useListQuery bridges filter state to the URL search params, so a page
    // loaded with ?status=success must render that filter preselected.
    render(
      <MemoryRouter initialEntries={['/transactions?status=success']}>
        <Transactions />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument();
    });

    expect(screen.getByLabelText('Status')).toHaveValue('success');
  });

  it('reproduces search, filter and pagination state from a shared URL', async () => {
    // #752: an operator who filters, pages and shares the link must hand the
    // engineer an identical view in another tab — controls, request params and
    // the pager's position all restored from the query string alone.
    const requests = [];
    server.use(http.get('*/api/admin/transactions', ({ request }) => {
      const query = new URL(request.url).searchParams;
      requests.push(Object.fromEntries(query.entries()));
      return HttpResponse.json({
        data: [{ _id: 'tx9', type: 'payout', amount: '7', asset: 'USDC', status: 'Failed', createdAt: new Date().toISOString() }],
        pagination: { limit: Number(query.get('limit')) || 50, nextCursor: 'next-9', prevCursor: 'prev-9', hasMore: true, total: 61 },
      });
    }));

    render(
      <MemoryRouter initialEntries={['/transactions?status=failed&phone=%2B234801&limit=25&after=cursor-page-2&page=2']}>
        <Transactions />
      </MemoryRouter>
    );

    await screen.findByRole('table');

    // Search + filter state.
    expect(screen.getByLabelText('Status')).toHaveValue('failed');
    expect(screen.getByLabelText('User Phone')).toHaveValue('+234801');
    // Pagination state: page size, cursor window and position.
    expect(screen.getByRole('combobox', { name: 'Items per page' })).toHaveValue('25');
    expect(requests.at(-1)).toMatchObject({
      status: 'failed',
      phone: '+234801',
      limit: '25',
      after: 'cursor-page-2',
    });
    // The page counter itself is part of the shared URL (#753 page param).
    expect(screen.getByTestId('jump-to-page')).toHaveValue(2);
  });

  it('fetches a fresh first page with the selected limit', async () => {
    const requests = [];
    server.use(http.get('*/api/admin/transactions', ({ request }) => {
      const query = new URL(request.url).searchParams;
      requests.push({ limit: query.get('limit'), after: query.get('after') });
      return HttpResponse.json({
        data: [{ _id: 'tx1', type: 'deposit', amount: query.get('limit') === '25' ? '25' : '100', asset: 'USDC', status: 'Completed', createdAt: new Date().toISOString() }],
        pagination: { limit: Number(query.get('limit')) || 50, nextCursor: null, prevCursor: null, hasMore: false, total: 1 },
      });
    }));

    render(
      <MemoryRouter initialEntries={['/transactions?after=old&limit=25']}>
        <Transactions />
      </MemoryRouter>
    );
    await screen.findByText('25 USDC');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Items per page' }), '100');
    await screen.findByText('100 USDC');
    expect(requests.at(-1)).toEqual({ limit: '100', after: null });
  });

  it('sorts the loaded page by column header without refetching', async () => {
    const requests = [];
    server.use(http.get('*/api/admin/transactions', ({ request }) => {
      requests.push(new URL(request.url).search);
      return HttpResponse.json({
        data: [
          { _id: 'a', type: 'deposit', amount: '100', asset: 'USDC', status: 'success', createdAt: '2026-03-01T00:00:00.000Z' },
          { _id: 'b', type: 'payout', amount: '9', asset: 'USDC', status: 'failed', createdAt: '2026-03-02T00:00:00.000Z' },
        ],
        pagination: { limit: 50, nextCursor: null, prevCursor: null, hasMore: false, total: 2 },
      });
    }));
    renderPage();
    await screen.findByText('100 USDC');
    const before = requests.length;

    await userEvent.click(screen.getByRole('button', { name: /amount/i }));
    const amounts = screen.getAllByText(/ USDC$/).map((el) => el.textContent);
    expect(amounts).toEqual(['9 USDC', '100 USDC']);
    expect(screen.getByRole('columnheader', { name: /amount/i })).toHaveAttribute('aria-sort', 'ascending');
    expect(requests).toHaveLength(before);
  });
});

// #1175: the date pills and the URL hold plain local days. The API reads a
// plain day as a UTC day, so both the list and the CSV must be sent the exact
// local-day bounds, or a Lagos operator's "Today" loses its first hour.
describe('Transactions date range (#1175)', () => {
  const originalTz = process.env.TZ;
  let listRequests;
  let exportRequests;

  beforeEach(() => {
    process.env.TZ = 'Africa/Lagos'; // UTC+1, no daylight saving
    vi.useFakeTimers({ now: new Date('2026-12-19T14:00:00Z'), toFake: ['Date'] });
    window.URL.createObjectURL = vi.fn(() => 'blob:export');
    window.URL.revokeObjectURL = vi.fn();
    listRequests = [];
    exportRequests = [];
    server.use(
      http.get('*/api/admin/transactions/export', ({ request }) => {
        exportRequests.push(Object.fromEntries(new URL(request.url).searchParams.entries()));
        return new HttpResponse('id\n', { headers: { 'Content-Type': 'text/csv' } });
      }),
      http.get('*/api/admin/transactions', ({ request }) => {
        listRequests.push(Object.fromEntries(new URL(request.url).searchParams.entries()));
        return HttpResponse.json({
          data: [{ _id: 'tx1', type: 'deposit', amount: '100', asset: 'USDC', status: 'Completed', createdAt: '2026-12-19T00:30:00.000Z' }],
          pagination: { limit: 50, nextCursor: null, prevCursor: null, hasMore: false, total: 1 },
        });
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.TZ = originalTz;
  });

  const renderAt = (url) => render(
    <MemoryRouter initialEntries={[url]}>
      <Transactions />
    </MemoryRouter>,
  );

  it('runs in a timezone ahead of UTC', () => {
    expect(new Date(2026, 11, 19).getTimezoneOffset()).toBe(-60);
  });

  it('sends the list and the CSV export the same local-day bounds', async () => {
    renderAt('/transactions?status=success&from=2026-12-19&to=2026-12-19');
    await screen.findByText('100 USDC');

    const localToday = { from: '2026-12-18T23:00:00.000Z', to: '2026-12-19T22:59:59.999Z' };
    expect(listRequests.at(-1)).toMatchObject({ status: 'success', ...localToday });

    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(exportRequests).toHaveLength(1));
    expect(exportRequests[0]).toMatchObject({ status: 'success', ...localToday });
  });

  it('keeps plain days in the controls so the URL stays readable', async () => {
    renderAt('/transactions?status=success&from=2026-12-01&to=2026-12-19');
    await screen.findByText('100 USDC');

    expect(screen.getByLabelText('Status')).toHaveValue('success');
    expect(screen.getByTestId('filter-from')).toHaveValue('2026-12-01');
    expect(screen.getByTestId('filter-to')).toHaveValue('2026-12-19');
    expect(screen.getByRole('button', { name: 'Last 7 Days' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('Last 30 Days queries 30 whole local days ending today and keeps the status', async () => {
    renderAt('/transactions?status=failed');
    await screen.findByText('100 USDC');

    await userEvent.click(screen.getByRole('button', { name: 'Last 30 Days' }));

    await waitFor(() => expect(listRequests.at(-1)).toMatchObject({
      status: 'failed',
      from: '2026-11-19T23:00:00.000Z',
      to: '2026-12-19T22:59:59.999Z',
    }));
    expect(screen.getByRole('button', { name: 'Last 30 Days' })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('Transactions formatted amounts', () => {
  it('formats NGN and USDC decimal strings using formatAmountSafe', async () => {
    const now = new Date().toISOString();
    server.use(
      http.get('*/api/admin/transactions', () =>
        HttpResponse.json({
          data: [
            { _id: 'tx-ngn', type: 'withdrawal', amount: '25000', asset: 'NGN', status: 'success', createdAt: now },
            { _id: 'tx-usdc', type: 'deposit', amount: '12.3456789', asset: 'USDC', status: 'success', createdAt: now },
          ],
          pagination: { limit: 50, nextCursor: null, prevCursor: null, hasMore: false, total: 2 },
        })
      )
    );
    renderPage();
    expect(await screen.findByText('₦25,000.00')).toBeInTheDocument();
    expect(screen.getByText('12.3456789 USDC')).toBeInTheDocument();
  });
});

describe('Transactions payout column', () => {
  const statuses = [
    ['not_started', 'Not started'],
    ['pending', 'Pending'],
    ['processing', 'Processing'],
    ['paid', 'Paid'],
    ['failed', 'Failed'],
    ['returned', 'Returned'],
  ];

  it('shows Not applicable without metadata.payout, renders all 6 statuses, falls back neutrally on unknown, and passes axe', async () => {
    const now = new Date().toISOString();
    const rows = [
      { _id: 'tx-none', type: 'deposit', amount: '10', asset: 'USDC', status: 'Completed', createdAt: now },
      ...statuses.map(([status]) => ({
        _id: `tx-${status}`,
        type: 'withdrawal',
        amount: '20',
        asset: 'USDC',
        status: 'Completed',
        createdAt: now,
        metadata: { payout: { partner: 'Flutterwave', status, reference: `REF-${status}`, updatedAt: now } },
      })),
      {
        _id: 'tx-unknown',
        type: 'withdrawal',
        amount: '30',
        asset: 'USDC',
        status: 'Completed',
        createdAt: now,
        metadata: { payout: { partner: 'OtherPartner', status: 'mystery_state', reference: 'REF-X', updatedAt: now } },
      },
    ];

    server.use(
      http.get('*/api/admin/transactions', () =>
        HttpResponse.json({
          data: rows,
          pagination: { limit: 50, nextCursor: null, prevCursor: null, hasMore: false, total: rows.length },
        })
      )
    );

    const { container } = renderPage();
    expect(await screen.findByRole('columnheader', { name: 'Payout' })).toBeInTheDocument();
    expect(screen.getByText('Not applicable')).toBeInTheDocument();

    for (const [raw, label] of statuses) {
      const badge = container.querySelector(`[data-payout-status="${raw}"]`);
      expect(badge).toBeInTheDocument();
      expect(badge).toHaveTextContent(label);
    }

    const unknownBadge = container.querySelector('[data-payout-status="mystery_state"]');
    expect(unknownBadge).toBeInTheDocument();
    expect(unknownBadge).toHaveTextContent('mystery_state');
    expect(unknownBadge.className).toContain('bg-gray-100');

    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
