import { describe, expect, it } from 'vitest';
import { compareReceiptAmounts } from './receiptAmountComparison';

describe('compareReceiptAmounts (#554)', () => {
  it('compares eth-to-xlm amounts at 7 decimals including a 1-stroop difference', () => {
    const result = compareReceiptAmounts({
      direction: 'eth-to-xlm',
      orderId: 'order-1',
      asset: 'XLM',
      network: 'stellar-testnet',
      expected: {
        orderId: 'order-1',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '100.0000001',
      },
      recorded: {
        orderId: 'order-1',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '100.0000000',
      },
    });

    expect(result.status).toBe('below_estimate');
    if (result.status !== 'unavailable') {
      expect(result.decimals).toBe(7);
      expect(result.differenceAtomic).toBe(-1n);
      expect(result.expectedFormatted).toBe('100.0000001');
      expect(result.recordedFormatted).toBe('100.0000000');
      expect(result.signedDifferenceFormatted).toBe('-0.0000001');
    }
  });

  it('compares xlm-to-eth amounts at 18 decimals including a 1-wei difference and large values', () => {
    const result = compareReceiptAmounts({
      direction: 'xlm-to-eth',
      orderId: 'order-2',
      asset: 'ETH',
      network: 'ethereum-sepolia',
      expected: {
        orderId: 'order-2',
        asset: 'ETH',
        network: 'ethereum-sepolia',
        amount: '9007199254740993.000000000000000001',
      },
      recorded: {
        orderId: 'order-2',
        asset: 'ETH',
        network: 'ethereum-sepolia',
        amount: '9007199254740993.000000000000000002',
      },
    });

    expect(result.status).toBe('above_estimate');
    if (result.status !== 'unavailable') {
      expect(result.decimals).toBe(18);
      expect(result.differenceAtomic).toBe(1n);
      expect(result.signedDifferenceFormatted).toBe('+0.000000000000000001');
    }
  });

  it('returns matched when expected and recorded amounts agree', () => {
    const result = compareReceiptAmounts({
      direction: 'eth-to-xlm',
      orderId: 'order-3',
      asset: 'XLM',
      network: 'stellar-testnet',
      expected: {
        orderId: 'order-3',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '50.5',
      },
      recorded: {
        orderId: 'order-3',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '50.5000000',
      },
    });

    expect(result.status).toBe('matched');
    if (result.status !== 'unavailable') {
      expect(result.differenceAtomic).toBe(0n);
      expect(result.signedDifferenceFormatted).toBe('0.0000000');
    }
  });

  it('returns unavailable for missing estimate, asset mismatch, network mismatch, and order mismatch', () => {
    const missing = compareReceiptAmounts({
      direction: 'eth-to-xlm',
      orderId: 'order-4',
      asset: 'XLM',
      network: 'stellar-testnet',
      expected: null,
      recorded: {
        orderId: 'order-4',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '10',
      },
    });
    expect(missing.status).toBe('unavailable');
    if (missing.status === 'unavailable') expect(missing.reason).toBe('missing_estimate');

    const assetMismatch = compareReceiptAmounts({
      direction: 'eth-to-xlm',
      orderId: 'order-4',
      asset: 'XLM',
      network: 'stellar-testnet',
      expected: {
        orderId: 'order-4',
        asset: 'USDC',
        network: 'stellar-testnet',
        amount: '10',
      },
      recorded: {
        orderId: 'order-4',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '10',
      },
    });
    expect(assetMismatch.status).toBe('unavailable');
    if (assetMismatch.status === 'unavailable') expect(assetMismatch.reason).toBe('asset_mismatch');

    const networkMismatch = compareReceiptAmounts({
      direction: 'eth-to-xlm',
      orderId: 'order-4',
      asset: 'XLM',
      network: 'stellar-testnet',
      expected: {
        orderId: 'order-4',
        asset: 'XLM',
        network: 'stellar-mainnet',
        amount: '10',
      },
      recorded: {
        orderId: 'order-4',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '10',
      },
    });
    expect(networkMismatch.status).toBe('unavailable');
    if (networkMismatch.status === 'unavailable') expect(networkMismatch.reason).toBe('network_mismatch');

    const orderMismatch = compareReceiptAmounts({
      direction: 'eth-to-xlm',
      orderId: 'order-4',
      asset: 'XLM',
      network: 'stellar-testnet',
      expected: {
        orderId: 'order-other',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '10',
      },
      recorded: {
        orderId: 'order-4',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '10',
      },
    });
    expect(orderMismatch.status).toBe('unavailable');
    if (orderMismatch.status === 'unavailable') expect(orderMismatch.reason).toBe('order_mismatch');
  });
});
