import { render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import Dashboard from './Dashboard';
import { describe, it, expect, vi } from 'vitest';
import { server } from '@/mocks/server';

// The live socket would otherwise race the assertions on the ticker's status.
vi.mock('@/lib/websocket', () => ({
  getWebSocketManager: () => ({ connect: () => {}, on: () => () => {} }),
}));

describe('Dashboard Component', () => {
  it('renders the settled volume table with per-asset FX conversion and source', async () => {
    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('Settled Volume by Asset')).toBeInTheDocument();
    });

    expect(screen.getByText('USD')).toBeInTheDocument();
    expect(screen.getByText('XLM')).toBeInTheDocument();
    expect(screen.getByText('identity')).toBeInTheDocument();
    expect(screen.getByText('exchangerate-api')).toBeInTheDocument();
  });

  it('renders the Live Activity ticker component with no simulated rows by default', async () => {
    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 2, name: /live activity/i })).toBeInTheDocument();
    });

    expect(screen.getByTestId('live-activity-ticker')).toBeInTheDocument();
    expect(screen.getByTestId('ticker-status-disconnected')).toHaveTextContent('Not connected');
    expect(screen.getByTestId('ticker-pause-button')).toBeInTheDocument();
    expect(screen.queryAllByTestId('live-activity-item')).toHaveLength(0);
    expect(screen.getByText('No live activity yet')).toBeInTheDocument();
  });

  it('passes corridorAnalytics from /api/admin/stats into CorridorChart', async () => {
    const todayIso = new Date().toISOString();
    server.use(
      http.get('*/api/admin/stats', () =>
        HttpResponse.json({
          data: {
            totalUsers: 10,
            totalWallets: 10,
            totalTransactions: 5,
            successfulTransactions: 5,
            failedTransactions: 0,
            pendingTransactions: 0,
            pendingKyc: 0,
            balances: [],
            corridorAnalytics: [
              { timestamp: todayIso, corridor: 'NGN', volume: 1234, txCount: 3, fees: 5, avgLatencyMs: 2000 },
            ],
          },
        })
      )
    );

    render(<Dashboard />);
    expect(await screen.findByText('$1,234')).toBeInTheDocument();
    expect(screen.getByText('3 txs')).toBeInTheDocument();
  });
});
