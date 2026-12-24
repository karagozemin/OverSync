import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { buildHtlcReceipt } from '../lib/parseHtlcReceipt';
import HtlcReceiptCard from './HtlcReceiptCard';

describe('HtlcReceiptCard amount comparison (#554)', () => {
  it('shows exact breakdown and clears it when switching selected transfer', () => {
    const first = buildHtlcReceipt({
      orderId: 'order-a',
      direction: 'eth-to-xlm',
      amount: '1',
      fromToken: 'ETH',
      toToken: 'XLM',
      estimatedAmount: '100.0000001',
      destinationNetwork: 'stellar-testnet',
      status: 'completed',
      ethTxHash: '0x' + '1'.repeat(64),
      stellarTxHash: '2'.repeat(64),
      savedEstimate: {
        orderId: 'order-a',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '100.0000001',
      },
      recordedAmount: {
        orderId: 'order-a',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '100.0000000',
      },
    });

    const { rerender } = render(<HtlcReceiptCard receipt={first} />);
    expect(screen.getByText('Below estimate')).toBeInTheDocument();
    expect(screen.getByText('-0.0000001 XLM')).toBeInTheDocument();

    const second = buildHtlcReceipt({
      orderId: 'order-b',
      direction: 'xlm-to-eth',
      amount: '50',
      fromToken: 'XLM',
      toToken: 'ETH',
      estimatedAmount: '0.5',
      destinationNetwork: 'ethereum-sepolia',
      status: 'completed',
      ethTxHash: '0x' + '3'.repeat(64),
      stellarTxHash: '4'.repeat(64),
      savedEstimate: null,
      recordedAmount: {
        orderId: 'order-b',
        asset: 'ETH',
        network: 'ethereum-sepolia',
        amount: '0.500000000000000000',
      },
    });

    rerender(<HtlcReceiptCard receipt={second} />);
    expect(screen.getByText('Comparison unavailable')).toBeInTheDocument();
    expect(screen.queryByText('-0.0000001 XLM')).not.toBeInTheDocument();
    expect(screen.queryByText('Below estimate')).not.toBeInTheDocument();
  });
});
