/**
 * Transaction history date filter (issue #587).
 *
 * The orders API stub honours `from` (inclusive) and `to` (exclusive) in Unix
 * seconds, and the component translates inclusive local calendar dates into
 * that half-open interval before paging.
 */
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import TransactionHistory from './TransactionHistory';

const ETH_ADDRESS = '0x1111111111111111111111111111111111111111';
const STELLAR_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422';
const STORAGE_KEY = 'oversync_transactions_v2';

interface FixtureOrder {
  id: string;
  createdAt: number;
  amount: string;
}

function toCoordinatorOrder(order: FixtureOrder) {
  return {
    id: order.id,
    direction: 'eth_to_xlm',
    status: 'completed',
    hashlock: '0x' + order.id.replace(/-/g, '').padEnd(64, 'a').slice(0, 64),
    src: {
      chain: 'ethereum',
      address: ETH_ADDRESS,
      asset: 'native',
      amount: order.amount + '0'.repeat(18),
      safetyDeposit: '10',
      orderId: '0x' + order.id.replace(/-/g, '').padEnd(64, 'b').slice(0, 64),
      lockTx: '0x' + order.id.replace(/-/g, '').padEnd(64, 'c').slice(0, 64),
      lockBlock: 1,
      timelock: 1_800_000_000,
    },
    dst: {
      chain: 'stellar',
      address: STELLAR_ADDRESS,
      asset: 'native',
      amount: order.amount + '0'.repeat(7),
      orderId: '0x' + 'd'.repeat(64),
      lockTx: null,
      lockBlock: null,
      timelock: 1_700_000_000,
    },
    secret: { revealed: true, preimage: null, revealedTx: null },
    resolver: '0x' + 'e'.repeat(40),
    createdAt: order.createdAt,
    updatedAt: order.createdAt,
  };
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function localNoonSeconds(year: number, monthIndex: number, day: number): number {
  return Math.floor(new Date(year, monthIndex, day, 12, 0, 0).getTime() / 1000);
}

const DAY1 = localNoonSeconds(2024, 2, 10);
const DAY2 = localNoonSeconds(2024, 2, 11);
const DAY3 = localNoonSeconds(2024, 2, 12);

const ORDERS: FixtureOrder[] = [
  { id: 'day1-order', createdAt: DAY1, amount: '1' },
  { id: 'day2-order', createdAt: DAY2, amount: '2' },
  { id: 'day3-order', createdAt: DAY3, amount: '3' },
];

let requests: Array<Record<string, string>> = [];

function installStub(orders: FixtureOrder[] = ORDERS) {
  requests = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://coordinator.test');
    const query = Object.fromEntries(url.searchParams.entries());
    requests.push(query);

    let rows = orders.slice();
    if (query.from !== undefined) rows = rows.filter((o) => o.createdAt >= Number(query.from));
    if (query.to !== undefined) rows = rows.filter((o) => o.createdAt < Number(query.to));

    let start = 0;
    if (query.cursor) {
      const idx = rows.findIndex((o) => o.id === query.cursor);
      start = idx === -1 ? rows.length : idx + 1;
    }
    const limit = Number(query.limit ?? 5);
    const page = rows.slice(start, start + limit);
    const hasMore = start + limit < rows.length;
    const last = page[page.length - 1];
    return jsonResponse(200, {
      transactions: page.map(toCoordinatorOrder),
      pagination: {
        limit,
        count: page.length,
        hasMore,
        nextCursor: hasMore && last ? last.id : null,
      },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  installStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TransactionHistory date filter', () => {
  test('has labelled date fields, clear action, and translates local dates to a half-open UTC range', async () => {
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());
    expect(screen.getByText('2 ETH')).toBeInTheDocument();
    expect(screen.getByText('3 ETH')).toBeInTheDocument();
    expect(requests[0].from).toBeUndefined();
    expect(requests[0].to).toBeUndefined();

    const from = screen.getByLabelText('From date');
    const to = screen.getByLabelText('To date');
    expect(from).toHaveAttribute('type', 'date');
    expect(to).toHaveAttribute('type', 'date');

    fireEvent.change(from, { target: { value: '2024-03-11' } });
    fireEvent.change(to, { target: { value: '2024-03-11' } });

    await waitFor(() => expect(screen.getByText('2 ETH')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('1 ETH')).not.toBeInTheDocument());
    expect(screen.queryByText('3 ETH')).not.toBeInTheDocument();

    const last = requests[requests.length - 1];
    expect(last.from).toBe(String(Math.floor(new Date(2024, 2, 11).getTime() / 1000)));
    // Exclusive upper bound is local midnight of the next calendar day.
    expect(last.to).toBe(String(Math.floor(new Date(2024, 2, 12).getTime() / 1000)));
    expect(last.cursor).toBeUndefined();

    expect(screen.getByRole('button', { name: /clear dates/i })).toBeInTheDocument();
  });

  test('shows empty-range feedback when no order matches', async () => {
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2024-04-01' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2024-04-02' } });

    expect(await screen.findByText('No transactions in this date range')).toBeInTheDocument();
    expect(screen.queryByText('1 ETH')).not.toBeInTheDocument();
  });

  test('clear dates restores the unbounded query and full list', async () => {
    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2024-03-11' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2024-03-11' } });
    await waitFor(() => expect(screen.queryByText('1 ETH')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /clear dates/i }));

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());
    expect(screen.getByText('3 ETH')).toBeInTheDocument();
    const last = requests[requests.length - 1];
    expect(last.from).toBeUndefined();
    expect(last.to).toBeUndefined();
  });

  test('resets paging on filter change so a cursor from the old filter is not reused', async () => {
    const many: FixtureOrder[] = Array.from({ length: 8 }, (_, i) => ({
      id: `order-${String(i + 1).padStart(2, '0')}`,
      createdAt: DAY2 - i,
      amount: String(i + 1),
    }));
    installStub(many);

    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByRole('button', { name: /load more/i })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /load more/i }));
    await waitFor(() => expect(requests.some((r) => r.cursor)).toBe(true));

    const before = requests.length;
    fireEvent.change(screen.getByLabelText('From date'), {
      target: { value: '2024-03-11' },
    });
    fireEvent.change(screen.getByLabelText('To date'), {
      target: { value: '2024-03-11' },
    });

    await waitFor(() => expect(requests.length).toBeGreaterThan(before));
    const filterRequests = requests.slice(before);
    expect(filterRequests.length).toBeGreaterThan(0);
    for (const req of filterRequests) {
      expect(req.cursor).toBeUndefined();
    }
  });

  test('does not erase cached transactions outside the selected range', async () => {
    const cachedOutside = {
      id: 'cached-old-order',
      txHash: '0x' + '1'.repeat(64),
      fromNetwork: 'ETH Sepolia',
      toNetwork: 'Stellar Testnet',
      fromToken: 'ETH',
      toToken: 'XLM',
      amount: '9',
      estimatedAmount: '9',
      status: 'completed',
      timestamp: new Date(2024, 2, 1, 12, 0, 0).getTime(),
      direction: 'eth-to-xlm',
      networkMode: 'testnet',
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify([cachedOutside]));

    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await waitFor(() => expect(screen.getByText('9 ETH')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2024-03-11' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2024-03-11' } });

    await waitFor(() => expect(screen.getByText('2 ETH')).toBeInTheDocument());
    expect(screen.queryByText('9 ETH')).not.toBeInTheDocument();

    const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as Array<{ id: string }>;
    expect(persisted.some((tx) => tx.id === 'cached-old-order')).toBe(true);
    expect(persisted.some((tx) => tx.id === 'day2-order')).toBe(true);
  });

  test('discards a stale response after a rapid filter change', async () => {
    const pending: Array<{
      url: URL;
      resolve: (response: Response) => void;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (input: RequestInfo | URL) =>
          new Promise<Response>((resolve) => {
            pending.push({ url: new URL(String(input), 'http://coordinator.test'), resolve });
          })
      )
    );

    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await waitFor(() => expect(pending).toHaveLength(1));

    const stale: FixtureOrder = { id: 'stale-order', createdAt: DAY1, amount: '1' };
    const fresh: FixtureOrder = { id: 'fresh-order', createdAt: DAY2, amount: '2' };

    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2024-03-11' } });
    await waitFor(() => expect(pending).toHaveLength(2));

    // The newer request answers first.
    await act(async () => {
      pending[1].resolve(
        jsonResponse(200, {
          transactions: [toCoordinatorOrder(fresh)],
          pagination: { limit: 5, count: 1, hasMore: false, nextCursor: null },
        })
      );
    });
    await waitFor(() => expect(screen.getByText('2 ETH')).toBeInTheDocument());

    // The older request answers late and must not replace the current list.
    await act(async () => {
      pending[0].resolve(
        jsonResponse(200, {
          transactions: [toCoordinatorOrder(stale)],
          pagination: { limit: 5, count: 1, hasMore: false, nextCursor: null },
        })
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText('2 ETH')).toBeInTheDocument();
    expect(screen.queryByText('1 ETH')).not.toBeInTheDocument();
  });

  test('rejects an invalid calendar range without sending a request', async () => {
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());
    const before = requests.length;

    // Set To date first to a date before From date: min/max attributes are
    // advisory in jsdom, so the component's own validation must surface it.
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2024-03-12' } });
    await waitFor(() => expect(requests.length).toBe(before + 1));
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2024-03-11' } });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/on or before/i);
    expect(requests.length).toBe(before + 1);
  });
});
