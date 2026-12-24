/** Reconnect behaviour of the transaction history list: stale marker, coalescing and account scope. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import TransactionHistory from './TransactionHistory';

const network = vi.hoisted(() => ({ testnet: true }));

vi.mock('../config/networks', () => ({ isTestnet: () => network.testnet }));
vi.mock('../features/refund/RefundDialog', () => ({ default: () => null }));

const STORAGE_KEY = 'oversync_transactions_v2';

function makeOrder(id: string, amount: string, status = 'src_locked', address = '0xaaa') {
  return {
    id,
    direction: 'eth_to_xlm',
    status,
    hashlock: `0xhash-${id}`,
    src: {
      chain: 'ethereum',
      address,
      asset: 'native',
      amount: `${amount}${'0'.repeat(18)}`,
      safetyDeposit: '0',
      orderId: `0xorder-${id}`,
      lockTx: `0xlock-${id}`,
      lockBlock: 1,
      timelock: 9999999999,
    },
    dst: {
      chain: 'stellar',
      address: 'GSTELLAR',
      asset: 'native',
      amount: `${amount}${'0'.repeat(7)}`,
      orderId: null,
      lockTx: null,
      lockBlock: null,
      timelock: null,
    },
    secret: { revealed: false, preimage: null, revealedTx: null },
    resolver: null,
    createdAt: Math.floor(Date.now() / 1000),
    updatedAt: Math.floor(Date.now() / 1000),
  };
}

function response(orders: unknown[]): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      transactions: orders,
      pagination: { limit: 5, count: orders.length, hasMore: false, nextCursor: null },
    }),
  } as unknown as Response;
}

function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('TransactionHistory reconnect', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    network.testnet = true;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('coalesces repeated reconnect events while a refresh is in flight', async () => {
    const refresh = deferred();
    fetchMock
      .mockResolvedValueOnce(response([makeOrder('a', '1')]))
      .mockReturnValueOnce(refresh.promise);

    render(<TransactionHistory ethAddress="0xaaa" />);
    expect(await screen.findByText('1 ETH')).toBeInTheDocument();

    fireEvent.offline(window);
    fireEvent.online(window);
    fireEvent.online(window);
    fireEvent.online(window);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => refresh.resolve(response([makeOrder('a', '1', 'completed')])));
    await waitFor(() => expect(screen.queryByText('May be stale')).not.toBeInTheDocument());
    expect(screen.getAllByText('1 ETH')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('keeps the last rows marked stale after a failed recovery and supports a manual retry', async () => {
    fetchMock
      .mockResolvedValueOnce(response([makeOrder('a', '1')]))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response([makeOrder('a', '1', 'completed')]));

    render(<TransactionHistory ethAddress="0xaaa" />);
    expect(await screen.findByText('1 ETH')).toBeInTheDocument();
    expect(screen.queryByText('May be stale')).not.toBeInTheDocument();

    fireEvent.offline(window);
    expect(screen.getByText('May be stale')).toBeInTheDocument();

    fireEvent.online(window);
    expect(await screen.findByText('Could not load transaction history')).toBeInTheDocument();
    expect(screen.getByText('1 ETH')).toBeInTheDocument();
    expect(screen.getByText('May be stale')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry history' }));
    await waitFor(() => expect(screen.queryByText('May be stale')).not.toBeInTheDocument());
    expect(screen.getAllByText('1 ETH')).toHaveLength(1);
    expect(screen.getByText('completed')).toBeInTheDocument();
  });

  test('ignores a late response from the previous account', async () => {
    const late = deferred();
    fetchMock
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(response([makeOrder('b', '2', 'src_locked', '0xbbb')]));

    const { rerender } = render(<TransactionHistory ethAddress="0xaaa" />);
    rerender(<TransactionHistory ethAddress="0xbbb" />);
    expect(await screen.findByText('2 ETH')).toBeInTheDocument();

    await act(async () => late.resolve(response([makeOrder('a', '1')])));
    expect(screen.queryByText('1 ETH')).not.toBeInTheDocument();
    expect(screen.getByText('2 ETH')).toBeInTheDocument();
  });

  test('ignores a late response from the previous network', async () => {
    const late = deferred();
    fetchMock
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(response([makeOrder('m', '5')]));

    const { rerender } = render(<TransactionHistory ethAddress="0xaaa" />);
    network.testnet = false;
    rerender(<TransactionHistory ethAddress="0xaaa" />);
    expect(await screen.findByText('5 ETH')).toBeInTheDocument();

    await act(async () => late.resolve(response([makeOrder('t', '1')])));
    expect(screen.queryByText('1 ETH')).not.toBeInTheDocument();
    expect(screen.getByText('5 ETH')).toBeInTheDocument();
  });

  test('hides rows saved for another account and keeps them in storage', async () => {
    const saved = (id: string, amount: string, ethAddress: string) => ({
      id,
      txHash: `0xlock-${id}`,
      fromNetwork: 'ETH Sepolia',
      toNetwork: 'Stellar Testnet',
      fromToken: 'ETH',
      toToken: 'XLM',
      amount,
      estimatedAmount: amount,
      status: 'pending',
      timestamp: Date.now(),
      direction: 'eth-to-xlm',
      networkMode: 'testnet',
      ethAddress,
    });
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([saved('mine', '3', '0xAAA'), saved('other', '4', '0xbbb')])
    );
    fetchMock.mockResolvedValueOnce(response([]));

    render(<TransactionHistory ethAddress="0xaaa" />);
    expect(await screen.findByText('3 ETH')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('4 ETH')).not.toBeInTheDocument();

    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as Array<{ id: string }>;
    expect(stored.map(({ id }) => id).sort()).toEqual(['mine', 'other']);
  });
});
