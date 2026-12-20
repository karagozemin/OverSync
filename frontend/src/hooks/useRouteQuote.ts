import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  QUOTE_TICK_MS,
  QUOTE_TTL_MS,
  classifyQuoteFreshness,
  createQuoteState,
  quoteStateReducer,
  type BridgeRoute,
  type PriceQuote,
  type QuoteFreshness,
  type QuoteRequestIdentity,
  type QuoteState,
  type RouteQuoteState,
} from '../lib/quoteFreshness';

export interface UseRouteQuoteOptions {
  route: BridgeRoute;
  amount: string;
  apiBaseUrl: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface UseRouteQuoteResult {
  state: QuoteState;
  active: RouteQuoteState;
  freshness: QuoteFreshness;
  nowMs: number;
  isLoading: boolean;
  refresh: () => void;
}

function parseObservedAt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const asDate = Date.parse(value);
    if (Number.isFinite(asDate)) return asDate;
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber < 1e12 ? asNumber * 1_000 : asNumber;
    }
  }
  return fallback;
}

function parsePriceSource(value: unknown): PriceQuote['source'] {
  if (value === 'cache' || value === 'fallback' || value === 'coingecko') {
    return value;
  }
  return 'coingecko';
}

/**
 * Fetches relayer prices for the selected route and amount.
 *
 * Request identity is tracked per route so a late reply for an older amount or
 * for the route the user already left can never write into the active quote.
 * The hook only calls the price endpoint; it never touches wallet APIs.
 */
export function useRouteQuote({
  route,
  amount,
  apiBaseUrl,
  ttlMs = QUOTE_TTL_MS,
  fetchImpl,
  now,
}: UseRouteQuoteOptions): UseRouteQuoteResult {
  const [state, dispatch] = useReducer(quoteStateReducer, undefined, createQuoteState);
  const [refreshToken, setRefreshToken] = useState(0);
  const nowFnRef = useRef(now ?? (() => Date.now()));
  nowFnRef.current = now ?? (() => Date.now());

  const [nowMs, setNowMs] = useState(() => nowFnRef.current());

  const requestSeqRef = useRef(0);
  const abortRef = useRef<Partial<Record<BridgeRoute, AbortController>>>({});
  const fetchFn = fetchImpl ?? fetch;

  const trimmedAmount = amount.trim();
  const hasUsableAmount =
    trimmedAmount.length > 0 && Number.isFinite(Number(trimmedAmount));

  useEffect(() => {
    const previous = abortRef.current[route];
    previous?.abort();
    abortRef.current[route] = undefined;

    if (!hasUsableAmount) {
      dispatch({ type: 'clear', route });
      setNowMs(nowFnRef.current());
      return;
    }

    const controller = new AbortController();
    abortRef.current[route] = controller;

    const requestId = ++requestSeqRef.current;
    const requestedAt = nowFnRef.current();
    const request: QuoteRequestIdentity = {
      requestId,
      route,
      amount: trimmedAmount,
      requestedAt,
    };

    dispatch({ type: 'start', request });
    setNowMs(requestedAt);

    const load = async () => {
      try {
        const res = await fetchFn(`${apiBaseUrl}/api/prices`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!res.ok) throw new Error(`prices endpoint returned ${res.status}`);

        const body = await res.json();
        if (controller.signal.aborted) return;

        const xlmPerEth = Number(body?.xlmPerEth);
        const ethUsd = Number(body?.ethUsd);
        const xlmUsd = Number(body?.xlmUsd);

        if (
          !Number.isFinite(xlmPerEth) || xlmPerEth <= 0 ||
          !Number.isFinite(ethUsd) || ethUsd <= 0 ||
          !Number.isFinite(xlmUsd) || xlmUsd <= 0
        ) {
          throw new Error('prices endpoint returned malformed data');
        }

        if (controller.signal.aborted) return;

        const receivedAt = nowFnRef.current();
        const observedAt = parseObservedAt(body?.fetchedAt, receivedAt);
        const quote: PriceQuote = {
          xlmPerEth,
          ethUsd,
          xlmUsd,
          source: parsePriceSource(body?.source),
        };

        dispatch({ type: 'resolve', request, quote, observedAt });
        setNowMs(receivedAt);
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        const name = (err as { name?: string } | null)?.name;
        if (name === 'AbortError') return;
        const message =
          (err as { message?: string } | null)?.message || 'Quote request failed';
        dispatch({ type: 'reject', request, error: message });
      }
    };

    void load();

    return () => {
      if (abortRef.current[route] === controller) {
        abortRef.current[route] = undefined;
      }
      controller.abort();
    };
  }, [route, trimmedAmount, hasUsableAmount, refreshToken, apiBaseUrl, fetchFn]);

  const activeObservedAt = state.routes[route].observedAt;

  useEffect(() => {
    if (activeObservedAt === null) return;
    const id = window.setInterval(() => {
      setNowMs(nowFnRef.current());
    }, QUOTE_TICK_MS);
    return () => window.clearInterval(id);
  }, [route, activeObservedAt]);

  const refresh = useCallback(() => {
    if (!hasUsableAmount) return;
    setRefreshToken((value) => value + 1);
  }, [hasUsableAmount]);

  const active = state.routes[route];
  const effectiveNow = Math.max(nowMs, nowFnRef.current());
  const freshness = classifyQuoteFreshness(active.observedAt, effectiveNow, ttlMs);

  return {
    state,
    active,
    freshness,
    nowMs: effectiveNow,
    isLoading: active.status === 'loading',
    refresh,
  };
}
