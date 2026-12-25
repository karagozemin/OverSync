import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { historyTransaction } from '../lib/receiptHistory';
import TransactionHistory from './TransactionHistory';

vi.mock('../features/refund/RefundDialog', () => ({ default: () => null }));
vi.mock('../config/networks', () => ({ isTestnet: () => true }));

const order = {
  id: 'public-a', direction: 'eth_to_xlm', status: 'completed', createdAt: 1700000000,
  src: { amount: '1000000000000000000', orderId: 'chain-a', lockTx: '0x' + '1'.repeat(64) },
  dst: { chain: 'stellar', asset: 'native', amount: '1000000000', lockTx: '2'.repeat(64) },
};

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('matches a saved estimate to a coordinator history row and renders the receipt', async () => {
  localStorage.setItem('oversync_transactions_v2', JSON.stringify([{
    id: 'public-a', direction: 'eth-to-xlm', networkMode: 'testnet', toNetwork: 'Stellar Testnet',
    toToken: 'XLM', estimatedAmount: '100.0000001', amount: '1', fromToken: 'ETH',
    status: 'completed', timestamp: 1700000000000, txHash: order.src.lockTx,
  }]));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true, json: async () => ({ transactions: [order], pagination: { nextCursor: null, hasMore: false, count: 1 } }),
  }));
  render(<TransactionHistory ethAddress={'0x' + 'a'.repeat(40)} />);
  fireEvent.click(await screen.findByTitle('View HTLC settlement receipt'));
  expect(await screen.findByText('-0.0000001 XLM')).toBeInTheDocument();
});

it('never substitutes the recorded value for a missing or unrelated estimate', () => {
  const tx = historyTransaction(order, 'testnet');
  expect(tx.estimatedAmount).toBe('');
  const local = { ...tx, estimatedAmount: '10' };
  expect(historyTransaction(order, 'mainnet', local).estimatedAmount).toBe('');
  expect(historyTransaction({ ...order, id: 'b' }, 'testnet', local).estimatedAmount).toBe('');
  expect(historyTransaction({ ...order, dst: { ...order.dst, asset: 'USDC' } }, 'testnet', local).recordedAmount).toBeNull();
});
