import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Wallets from './Wallets';
import { getAdminWallets } from '@/lib/adminApi';

vi.mock('@/lib/adminApi', () => ({ getAdminWallets: vi.fn() }));

const key = (letter) => `G${letter.repeat(55)}`;
const wallet = (letter, overrides) => ({
  _id: letter,
  publicKey: key(letter),
  network: 'testnet',
  fundingState: 'succeeded',
  trustlineState: 'succeeded',
  createdAt: '2026-01-01T00:00:00Z',
  userId: { phoneNumber: `+${letter}` },
  ...overrides,
});

const response = (status, body = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const account = (xlm) => response(200, { balances: [{ asset_type: 'native', balance: xlm }] });

const renderWith = (wallets) => {
  getAdminWallets.mockResolvedValue({ data: wallets, pagination: null });
  return render(
    <MemoryRouter>
      <Wallets />
    </MemoryRouter>
  );
};

const bar = (name) => screen.getByRole('progressbar', { name: new RegExp(`^${name}:`) });

describe('Wallets states and balances', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => response(404)));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('breaks wallets down by the funding and trustline states the API stores', async () => {
    renderWith([
      wallet('A'),
      wallet('B', { trustlineState: 'blocked' }),
      wallet('C', { fundingState: 'pending', trustlineState: 'pending' }),
      wallet('D', { fundingState: 'failed', trustlineState: 'in_progress' }),
    ]);

    await screen.findByRole('table');
    expect(bar('Funding Succeeded')).toHaveAttribute('aria-valuenow', '50');
    expect(bar('Funding Pending')).toHaveAttribute('aria-valuenow', '25');
    expect(bar('Funding Failed')).toHaveAttribute('aria-valuenow', '25');
    expect(bar('Trustline Succeeded')).toHaveAttribute('aria-valuenow', '25');
    expect(bar('Trustline Blocked')).toHaveAttribute('aria-valuenow', '25');
    expect(bar('Trustline In progress')).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByRole('columnheader', { name: /trustline/i })).toBeInTheDocument();
    expect(screen.queryByText(/Hot Reserve|Channel Accounts|Escrow Vaults/)).not.toBeInTheDocument();
  });

  it('offers only real funding states in the filter', async () => {
    renderWith([]);

    const select = await screen.findByRole('combobox', { name: /funding/i });
    const values = within(select).getAllByRole('option').map((option) => option.value).filter(Boolean);
    expect(values).toEqual(['pending', 'in_progress', 'succeeded', 'failed']);
  });

  it('shows the Horizon balance and keeps the low-reserve warning working', async () => {
    fetch.mockImplementation(async (url) => account(url.endsWith(key('A')) ? '12.5000000' : '250.0000000'));
    renderWith([wallet('A'), wallet('B')]);

    const region = await screen.findByRole('region', { name: /low xlm reserve warning/i });
    expect(region).toHaveTextContent('1 account');
    expect(region).toHaveTextContent('12.50 XLM');
    expect(await screen.findByText('250.00 XLM')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(`https://horizon-testnet.stellar.org/accounts/${key('A')}`);
  });

  it('shows "Not funded" on a Horizon 404', async () => {
    renderWith([wallet('A')]);

    expect(await screen.findByText('Not funded')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /low xlm reserve warning/i })).not.toBeInTheDocument();
  });

  it('shows "Unavailable" when Horizon fails', async () => {
    fetch.mockImplementation(async (url) => {
      if (url.endsWith(key('A'))) return response(500);
      throw new TypeError('network down');
    });
    renderWith([wallet('A'), wallet('B')]);

    await waitFor(() => expect(screen.getAllByText('Unavailable')).toHaveLength(2));
    expect(screen.queryByText('Not funded')).not.toBeInTheDocument();
  });

  it('uses the public Horizon host and skips wallets from another network', async () => {
    vi.stubEnv('VITE_STELLAR_NETWORK', 'public');
    renderWith([wallet('A', { network: 'public' }), wallet('B')]);

    await screen.findByText('Not funded');
    expect(fetch.mock.calls).toEqual([[`https://horizon.stellar.org/accounts/${key('A')}`]]);
  });

  it('runs at most four Horizon requests at a time', async () => {
    let active = 0;
    let peak = 0;
    fetch.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return account('100');
    });
    renderWith('ABCDEFGHIJ'.split('').map((letter) => wallet(letter)));

    await waitFor(() => expect(screen.getAllByText('100.00 XLM')).toHaveLength(10));
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(peak).toBe(4);
  });
});
