/**
 * Transaction history pagination.
 *
 * The orders API is stubbed with a *keyset* paginator: a cursor names the last
 * order of the previous page and the stub serves whatever follows it. That is
 * deliberate — an offset-based stub would let an off-by-one in the component
 * pass, which is the exact failure this suite exists to catch.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import TransactionHistory from './TransactionHistory';
import type { Transaction } from '../lib/orderRecovery';

const ETH_ADDRESS = '0x1111111111111111111111111111111111111111';
const STELLAR_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422';

interface FixtureOrder {
  id: string;
  createdAt: number;
  amount: string;
}

function makeOrders(count: number, baseCreatedAt: number): FixtureOrder[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `order-${String(i + 1).padStart(2, '0')}`,
    createdAt: baseCreatedAt - i,
    amount: String(i + 1),
  }));
}

/** Atomic units, so the component's own decimal scaling is exercised. */
const ETH_DECIMALS = 18;
const XLM_DECIMALS = 7;

function toAtomic(amount: string, decimals: number): string {
  return `${amount}${'0'.repeat(decimals)}`;
}

/** Coordinator-shaped payload: raw amounts in atomic units. */
function toCoordinatorOrder(order: FixtureOrder) {
  return {
    id: order.id,
    direction: 'eth_to_xlm',
    status: 'completed',
    hashlock: '0x' + order.id.replace(/-/g, '').padEnd(64, 'a'),
    src: {
      chain: 'ethereum',
      address: ETH_ADDRESS,
      asset: 'native',
      amount: toAtomic(order.amount, ETH_DECIMALS),
      safetyDeposit: '10',
      orderId: '0x' + order.id.replace(/-/g, '').padEnd(64, 'b'),
      lockTx: '0x' + order.id.replace(/-/g, '').padEnd(64, 'c'),
      lockBlock: 1,
      timelock: 1_800_000_000,
    },
    dst: {
      chain: 'stellar',
      address: STELLAR_ADDRESS,
      asset: 'native',
      amount: toAtomic(order.amount, XLM_DECIMALS),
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

interface StubState {
  orders: FixtureOrder[];
  /** Inserted the first time page one is served — a new order mid-walk. */
  insertAfterFirstPage: FixtureOrder | null;
  /** Cursors the stub refuses to serve. */
  rejectCursors: Set<string>;
  requests: Array<Record<string, string>>;
  pageLimit: number;
}

let state: StubState;

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function installOrdersApiStub() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://coordinator.test');
    const query = Object.fromEntries(url.searchParams.entries());
    state.requests.push(query);

    const requestedNetwork = query.network;
    if (requestedNetwork !== 'testnet') {
      return jsonResponse(400, {
        error: 'network_mismatch',
        message: 'This coordinator serves testnet, not ' + requestedNetwork,
      });
    }

    if (query.cursor && state.rejectCursors.has(query.cursor)) {
      return jsonResponse(400, {
        error: 'invalid_cursor',
        reason: 'user_mismatch',
        message: 'Cursor was issued for a different user',
      });
    }

    let rows = state.orders;

    // A new order lands after the caller has already seen page one, i.e.
    // while page two is being served. Inserting it on the first request would
    // just put it on page one and test nothing.
    if (state.insertAfterFirstPage && state.requests.length === 2) {
      rows = [state.insertAfterFirstPage, ...rows];
      state.orders = rows;
      state.insertAfterFirstPage = null;
    }

    let start = 0;
    if (query.cursor) {
      // The cursor names the last order of the previous page. Rows inserted
      // above it must not move the boundary.
      const boundary = rows.findIndex((o) => o.id === query.cursor);
      start = boundary === -1 ? rows.length : boundary + 1;
    }

    const limit = Number(query.limit ?? state.pageLimit);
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

/** Each order renders as "<amount> ETH" — count them to detect duplicates. */
function renderedOrderIds(orders: FixtureOrder[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const order of orders) {
    const found = screen.queryAllByText(`${order.amount} ETH`, { exact: true });
    counts.set(order.id, found.length);
  }
  return counts;
}

function loadMoreButton() {
  return screen.queryByRole('button', { name: /load more/i });
}

/** Click "Load more" until the coordinator stops handing out cursors. */
async function walkToEnd(user: ReturnType<typeof userEvent.setup>) {
  for (let guard = 0; guard < 20; guard += 1) {
    const button = loadMoreButton();
    if (!button) return;
    const before = state.requests.length;
    await user.click(button);
    await waitFor(() => expect(state.requests.length).toBe(before + 1));
    // Let the fold into the list settle before looking for the next cursor.
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  }
  throw new Error('Load more never went away');
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  state = {
    // 12 orders at 5 per page => three pages (5, 5, 2).
    orders: makeOrders(12, 1_700_000_000),
    insertAfterFirstPage: null,
    rejectCursors: new Set(),
    requests: [],
    pageLimit: 5,
  };
  installOrdersApiStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TransactionHistory cursor pagination', () => {
  test('lists every order exactly once across three pages', async () => {
    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());
    expect(screen.getByText('1 ETH')).toBeInTheDocument();
    expect(screen.getByText('5 ETH')).toBeInTheDocument();
    expect(screen.queryByText('6 ETH')).not.toBeInTheDocument();

    await user.click(loadMoreButton()!);
    await waitFor(() => expect(screen.getByText('6 ETH')).toBeInTheDocument());

    await user.click(loadMoreButton()!);
    await waitFor(() => expect(screen.getByText('12 ETH')).toBeInTheDocument());

    for (const [id, count] of renderedOrderIds(state.orders)) {
      expect(count, `${id} should render exactly once`).toBe(1);
    }
  });

  test('hides the Load more button on the final page', async () => {
    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(loadMoreButton()).toBeInTheDocument());
    await user.click(loadMoreButton()!);
    await waitFor(() => expect(screen.getByText('6 ETH')).toBeInTheDocument());
    await user.click(loadMoreButton()!);

    await waitFor(() => expect(screen.queryByText('12 ETH')).toBeInTheDocument());
    expect(loadMoreButton()).not.toBeInTheDocument();
  });

  test('an inserted row does not hide an existing order', async () => {
    const user = userEvent.setup();
    const newcomer: FixtureOrder = {
      id: 'order-00',
      createdAt: 1_700_000_001,
      amount: '99',
    };
    state.insertAfterFirstPage = newcomer;

    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());
    expect(screen.queryByText('99 ETH')).not.toBeInTheDocument();

    await user.click(loadMoreButton()!);
    await waitFor(() => expect(screen.getByText('6 ETH')).toBeInTheDocument());
    await walkToEnd(user);

    // Everything from the original fixture still shows, none of it twice. The
    // newcomer is newer than the page-one boundary, so it is correctly not in
    // this walk — it shows up on the next refresh.
    for (const order of state.orders.filter((o) => o.id !== newcomer.id)) {
      expect(screen.getAllByText(`${order.amount} ETH`, { exact: true }), order.id).toHaveLength(1);
    }
    expect(screen.getByText('12 ETH')).toBeInTheDocument();
    expect(screen.queryByText('99 ETH')).not.toBeInTheDocument();
  });

  test('sends the coordinator cursor back verbatim', async () => {
    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(loadMoreButton()).toBeInTheDocument());
    await user.click(loadMoreButton()!);
    await waitFor(() => expect(screen.getByText('6 ETH')).toBeInTheDocument());

    // First request has no cursor; the second repeats the token the stub issued.
    expect(state.requests[0].cursor).toBeUndefined();
    expect(state.requests[1].cursor).toBe('order-05');
  });

  test('refresh restarts from the newest page', async () => {
    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(loadMoreButton()).toBeInTheDocument());
    await user.click(loadMoreButton()!);
    await waitFor(() => expect(screen.getByText('6 ETH')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(state.requests).toHaveLength(3));
    expect(state.requests[2].cursor).toBeUndefined();
  });
});

describe('TransactionHistory invalid cursor', () => {
  test('shows the error and no partial silent page', async () => {
    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(loadMoreButton()).toBeInTheDocument());
    state.rejectCursors.add('order-05');

    await user.click(loadMoreButton()!);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/cursor was issued for a different user/i)).toBeInTheDocument();

    // The already-loaded page stays put — a rejected cursor must not read as a
    // successful, merely short, final page.
    for (const order of state.orders.slice(0, 5)) {
      expect(screen.getAllByText(`${order.amount} ETH`, { exact: true }), order.id).toHaveLength(1);
    }
    expect(screen.queryByText('6 ETH')).not.toBeInTheDocument();
    expect(loadMoreButton()).not.toBeInTheDocument();
  });

  test('surfaces a coordinator outage instead of an empty-looking history', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(503, { error: 'unavailable', message: 'Coordinator is down' }))
    );

    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/coordinator is down/i)).toBeInTheDocument();
  });
});

describe('Refund window row navigation (#549)', () => {
  const STORAGE_KEY = 'oversync_transactions_v2';
  const NOW_SEC = Math.floor(Date.now() / 1000);

  function refundTx(overrides: Partial<Transaction> & { hash?: string } = {}): Transaction {
    const hash = overrides.hash ?? '0xabcdef0123456789';
    return {
      id: 'refund-nav-01',
      txHash: hash,
      ethTxHash: hash,
      stellarTxHash: hash,
      fromNetwork: 'ETH Sepolia',
      toNetwork: 'Stellar Testnet',
      fromToken: 'ETH',
      toToken: 'XLM',
      amount: '1',
      estimatedAmount: '1',
      status: 'pending',
      timestamp: Date.now(),
      direction: 'eth-to-xlm',
      timelockUnixSeconds: NOW_SEC - 100,
      ...overrides,
    } as Transaction;
  }

  function installEmptyHistoryStub() {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        transactions: [],
        pagination: { limit: 5, count: 0, hasMore: false, nextCursor: null },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('clicking a refund-window entry focuses and highlights its matching history row', async () => {
    const tx = refundTx();
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([tx]));
    installEmptyHistoryStub();

    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());

    const entry = screen.getByRole('button', { name: `Go to transaction ${tx.id}` });
    await user.click(entry);

    const row = document.getElementById(`refund-row-${tx.id}`);
    expect(row).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(row).toHaveClass('ring-2 ring-cyan-400');
  });
  test('keyboard activation (Enter) navigates to the matching row', async () => {
    const tx = refundTx();
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([tx]));
    installEmptyHistoryStub();

    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());

    const entry = screen.getByRole('button', { name: `Go to transaction ${tx.id}` });
    const row = document.getElementById(`refund-row-${tx.id}`);

    entry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(row).toHaveClass('ring-2 ring-cyan-400');
  });

  test('keyboard activation (Space) navigates to the matching row', async () => {
    const tx = refundTx();
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([tx]));
    installEmptyHistoryStub();

    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());

    const entry = screen.getByRole('button', { name: `Go to transaction ${tx.id}` });
    const row = document.getElementById(`refund-row-${tx.id}`);

    entry.focus();
    await user.keyboard(' ');
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(row).toHaveClass('ring-2 ring-cyan-400');
  });

  test('activating an entry when the filter hides the row reveals and focuses it', async () => {
    const tx = refundTx();
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([tx]));
    installEmptyHistoryStub();

    const user = userEvent.setup();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());

    // A filter that hides pending rows removes the matching row from the DOM.
    await user.click(screen.getByRole('button', { name: /completed/i }));
    await waitFor(() => expect(screen.queryByText('1 ETH')).not.toBeInTheDocument());
    expect(document.getElementById(`refund-row-${tx.id}`)).not.toBeInTheDocument();

    // Activating the refund-window entry still reveals and moves to the row.
    const entry = screen.getByRole('button', { name: `Go to transaction ${tx.id}` });
    await user.click(entry);

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());
    const row = document.getElementById(`refund-row-${tx.id}`);
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(row).toHaveClass('ring-2 ring-cyan-400');
  });

  test('refund window grouping and refund checks stay intact', async () => {
    const eligible = refundTx({
      id: 'refund-eligible-01',
      hash: '0x1111000000000000000000000000000000000000000000000000000000000001',
      onChainOrderId: '0xonchain',
      htlcContractAddress: '0xcontract',
      amountWei: '1000000000000000000',
    });
    const upcoming = refundTx({
      id: 'refund-upcoming-01',
      hash: '0x2222000000000000000000000000000000000000000000000000000000000002',
      timelockUnixSeconds: NOW_SEC + 100000,
    });
    const unknown = refundTx({
      id: 'refund-unknown-01',
      hash: '0x3333000000000000000000000000000000000000000000000000000000000003',
      timelockUnixSeconds: null,
    });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([eligible, upcoming, unknown]));
    installEmptyHistoryStub();

    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);

    await waitFor(() => expect(document.body.textContent).toContain('Eligible now (1)'));

    // All three refund groups render with their respective transaction.
    expect(document.body.textContent).toContain('Upcoming (1)');
    expect(document.body.textContent).toContain('Eligible now (1)');
    expect(document.body.textContent).toContain('Unknown (1)');

    // Only the refundable pending entry exposes a Refund action; execution stays
    // behind the existing canRefund / canManualRefundXlm checks.
    expect(screen.getByRole('button', { name: 'Refund' })).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'Refund' })).toHaveLength(1);
  });

  test('refund row highlight resets cleanly on account change', async () => {
    const tx = refundTx();
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([tx]));
    installEmptyHistoryStub();

    const user = userEvent.setup();
    const { rerender } = render(
      <TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />,
    );

    await waitFor(() => expect(screen.getByText('1 ETH')).toBeInTheDocument());

    const entry = screen.getByRole('button', { name: `Go to transaction ${tx.id}` });
    await user.click(entry);
    await waitFor(() => {
      const row = document.getElementById(`refund-row-${tx.id}`);
      expect(document.activeElement).toBe(row);
      expect(row).toHaveClass('ring-2 ring-cyan-400');
    });

    // Switching accounts resets the refund UI state (highlight cleared) without
    // losing the underlying refund-window entries.
    rerender(
      <TransactionHistory
        ethAddress="0x2222222222222222222222222222222222222222"
        stellarAddress={STELLAR_ADDRESS}
      />,
    );

    await waitFor(() => {
      const row = document.getElementById(`refund-row-${tx.id}`);
      expect(row).toBeInTheDocument();
      expect(row).not.toHaveClass('ring-2 ring-cyan-400');
    });
  });
});
