import { useState } from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateAmount, type RateSnapshot, type SwapDirection } from '../lib/priceEstimate';
import { usePriceRate } from './usePriceRate';

const FRESH = 30_000;
const FALLBACK = 10_000;

function snapshot(xlmPerEth: number): RateSnapshot {
  return { xlmPerEth, ethUsd: 3000, xlmUsd: 3000 / xlmPerEth, source: 'coingecko' };
}

/** A fetch whose every call is held until the test settles it, so ordering is explicit. */
function controlledFetch() {
  const calls: Array<{
    signal: AbortSignal;
    resolve: (s: RateSnapshot) => void;
    reject: (e: Error) => void;
  }> = [];
  const fetchPrices = vi.fn(
    (signal: AbortSignal) =>
      new Promise<RateSnapshot>((resolve, reject) => {
        calls.push({ signal, resolve, reject });
      })
  );
  return { fetchPrices, calls };
}

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('usePriceRate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(source: SwapDirection = 'eth_to_xlm') {
    const { fetchPrices, calls } = controlledFetch();
    const view = renderHook(
      ({ source: s }: { source: SwapDirection }) =>
        usePriceRate({ source: s, fetchPrices, fallbackRate: FALLBACK, freshnessMs: FRESH }),
      { initialProps: { source } }
    );
    return { ...view, fetchPrices, calls };
  }

  it('starts on the fallback rate, then goes live with the last update time on the first success', async () => {
    const { result, fetchPrices, calls } = setup();
    expect(fetchPrices).toHaveBeenCalledTimes(1);
    expect(result.current.freshness).toBe('fallback');
    expect(result.current.rate).toBe(FALLBACK);
    expect(result.current.isRefreshing).toBe(true);
    expect(result.current.lastUpdated).toBeNull();

    await act(async () => calls[0].resolve(snapshot(9000)));
    expect(result.current.freshness).toBe('live');
    expect(result.current.rate).toBe(9000);
    expect(result.current.priceSource).toBe('coingecko');
    expect(result.current.isRefreshing).toBe(false);
    expect(result.current.lastUpdated).toEqual(new Date('2026-12-21T10:00:00Z'));
  });

  it('rapid edits recompute locally and issue a single request', async () => {
    const { fetchPrices, calls } = controlledFetch();
    function Harness() {
      const price = usePriceRate({ source: 'eth_to_xlm', fetchPrices, fallbackRate: FALLBACK, freshnessMs: FRESH });
      const [amount, setAmount] = useState('');
      return (
        <div>
          <input aria-label="amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <output data-testid="estimate">{estimateAmount('eth_to_xlm', amount, price.rate)}</output>
        </div>
      );
    }
    render(<Harness />);
    await act(async () => calls[0].resolve(snapshot(9000)));

    const input = screen.getByLabelText('amount');
    for (const value of ['1', '12', '12.', '12.5', '12.55']) {
      fireEvent.change(input, { target: { value } });
    }
    expect(screen.getByTestId('estimate').textContent).toBe('112950.00');
    expect(fetchPrices).toHaveBeenCalledTimes(1);
  });

  it('refreshes a stationary form when the freshness window elapses', async () => {
    const { result, fetchPrices, calls } = setup();
    await act(async () => calls[0].resolve(snapshot(9000)));

    await advance(FRESH - 1);
    expect(fetchPrices).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchPrices).toHaveBeenCalledTimes(2);

    await act(async () => calls[1].resolve(snapshot(9100)));
    expect(result.current.rate).toBe(9100);
    expect(result.current.freshness).toBe('live');
  });

  it('keeps the last good rate and marks it stale when a refresh fails, then recovers on manual refresh', async () => {
    const { result, fetchPrices, calls } = setup();
    await act(async () => calls[0].resolve(snapshot(9000)));

    await advance(FRESH);
    await act(async () => calls[1].reject(new Error('prices endpoint returned 503')));
    expect(result.current.rate).toBe(9000);
    expect(result.current.freshness).toBe('stale');
    expect(result.current.error).toBe('prices endpoint returned 503');
    expect(result.current.lastUpdated).toEqual(new Date('2026-12-21T10:00:00Z'));

    await act(async () => {
      void result.current.refresh();
    });
    expect(fetchPrices).toHaveBeenCalledTimes(3);
    await act(async () => calls[2].resolve(snapshot(9200)));
    expect(result.current.freshness).toBe('live');
    expect(result.current.rate).toBe(9200);
    expect(result.current.error).toBeNull();
    expect(result.current.lastUpdated).toEqual(new Date('2026-12-21T10:00:30Z'));
  });

  it('uses the labelled fallback when the very first request fails, and a manual refresh recovers', async () => {
    const { result, calls } = setup();
    await act(async () => calls[0].reject(new Error('network down')));
    expect(result.current.freshness).toBe('fallback');
    expect(result.current.rate).toBe(FALLBACK);
    expect(result.current.priceSource).toBeNull();
    expect(result.current.lastUpdated).toBeNull();
    expect(result.current.error).toBe('network down');

    await act(async () => {
      void result.current.refresh();
    });
    await act(async () => calls[1].resolve(snapshot(8800)));
    expect(result.current.freshness).toBe('live');
    expect(result.current.rate).toBe(8800);
    expect(result.current.error).toBeNull();
  });

  it('keeps one request in flight per source; a manual refresh joins it', async () => {
    const { result, fetchPrices, calls } = setup();
    await act(async () => {
      void result.current.refresh();
      void result.current.refresh();
    });
    expect(fetchPrices).toHaveBeenCalledTimes(1);
    await act(async () => calls[0].resolve(snapshot(9000)));
    expect(result.current.rate).toBe(9000);
  });

  it('a delayed response for the old source cannot overwrite the new source', async () => {
    const { result, rerender, fetchPrices, calls } = setup('eth_to_xlm');
    expect(fetchPrices).toHaveBeenCalledTimes(1);

    rerender({ source: 'xlm_to_eth' });
    expect(calls[0].signal.aborted).toBe(true);
    expect(fetchPrices).toHaveBeenCalledTimes(2);

    await act(async () => calls[1].resolve(snapshot(200)));
    expect(result.current.rate).toBe(200);

    // The old source's response arrives late, after the new one was accepted.
    await act(async () => calls[0].resolve(snapshot(100)));
    expect(result.current.rate).toBe(200);
    expect(result.current.freshness).toBe('live');
  });

  it('does not refetch on a source change while the rate is still fresh (both directions use one rate)', async () => {
    const { result, rerender, fetchPrices, calls } = setup('eth_to_xlm');
    await act(async () => calls[0].resolve(snapshot(9000)));
    rerender({ source: 'xlm_to_eth' });
    await flush();
    expect(fetchPrices).toHaveBeenCalledTimes(1);
    expect(result.current.rate).toBe(9000);
    expect(estimateAmount('xlm_to_eth', '9000', result.current.rate)).toBe('1.000000');
  });

  it('aborts the request and releases every timer on unmount', async () => {
    const { unmount, calls } = setup();
    expect(vi.getTimerCount()).toBe(0);
    unmount();
    expect(calls[0].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // A response that arrives after unmount is ignored and schedules nothing.
    await act(async () => calls[0].resolve(snapshot(9000)));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the scheduled refresh timer on unmount', async () => {
    const { unmount, calls } = setup();
    await act(async () => calls[0].resolve(snapshot(9000)));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
