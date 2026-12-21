import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api from '@shared/api';
import App from '../App.jsx';
import { axe } from '../test/axe.js';

vi.mock('@shared/api', async (importOriginal) => ({
  ...(await importOriginal()),
  default: { get: vi.fn() },
}));

const RECEIPT = {
  receiptId: 'SDA-abc123',
  transactionId: 'abc123',
  transactionHash: 'f00dfeed',
  asset: 'USDC',
  amount: '1250.5',
  status: 'success',
  timestamp: '2026-12-16T10:42:07.000Z',
  sender: '+234******0001',
  recipient: '+233*****4567',
  receiptUrl: 'https://stellar.expert/explorer/public/tx/f00dfeed',
  metadata: { network: null },
};

// Same envelope as sendSuccess in apps/api/src/utils/response.js.
const respondWith = (overrides = {}) =>
  api.get.mockResolvedValueOnce({
    data: { success: true, message: 'Receipt verified successfully', data: { receipt: { ...RECEIPT, ...overrides } } },
  });
const failWith = (status) =>
  api.get.mockRejectedValueOnce(Object.assign(new Error('request failed'), status ? { response: { status } } : {}));

const openReceipt = (id = 'SDA-abc123') =>
  render(
    <MemoryRouter initialEntries={[`/receipt/${id}`]}>
      <App />
    </MemoryRouter>,
  );

// The page is a lazy chunk, so the first render includes its import.
const SLOW = { timeout: 5000 };

describe('Receipt page', () => {
  beforeEach(() => {
    api.get.mockReset();
  });

  it('shows a completed payment', async () => {
    respondWith();
    const { container } = openReceipt();

    expect(await screen.findByText('Payment complete', {}, SLOW)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('/receipts/SDA-abc123');
    expect(screen.getByText('1,250.5 USDC')).toBeInTheDocument();
    expect(screen.getByText('+234******0001')).toBeInTheDocument();
    expect(screen.getByText('+233*****4567')).toBeInTheDocument();
    expect(screen.getByText('SDA-abc123')).toBeInTheDocument();
    const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' })
      .format(new Date(RECEIPT.timestamp));
    expect(screen.getByText((_, el) => el.tagName === 'DD' && el.textContent === time)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /stellar explorer/i })).toHaveAttribute('href', RECEIPT.receiptUrl);
    expect(document.head.querySelector('meta[name="robots"][content="noindex"]')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  }, 15000);

  it('shows a pending payment without an explorer link, and can check again', async () => {
    respondWith({ status: 'processing', transactionHash: 'pending', receiptUrl: 'https://send-am-web.vercel.app/receipt/SDA-abc123' });
    openReceipt();

    expect(await screen.findByText('Payment in progress', {}, SLOW)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /stellar explorer/i })).not.toBeInTheDocument();

    respondWith();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Payment complete')).toBeInTheDocument();
  });

  it.each([
    ['settled', 'Payment complete'],
    ['failed', 'Payment failed'],
    ['cancelled', 'Payment cancelled'],
    ['reversed', 'Payment reversed'],
    ['something_new', 'Status unavailable'],
  ])('describes status "%s" as "%s"', async (status, label) => {
    respondWith({ status });
    openReceipt();
    expect(await screen.findByText(label, {}, SLOW)).toBeInTheDocument();
  });

  it.each([
    ['mainnet', 'public'],
    [null, 'testnet'],
  ])('builds the explorer link from the hash when none is stored (network %s)', async (network, segment) => {
    respondWith({ receiptUrl: 'https://send-am-web.vercel.app/receipt/SDA-abc123', metadata: { network } });
    openReceipt();
    expect(await screen.findByRole('link', { name: /stellar explorer/i }, SLOW))
      .toHaveAttribute('href', `https://stellar.expert/explorer/${segment}/tx/f00dfeed`);
  });

  it.each([404, 400])('shows not found for a %s response', async (status) => {
    failWith(status);
    openReceipt('SDA-missing');
    expect(await screen.findByRole('alert', {}, SLOW)).toHaveTextContent('Receipt not found');
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('shows a network error and loads the receipt on retry', async () => {
    failWith();
    openReceipt();
    expect(await screen.findByRole('alert', {}, SLOW)).toHaveTextContent('Unable to load this receipt');

    respondWith();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Payment complete')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('announces loading while the request is open', async () => {
    api.get.mockReturnValueOnce(new Promise(() => {}));
    openReceipt();
    expect(await screen.findByRole('status', { name: 'Loading' }, SLOW)).toBeInTheDocument();
  });

  it('copies the link and says when it could not', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce();
    respondWith();
    openReceipt();

    await user.click(await screen.findByRole('button', { name: 'Copy link' }, SLOW));
    expect(writeText).toHaveBeenCalledWith(window.location.origin + window.location.pathname);
    expect(await screen.findByText('Link copied')).toBeInTheDocument();

    writeText.mockRejectedValueOnce(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText(/could not copy/i)).toBeInTheDocument();
  });
});
