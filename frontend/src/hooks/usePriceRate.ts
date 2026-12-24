import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_FRESHNESS_MS,
  classifyFreshness,
  type EstimateFreshness,
  type PriceSource,
  type RateSnapshot,
  type SwapDirection,
} from '../lib/priceEstimate';

export interface UsePriceRateOptions {
  /** The swap direction. A request belongs to one source; a response for an old one is dropped. */
  source: SwapDirection;
  fetchPrices: (signal: AbortSignal) => Promise<RateSnapshot>;
  /** XLM per ETH used until the first successful update. */
  fallbackRate: number;
  freshnessMs?: number;
  /** Clock, injectable so tests can drive time. */
  now?: () => number;
}

export interface PriceRateState {
  rate: number;
  ethUsd: number | null;
  xlmUsd: number | null;
  /** `null` until an update has succeeded; the fallback rate has no upstream source. */
  priceSource: PriceSource | null;
  freshness: EstimateFreshness;
  /** Time of the last successful update, `null` if there has not been one. */
  lastUpdated: Date | null;
  isRefreshing: boolean;
  /** Message of the last failed refresh, cleared by the next success. */
  error: string | null;
  /** Refetch now. Joins a request already in flight for this source instead of starting another. */
  refresh: () => Promise<void>;
}

interface Stored {
  snapshot: RateSnapshot;
  at: number;
}

/**
 * Owns the price rate for the bridge form, independent of what the user types.
 *
 * - Edits never reach this hook: the form recomputes its estimate from `rate` locally, so typing
 *   cannot start a request.
 * - One request per source is in flight at a time. A manual refresh while one is running joins it.
 * - A response only counts if its source is still the current one and the hook is still mounted;
 *   otherwise it is dropped. Changing source aborts the old source's request.
 * - A refresh is scheduled one freshness window after each settled request, so a form nobody is
 *   typing in does not keep an old estimate. The timer is cleared on unmount.
 * - A failed refresh keeps the last good rate (it turns `stale` once the window passes) and sets
 *   `error`. The hard-coded fallback is used only before the first success.
 */
export function usePriceRate({
  source,
  fetchPrices,
  fallbackRate,
  freshnessMs = DEFAULT_FRESHNESS_MS,
  now = Date.now,
}: UsePriceRateOptions): PriceRateState {
  const [stored, setStored] = useState<Stored | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  // Re-renders when the window elapses so `freshness` is recomputed against the clock.
  const [, setTick] = useState(0);

  const sourceRef = useRef(source);
  sourceRef.current = source;
  const fetchRef = useRef(fetchPrices);
  fetchRef.current = fetchPrices;
  const nowRef = useRef(now);
  nowRef.current = now;
  const freshnessRef = useRef(freshnessMs);
  freshnessRef.current = freshnessMs;

  const mountedRef = useRef(false);
  const lastSuccessRef = useRef<number | null>(null);
  const inFlight = useRef(new Map<SwapDirection, { promise: Promise<void>; controller: AbortController }>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const runRefresh = useCallback((target: SwapDirection): Promise<void> => {
    const existing = inFlight.current.get(target);
    if (existing) return existing.promise;

    const controller = new AbortController();
    const isCurrent = () =>
      mountedRef.current && sourceRef.current === target && !controller.signal.aborted;

    const schedule = (delay: number) => {
      clearTimer();
      timer.current = setTimeout(() => {
        timer.current = null;
        setTick((n) => n + 1);
        void runRefresh(sourceRef.current);
      }, delay);
    };

    setIsRefreshing(true);
    const promise = (async () => {
      try {
        const snapshot = await fetchRef.current(controller.signal);
        if (!isCurrent()) return;
        const at = nowRef.current();
        lastSuccessRef.current = at;
        setStored({ snapshot, at });
        setError(null);
      } catch (err) {
        if (!isCurrent()) return;
        setError(err instanceof Error ? err.message : 'Price update failed');
      } finally {
        if (inFlight.current.get(target)?.controller === controller) inFlight.current.delete(target);
        if (isCurrent()) {
          setIsRefreshing(false);
          schedule(freshnessRef.current);
        }
      }
    })();

    inFlight.current.set(target, { promise, controller });
    return promise;
  }, [clearTimer]);

  // Mount and unmount: nothing may outlive the component.
  useEffect(() => {
    mountedRef.current = true;
    const requests = inFlight.current;
    return () => {
      mountedRef.current = false;
      clearTimer();
      for (const { controller } of requests.values()) controller.abort();
      requests.clear();
    };
  }, [clearTimer]);

  // Source changes: drop other sources' requests, then refresh unless the rate is still fresh.
  useEffect(() => {
    for (const [other, { controller }] of inFlight.current) {
      if (other !== source) {
        controller.abort();
        inFlight.current.delete(other);
      }
    }
    setIsRefreshing(inFlight.current.has(source));

    const last = lastSuccessRef.current;
    const age = last === null ? Infinity : nowRef.current() - last;
    if (inFlight.current.has(source)) return;
    if (age >= freshnessRef.current) {
      void runRefresh(source);
      return;
    }
    clearTimer();
    timer.current = setTimeout(() => {
      timer.current = null;
      setTick((n) => n + 1);
      void runRefresh(sourceRef.current);
    }, freshnessRef.current - age);
  }, [source, runRefresh, clearTimer]);

  const refresh = useCallback(() => runRefresh(sourceRef.current), [runRefresh]);

  const snapshot = stored?.snapshot ?? null;
  return {
    rate: snapshot?.xlmPerEth ?? fallbackRate,
    ethUsd: snapshot?.ethUsd ?? null,
    xlmUsd: snapshot?.xlmUsd ?? null,
    priceSource: snapshot?.source ?? null,
    freshness: classifyFreshness(stored?.at ?? null, now(), freshnessMs),
    lastUpdated: stored ? new Date(stored.at) : null,
    isRefreshing,
    error,
    refresh,
  };
}
