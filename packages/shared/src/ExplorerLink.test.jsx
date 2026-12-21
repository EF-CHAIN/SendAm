import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import ExplorerLink from './ExplorerLink.jsx';

const TX_HASH = 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
const ACCOUNT_ID = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTWXYZ';

describe('ExplorerLink', () => {
  afterEach(() => {
    cleanup();
  });

  it('defaults to testnet and includes the network in its accessible name', () => {
    render(<ExplorerLink kind="tx" id={TX_HASH} />);
    const link = screen.getByRole('link', { name: /view on stellar\.expert \(testnet\)/i });

    expect(link.getAttribute('href')).toBe(
      `https://stellar.expert/explorer/testnet/tx/${TX_HASH}`
    );
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('renders a public mainnet account link when network is public or mainnet', () => {
    render(<ExplorerLink network="mainnet" kind="account" id={ACCOUNT_ID} />);
    const link = screen.getByRole('link', {
      name: /view account on stellar\.expert \(public\)/i,
    });

    expect(link.getAttribute('href')).toBe(
      `https://stellar.expert/explorer/public/account/${ACCOUNT_ID}`
    );
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('renders a Horizon link when provider is horizon', () => {
    render(<ExplorerLink network="public" provider="horizon" kind="tx" id={TX_HASH} />);
    const link = screen.getByRole('link', { name: /view horizon json \(public\)/i });

    expect(link.getAttribute('href')).toBe(
      `https://horizon.stellar.org/transactions/${TX_HASH}`
    );
  });

  it('appends the resolved network to custom labels when not already present', () => {
    render(
      <ExplorerLink kind="account" id={ACCOUNT_ID} label="Inspect wallet">
        <span>Open Explorer</span>
      </ExplorerLink>
    );
    const link = screen.getByRole('link', { name: 'Inspect wallet (testnet)' });

    expect(link.textContent).toContain('Open Explorer');
  });

  it('renders nothing when id is empty and no href override is supplied', () => {
    const { container, rerender } = render(<ExplorerLink kind="tx" id="" />);
    expect(container.firstChild).toBeNull();

    rerender(<ExplorerLink kind="account" id="   " />);
    expect(container.firstChild).toBeNull();
  });
});
