import { describe, it, expect } from 'vitest';
import { explorerUrl, horizonUrl, normalizeNetwork } from './stellarExplorer.js';

const TX_HASH = 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
const ACCOUNT_ID = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTWXYZ';

describe('stellarExplorer URL helpers', () => {
  describe('normalizeNetwork', () => {
    it('defaults to testnet when omitted or given unknown values', () => {
      expect(normalizeNetwork()).toBe('testnet');
      expect(normalizeNetwork(undefined)).toBe('testnet');
      expect(normalizeNetwork(null)).toBe('testnet');
      expect(normalizeNetwork('')).toBe('testnet');
      expect(normalizeNetwork('testnet')).toBe('testnet');
      expect(normalizeNetwork('stellar')).toBe('testnet');
      expect(normalizeNetwork('futurenet')).toBe('testnet');
      expect(normalizeNetwork('unknown-net')).toBe('testnet');
      expect(normalizeNetwork(42)).toBe('testnet');
    });

    it('selects public only for public or mainnet', () => {
      expect(normalizeNetwork('public')).toBe('public');
      expect(normalizeNetwork('mainnet')).toBe('public');
      expect(normalizeNetwork('PUBLIC')).toBe('public');
      expect(normalizeNetwork('  MainNet  ')).toBe('public');
    });
  });

  describe('explorerUrl', () => {
    it('defaults to testnet for tx and account links', () => {
      expect(explorerUrl({ kind: 'tx', id: TX_HASH })).toBe(
        `https://stellar.expert/explorer/testnet/tx/${TX_HASH}`
      );
      expect(explorerUrl({ kind: 'account', id: ACCOUNT_ID })).toBe(
        `https://stellar.expert/explorer/testnet/account/${ACCOUNT_ID}`
      );
      expect(explorerUrl({ id: TX_HASH })).toBe(
        `https://stellar.expert/explorer/testnet/tx/${TX_HASH}`
      );
    });

    it('builds mainnet links for public and mainnet networks', () => {
      expect(explorerUrl({ network: 'public', kind: 'tx', id: TX_HASH })).toBe(
        `https://stellar.expert/explorer/public/tx/${TX_HASH}`
      );
      expect(explorerUrl({ network: 'mainnet', kind: 'account', id: ACCOUNT_ID })).toBe(
        `https://stellar.expert/explorer/public/account/${ACCOUNT_ID}`
      );
    });

    it('falls back to testnet for unknown network values', () => {
      expect(explorerUrl({ network: 'staging', kind: 'tx', id: TX_HASH })).toBe(
        `https://stellar.expert/explorer/testnet/tx/${TX_HASH}`
      );
      expect(explorerUrl({ network: 'stellar-testnet', kind: 'account', id: ACCOUNT_ID })).toBe(
        `https://stellar.expert/explorer/testnet/account/${ACCOUNT_ID}`
      );
    });

    it('returns null for empty, missing, or non-string id or unknown kind', () => {
      expect(explorerUrl()).toBeNull();
      expect(explorerUrl({ network: 'testnet', kind: 'tx', id: '' })).toBeNull();
      expect(explorerUrl({ network: 'public', kind: 'tx', id: '   ' })).toBeNull();
      expect(explorerUrl({ network: 'public', kind: 'tx', id: null })).toBeNull();
      expect(explorerUrl({ network: 'public', kind: 'tx', id: 123 })).toBeNull();
      expect(explorerUrl({ network: 'public', kind: 'ledger', id: TX_HASH })).toBeNull();
    });
  });

  describe('horizonUrl', () => {
    it('defaults to testnet Horizon for transactions and accounts', () => {
      expect(horizonUrl({ kind: 'tx', id: TX_HASH })).toBe(
        `https://horizon-testnet.stellar.org/transactions/${TX_HASH}`
      );
      expect(horizonUrl({ kind: 'account', id: ACCOUNT_ID })).toBe(
        `https://horizon-testnet.stellar.org/accounts/${ACCOUNT_ID}`
      );
    });

    it('uses public Horizon for public and mainnet', () => {
      expect(horizonUrl({ network: 'public', kind: 'tx', id: TX_HASH })).toBe(
        `https://horizon.stellar.org/transactions/${TX_HASH}`
      );
      expect(horizonUrl({ network: 'mainnet', kind: 'account', id: ACCOUNT_ID })).toBe(
        `https://horizon.stellar.org/accounts/${ACCOUNT_ID}`
      );
    });

    it('falls back to testnet Horizon for unknown network values', () => {
      expect(horizonUrl({ network: 'devnet', kind: 'tx', id: TX_HASH })).toBe(
        `https://horizon-testnet.stellar.org/transactions/${TX_HASH}`
      );
    });

    it('returns null for empty or invalid id or kind', () => {
      expect(horizonUrl()).toBeNull();
      expect(horizonUrl({ kind: 'tx', id: '' })).toBeNull();
      expect(horizonUrl({ kind: 'account', id: '   ' })).toBeNull();
      expect(horizonUrl({ kind: 'operation', id: TX_HASH })).toBeNull();
    });
  });
});
