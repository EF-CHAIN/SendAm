import { render, screen, waitFor } from '@testing-library/react';
import Dashboard from './Dashboard';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getWebSocketManager } from '@/lib/websocket';

describe('Dashboard Component', () => {
  // The ticker badge follows the shared socket. Hold it offline, so the result
  // does not depend on whether the mock server has opened the connection yet.
  beforeEach(() => {
    const manager = getWebSocketManager();
    vi.spyOn(manager, 'connect').mockImplementation(() => {});
    manager.updateState('disconnected');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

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

  it('renders the Live Activity ticker component with pause controls', async () => {
    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 2, name: /live activity/i })).toBeInTheDocument();
    });

    expect(screen.getByTestId('live-activity-ticker')).toBeInTheDocument();
    expect(screen.getByTestId('ticker-status-disconnected')).toBeInTheDocument();
    expect(screen.getByTestId('ticker-pause-button')).toBeInTheDocument();
  });

  it('shows no invented activity or corridor figures with the default stats response', async () => {
    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText('No live activity yet')).toBeInTheDocument();
    });

    expect(screen.queryAllByTestId('live-activity-item')).toHaveLength(0);
    expect(screen.getByText('No corridor data from the API yet')).toBeInTheDocument();
  });
});
