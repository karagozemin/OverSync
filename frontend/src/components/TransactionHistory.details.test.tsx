import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import TransactionHistory from './TransactionHistory';

const ETH_ADDRESS = '0x1111111111111111111111111111111111111111';
const STELLAR_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422';
const SELECTION_KEY = 'oversync_selected_transfer_v1';

vi.mock('../config/networks', () => ({
  isTestnet: () => new URLSearchParams(window.location.search).get('network') !== 'mainnet',
}));

vi.mock('../features/refund/RefundDialog', () => ({
  default: () => null,
}));

function makeOrder(id: string, amount: string) {
  return {
    id,
    direction: 'eth_to_xlm',
    status: 'src_locked',
    hashlock: `0x${id.replace(/-/g, '').padEnd(64, 'a')}`,
    src: {
      chain: 'ethereum',
      address: ETH_ADDRESS,
      asset: 'ETH',
      amount: `${amount}${'0'.repeat(18)}`,
      safetyDeposit: '0',
      orderId: `0x${id.replace(/-/g, '').padEnd(64, 'b')}`,
      lockTx: `0x${id.replace(/-/g, '').padEnd(64, 'c')}`,
      lockBlock: 1,
      timelock: 1_800_000_000,
    },
    dst: {
      chain: 'stellar',
      address: STELLAR_ADDRESS,
      asset: 'XLM',
      amount: `${amount}${'0'.repeat(7)}`,
      orderId: null,
      lockTx: null,
      lockBlock: null,
      timelock: null,
    },
    secret: { revealed: false, preimage: null, revealedTx: null },
    resolver: null,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_001,
  };
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function installFetch(
  transitionHandler: (orderId: string, signal?: AbortSignal) => Promise<Response> | Response,
  orderHandler?: (orderId: string, signal?: AbortSignal) => Promise<Response> | Response,
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://coordinator.test');
    const signal = init?.signal ?? undefined;
    if (url.pathname.endsWith('/api/orders/history')) {
      return jsonResponse(200, {
        transactions: [makeOrder('order-1', '1'), makeOrder('order-2', '2')],
        pagination: { hasMore: false, nextCursor: null },
      });
    }

    const transitions = url.pathname.match(/\/api\/orders\/([^/]+)\/transitions$/);
    if (transitions) return transitionHandler(decodeURIComponent(transitions[1]), signal);

    const order = url.pathname.match(/\/api\/orders\/([^/]+)$/);
    if (order && orderHandler) return orderHandler(decodeURIComponent(order[1]), signal);

    return jsonResponse(404, { message: 'Not found' });
  });
}

function rowFor(amount: string) {
  const amountText = screen.getByText(`${amount} ETH`, { exact: true });
  const row = amountText.closest('.rounded-2xl');
  if (!row) throw new Error('Transaction row was not rendered');
  return within(row as HTMLElement);
}

describe('TransactionHistory transition details and session selection', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('shows applied and refused transitions in order without changing current status or exposing payloads', async () => {
    const fetchMock = installFetch((orderId) => {
      expect(orderId).toBe('order-1');
      return jsonResponse(200, {
        status: 'src_locked',
        transitions: [
          { from: null, to: 'announced', timestamp: 10, payload: { preimage: 'do-not-display' } },
          { from: 'src_locked', to: 'completed', timestamp: 20 },
        ],
        rejectedTransitions: [
          { from: 'src_locked', to: 'completed', code: 'INVALID_EDGE', timestamp: 15, writer: 'internal' },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();

    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await screen.findByText('1 ETH');
    await user.click(rowFor('1').getByRole('button', { name: 'View Details' }));

    expect(await screen.findByText('Current coordinator status:')).toBeInTheDocument();
    expect(screen.getByText('src_locked', { selector: 'span' })).toBeInTheDocument();
    // The timeline renders bulleted lists of possible outcomes next to the ordered events.
    const eventList = screen.getAllByRole('list').find((list) => list.tagName === 'OL')!;
    const eventText = Array.from(eventList.querySelectorAll('p'), (paragraph) => paragraph.textContent ?? '');
    expect(eventText.some((text) => text.includes('Applied transition: initial → announced'))).toBe(true);
    expect(eventText.some((text) => text.includes('Refused attempt: src_locked → completed'))).toBe(true);
    expect(screen.getByText('Reason code: INVALID_EDGE')).toBeInTheDocument();
    expect(screen.queryByText('do-not-display')).not.toBeInTheDocument();
    expect(screen.queryByText('internal')).not.toBeInTheDocument();

    const renderedEvents = eventList.textContent ?? '';
    expect(renderedEvents.indexOf('Applied transition')).toBeLessThan(renderedEvents.indexOf('Refused attempt'));
    expect(renderedEvents.indexOf('Refused attempt')).toBeLessThan(
      renderedEvents.lastIndexOf('Applied transition')
    );
    expect(rowFor('1').getByText('pending')).toBeInTheDocument();
  });

  test('aborts obsolete detail loads when the selected row changes', async () => {
    const fetchMock = installFetch((orderId, signal) => {
      if (orderId === 'order-1') {
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      return jsonResponse(200, {
        status: 'src_locked',
        transitions: [{ from: null, to: 'second-order-only', timestamp: 10 }],
        rejectedTransitions: [],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();

    render(<TransactionHistory ethAddress={ETH_ADDRESS} />);
    await screen.findByText('1 ETH');
    await user.click(rowFor('1').getByRole('button', { name: 'View Details' }));
    await screen.findByText('Loading transition history…');
    await user.click(rowFor('2').getByRole('button', { name: 'View Details' }));

    expect(await screen.findByText(/second-order-only/)).toBeInTheDocument();
    expect(screen.queryByText(/order-1-only/)).not.toBeInTheDocument();
  });

  test('allows a failed transition request to be retried', async () => {
    let attempts = 0;
    const fetchMock = installFetch(() => {
      attempts += 1;
      return attempts === 1
        ? jsonResponse(503, { message: 'Coordinator is temporarily unavailable' })
        : jsonResponse(200, {
            status: 'src_locked',
            transitions: [{ from: null, to: 'recovered-after-retry', timestamp: 10 }],
            rejectedTransitions: [],
          });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();

    render(<TransactionHistory ethAddress={ETH_ADDRESS} />);
    await screen.findByText('1 ETH');
    await user.click(rowFor('1').getByRole('button', { name: 'View Details' }));
    expect(await screen.findByText(/Coordinator is temporarily unavailable/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText(/recovered-after-retry/)).toBeInTheDocument();
    expect(attempts).toBe(2);
  });

  test('restores a saved selection from fresh coordinator data after remount', async () => {
    let resolveOrder: ((response: Response) => void) | undefined;
    const fetchMock = installFetch(
      () => jsonResponse(200, { status: 'src_locked', transitions: [], rejectedTransitions: [] }),
      () =>
        new Promise<Response>((resolve) => {
          resolveOrder = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    const firstRender = render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await screen.findByText('1 ETH');
    await user.click(rowFor('1').getByRole('button', { name: 'View Details' }));
    await screen.findByText('Current coordinator status:');
    expect(JSON.parse(sessionStorage.getItem(SELECTION_KEY) ?? '{}').orderId).toBe('order-1');

    firstRender.unmount();
    render(<TransactionHistory ethAddress={ETH_ADDRESS} stellarAddress={STELLAR_ADDRESS} />);
    await screen.findByText('Restoring selected transfer…');
    resolveOrder?.(jsonResponse(200, makeOrder('order-1', '7')));

    expect(await screen.findByText('7 ETH')).toBeInTheDocument();
    expect(await screen.findByText('No transitions recorded yet.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/orders/order-1?'))).toBe(true);
  });

  test('preserves a saved selection until a wallet reconnects after page load', async () => {
    sessionStorage.setItem(
      SELECTION_KEY,
      JSON.stringify({
        orderId: 'order-1',
        ethAddress: ETH_ADDRESS.toLowerCase(),
        stellarAddress: null,
        network: 'testnet',
      }),
    );
    vi.stubGlobal(
      'fetch',
      installFetch(
        () => jsonResponse(200, { status: 'src_locked', transitions: [], rejectedTransitions: [] }),
        (orderId) => jsonResponse(200, makeOrder(orderId, '7')),
      ),
    );

    const view = render(<TransactionHistory />);
    expect(sessionStorage.getItem(SELECTION_KEY)).not.toBeNull();

    view.rerender(<TransactionHistory ethAddress={ETH_ADDRESS} />);

    expect(await screen.findByText('7 ETH')).toBeInTheDocument();
    expect(await screen.findByText('No transitions recorded yet.')).toBeInTheDocument();
  });

  test('shows an unavailable saved transfer and lets the user dismiss it', async () => {
    sessionStorage.setItem(
      SELECTION_KEY,
      JSON.stringify({
        orderId: 'removed-order',
        ethAddress: ETH_ADDRESS.toLowerCase(),
        stellarAddress: null,
        network: 'testnet',
      }),
    );
    vi.stubGlobal(
      'fetch',
      installFetch(
        () => jsonResponse(200, { status: 'src_locked', transitions: [], rejectedTransitions: [] }),
        () => jsonResponse(404, { message: 'Order not found' }),
      ),
    );

    render(<TransactionHistory ethAddress={ETH_ADDRESS} />);

    expect(await screen.findByText('Order not found')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(sessionStorage.getItem(SELECTION_KEY)).toBeNull();
    expect(screen.queryByText('Order not found')).not.toBeInTheDocument();
  });

  test('clears and aborts saved details when the network changes', async () => {
    window.history.replaceState({}, '', '/?network=testnet');
    sessionStorage.setItem(
      SELECTION_KEY,
      JSON.stringify({
        orderId: 'order-1',
        ethAddress: ETH_ADDRESS.toLowerCase(),
        stellarAddress: null,
        network: 'testnet',
      }),
    );
    const fetchMock = installFetch(
      (_orderId, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
      (orderId) => jsonResponse(200, makeOrder(orderId, '7')),
    );
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<TransactionHistory ethAddress={ETH_ADDRESS} />);
    await screen.findByText('Loading transition history…');

    window.history.replaceState({}, '', '/?network=mainnet');
    view.rerender(<TransactionHistory ethAddress={ETH_ADDRESS} />);

    await waitFor(() => expect(sessionStorage.getItem(SELECTION_KEY)).toBeNull());
    expect(screen.queryByRole('region', { name: 'Transfer transition details' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.signal?.aborted)).toBe(true);
  });

  test('does not restore a saved transfer after the connected wallet changes during recovery', async () => {
    let resolveOrder: ((response: Response) => void) | undefined;
    sessionStorage.setItem(
      SELECTION_KEY,
      JSON.stringify({
        orderId: 'order-1',
        ethAddress: ETH_ADDRESS.toLowerCase(),
        stellarAddress: null,
        network: 'testnet',
      }),
    );
    const fetchMock = installFetch(
      () => jsonResponse(200, { status: 'src_locked', transitions: [], rejectedTransitions: [] }),
      () =>
        new Promise<Response>((resolve) => {
          resolveOrder = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<TransactionHistory ethAddress={ETH_ADDRESS} />);
    await screen.findByText('Restoring selected transfer…');

    view.rerender(<TransactionHistory ethAddress="0x2222222222222222222222222222222222222222" />);
    await waitFor(() => expect(sessionStorage.getItem(SELECTION_KEY)).toBeNull());
    resolveOrder?.(jsonResponse(200, makeOrder('order-1', '9')));

    await waitFor(() => expect(screen.queryByText('9 ETH')).not.toBeInTheDocument());
    expect(screen.queryByRole('region', { name: 'Transfer transition details' })).not.toBeInTheDocument();
  });

  test('keeps details usable when session storage is blocked', async () => {
    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === SELECTION_KEY) throw new DOMException('Blocked', 'SecurityError');
      return originalSetItem.call(this, key, value);
    });
    vi.stubGlobal(
      'fetch',
      installFetch(() =>
        jsonResponse(200, {
          status: 'src_locked',
          transitions: [{ from: null, to: 'still-available', timestamp: 10 }],
          rejectedTransitions: [],
        }),
      ),
    );
    const user = userEvent.setup();

    render(<TransactionHistory ethAddress={ETH_ADDRESS} />);
    await screen.findByText('1 ETH');
    await user.click(rowFor('1').getByRole('button', { name: 'View Details' }));

    expect(await screen.findByText(/still-available/)).toBeInTheDocument();
  });
});
