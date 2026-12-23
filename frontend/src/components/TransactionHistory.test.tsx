import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import TransactionHistory from './TransactionHistory';

vi.mock('../config/networks', () => ({ isTestnet: () => true }));
vi.mock('../features/refund/RefundDialog', () => ({ default: () => null }));
vi.mock('./CopyableIdentifier', () => ({
  default: ({ value }: { value: string }) => <span>{value}</span>,
}));
vi.mock('./OrderStaleBanner', () => ({ default: () => null }));

function makeTransaction(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    txHash: '0xabc',
    fromNetwork: 'ETH Sepolia',
    toNetwork: 'Stellar Testnet',
    fromToken: 'ETH',
    toToken: 'XLM',
    amount: '1',
    estimatedAmount: '100',
    status: 'pending',
    timestamp: Date.now(),
    direction: 'eth-to-xlm',
    ...overrides,
  };
}

function response(transactions: unknown[]) {
  return Promise.resolve({
    ok: true,
    json: async () => ({ transactions }),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('TransactionHistory recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn());
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  test('coalesces repeated reconnect events while a refresh is in flight', async () => {
    const pendingResponse = deferred<Awaited<ReturnType<typeof response>>>();
    vi.mocked(fetch).mockReturnValue(pendingResponse.promise);

    render(
      <TransactionHistory
        ethAddress="0xaaa"
        networkMode="testnet"
      />,
    );
    expect(fetch).toHaveBeenCalledTimes(1);

    fireEvent.offline(window);
    fireEvent.online(window);
    fireEvent.online(window);
    fireEvent.online(window);

    expect(fetch).toHaveBeenCalledTimes(1);
    pendingResponse.resolve(await response([]));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Refresh/i })).toBeEnabled();
    });
  });

  test('ignores a late response from the previous account', async () => {
    const oldResponse = deferred<Awaited<ReturnType<typeof response>>>();
    vi.mocked(fetch)
      .mockReturnValueOnce(oldResponse.promise)
      .mockImplementationOnce(() => response([makeTransaction({ id: 'account-b', amount: '2' })]));

    const { rerender } = render(
      <TransactionHistory ethAddress="0xaaa" networkMode="testnet" />,
    );
    rerender(<TransactionHistory ethAddress="0xbbb" networkMode="testnet" />);

    expect(await screen.findByText('2 ETH')).toBeInTheDocument();
    oldResponse.resolve(await response([makeTransaction({ id: 'account-a', amount: '1' })]));

    await waitFor(() => {
      expect(screen.queryByText('1 ETH')).not.toBeInTheDocument();
    });
    expect(screen.getByText('2 ETH')).toBeInTheDocument();
  });

  test('ignores a late response from the previous network', async () => {
    const oldResponse = deferred<Awaited<ReturnType<typeof response>>>();
    vi.mocked(fetch)
      .mockReturnValueOnce(oldResponse.promise)
      .mockImplementationOnce(() => response([makeTransaction({ id: 'mainnet-order', amount: '5' })]));

    const { rerender } = render(
      <TransactionHistory ethAddress="0xaaa" networkMode="testnet" />,
    );
    rerender(<TransactionHistory ethAddress="0xaaa" networkMode="mainnet" />);

    expect(await screen.findByText('5 ETH')).toBeInTheDocument();
    oldResponse.resolve(await response([makeTransaction({ id: 'testnet-order', amount: '1' })]));

    await waitFor(() => {
      expect(screen.queryByText('1 ETH')).not.toBeInTheDocument();
    });
    expect(screen.getByText('5 ETH')).toBeInTheDocument();
  });

  test('keeps the successful view marked stale after failed recovery and supports retry', async () => {
    vi.mocked(fetch)
      .mockImplementationOnce(() => response([makeTransaction()]))
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => response([makeTransaction({ status: 'completed', amount: '3' })]));

    render(
      <TransactionHistory
        ethAddress="0xaaa"
        networkMode="testnet"
      />,
    );
    expect(await screen.findByText('1 ETH')).toBeInTheDocument();

    fireEvent.offline(window);
    expect(screen.getByText('May be stale')).toBeInTheDocument();
    expect(screen.getByText(/Showing your last saved account history/i)).toBeInTheDocument();

    fireEvent.online(window);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Retry/i })).toBeEnabled();
    });
    expect(screen.getByText('1 ETH')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(await screen.findByText('3 ETH')).toBeInTheDocument();
    expect(screen.queryByText('May be stale')).not.toBeInTheDocument();
  });

  test('renders duplicate coordinator rows only once', async () => {
    const duplicateA = makeTransaction({ id: 'same-order' });
    const duplicateB = makeTransaction({ id: 'same-order', status: 'completed' });
    vi.mocked(fetch).mockImplementationOnce(() => response([duplicateA, duplicateB]));

    render(
      <TransactionHistory
        ethAddress="0xaaa"
        networkMode="testnet"
      />,
    );

    await screen.findByText('1 ETH');
    expect(screen.getAllByText('1 ETH')).toHaveLength(1);
    expect(screen.getByText('completed')).toBeInTheDocument();
  });
});
