import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { useRouteQuote } from './useRouteQuote';
import { QUOTE_TTL_MS, type BridgeRoute } from '../lib/quoteFreshness';

function priceResponse(overrides: Record<string, unknown> = {}): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      xlmPerEth: 10_000,
      ethUsd: 2_500,
      xlmUsd: 0.25,
      source: 'cache',
      fetchedAt: 10_000,
      ...overrides,
    }),
  } as unknown as Response;
}

interface Deferred {
  url: string;
  signal?: AbortSignal;
  resolve: (response: Response) => void;
  reject: (error: unknown) => void;
}

function deferredFetch() {
  const pending: Deferred[] = [];
  const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((resolve, reject) => {
      pending.push({
        url: String(input),
        signal: init?.signal ?? undefined,
        resolve,
        reject,
      });
    });
  }) as unknown as typeof fetch;

  return { fetchImpl, pending };
}

describe('useRouteQuote', () => {
  test('discards an out-of-order reply when a newer amount request has resolved', async () => {
    const { fetchImpl, pending } = deferredFetch();
    const now = () => 10_000;

    const { result, rerender } = renderHook(
      ({ amount }: { amount: string }) =>
        useRouteQuote({ route: 'eth_to_xlm', amount, apiBaseUrl: '', fetchImpl, now }),
      { initialProps: { amount: '1' } },
    );

    await waitFor(() => expect(pending).toHaveLength(1));
    rerender({ amount: '2' });
    await waitFor(() => expect(pending).toHaveLength(2));

    // Newer request resolves first.
    await act(async () => {
      pending[1].resolve(priceResponse({ xlmPerEth: 20_000, fetchedAt: 10_000 }));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.active.quote?.xlmPerEth).toBe(20_000));

    // Late reply for the older amount is ignored.
    await act(async () => {
      pending[0].resolve(priceResponse({ xlmPerEth: 10_000, fetchedAt: 10_000 }));
      await Promise.resolve();
    });

    expect(result.current.active.quote?.xlmPerEth).toBe(20_000);
    expect(result.current.active.request?.amount).toBe('2');
  });

  test('discards a late reply from the route the user reversed away from', async () => {
    const { fetchImpl, pending } = deferredFetch();
    const now = () => 10_000;

    const { result, rerender } = renderHook(
      ({ route }: { route: BridgeRoute }) =>
        useRouteQuote({ route, amount: '1', apiBaseUrl: '', fetchImpl, now }),
      { initialProps: { route: 'eth_to_xlm' as BridgeRoute } },
    );

    await waitFor(() => expect(pending).toHaveLength(1));
    rerender({ route: 'xlm_to_eth' });
    await waitFor(() => expect(pending).toHaveLength(2));

    // Old ETH → XLM reply arrives after route reversal and must be discarded.
    await act(async () => {
      pending[0].resolve(priceResponse({ xlmPerEth: 10_000 }));
      await Promise.resolve();
    });

    expect(result.current.active.route).toBe('xlm_to_eth');
    expect(result.current.active.quote).toBeNull();
    expect(result.current.active.status).toBe('loading');

    // New route response is applied to the active route.
    await act(async () => {
      pending[1].resolve(priceResponse({ xlmPerEth: 12_345 }));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.active.quote?.xlmPerEth).toBe(12_345));
    expect(result.current.freshness).toBe('fresh');
  });

  test('marks a quote expired after the TTL while keeping the value', async () => {
    let currentNow = 100_000;
    const fetchImpl = vi.fn(async () =>
      priceResponse({ xlmPerEth: 10_000, fetchedAt: currentNow }),
    ) as unknown as typeof fetch;

    const { result, rerender } = renderHook(
      () =>
        useRouteQuote({
          route: 'eth_to_xlm',
          amount: '1',
          apiBaseUrl: '',
          fetchImpl,
          now: () => currentNow,
        }),
      { initialProps: {} },
    );

    await waitFor(() => expect(result.current.freshness).toBe('fresh'));
    expect(result.current.active.quote?.xlmPerEth).toBe(10_000);

    currentNow += QUOTE_TTL_MS + 1;
    rerender({});

    expect(result.current.freshness).toBe('expired');
    // Retained so the UI can show the value with a clear expired marker.
    expect(result.current.active.quote?.xlmPerEth).toBe(10_000);
  });

  test('aborts the in-flight request and cleans up on unmount', async () => {
    let aborted = false;
    const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      });
    }) as unknown as typeof fetch;

    const { unmount } = renderHook(() =>
      useRouteQuote({
        route: 'eth_to_xlm',
        amount: '1',
        apiBaseUrl: '',
        fetchImpl,
        now: () => 1_000,
      }),
    );

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    unmount();
    expect(aborted).toBe(true);
  });

  test('refresh re-fetches without calling any wallet API', async () => {
    const fetchImpl = vi.fn(async () =>
      priceResponse({ xlmPerEth: 10_000, fetchedAt: 10_000 }),
    ) as unknown as typeof fetch;

    const { result } = renderHook(() =>
      useRouteQuote({
        route: 'eth_to_xlm',
        amount: '1',
        apiBaseUrl: '',
        fetchImpl,
        now: () => 10_000,
      }),
    );

    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    act(() => result.current.refresh());
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
  });
});
