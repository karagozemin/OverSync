/**
 * Pure helpers for the bridge form's price estimate. Nothing here touches React, timers or the
 * network (except {@link createPriceFetcher}, which takes `fetch` as an argument), so each rule
 * can be tested with plain values.
 */

export type SwapDirection = 'eth_to_xlm' | 'xlm_to_eth';

/** Where a successfully fetched rate came from. `fallback` is a state, not a source: see below. */
export type PriceSource = 'coingecko' | 'cache';

export interface RateSnapshot {
  xlmPerEth: number;
  ethUsd: number;
  xlmUsd: number;
  source: PriceSource;
}

/**
 * - `live`: the last successful update is inside the freshness window.
 * - `stale`: a rate was fetched earlier, but not within the window. It is still shown, labelled.
 * - `fallback`: no successful update yet, so the hard-coded rate is in use.
 */
export type EstimateFreshness = 'live' | 'stale' | 'fallback';

/** The relayer caches CoinGecko for 15s and serves stale up to 60s; 30s sits between the two. */
export const DEFAULT_FRESHNESS_MS = 30_000;

function positiveFinite(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Validates the relayer's `/api/prices` body. Throws on anything that is not a usable rate. */
export function parsePriceResponse(body: unknown): RateSnapshot {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const xlmPerEth = positiveFinite(record.xlmPerEth);
  const ethUsd = positiveFinite(record.ethUsd);
  const xlmUsd = positiveFinite(record.xlmUsd);
  if (xlmPerEth === null || ethUsd === null || xlmUsd === null) {
    throw new Error('prices endpoint returned malformed data');
  }
  return { xlmPerEth, ethUsd, xlmUsd, source: record.source === 'cache' ? 'cache' : 'coingecko' };
}

/** Builds the function the hook calls. `signal` lets the hook cancel a request it no longer wants. */
export function createPriceFetcher(
  baseUrl: string,
  fetchImpl: typeof fetch = (...args) => fetch(...args)
): (signal: AbortSignal) => Promise<RateSnapshot> {
  return async (signal) => {
    const res = await fetchImpl(`${baseUrl}/api/prices`, { signal });
    if (!res.ok) throw new Error(`prices endpoint returned ${res.status}`);
    return parsePriceResponse(await res.json());
  };
}

/**
 * The estimate for `amountText` at `rate` (XLM per ETH), in either direction. Returns `''` when
 * the amount or the rate is unusable. Formatting matches what the form always displayed: two
 * decimals of XLM, six decimals of ETH.
 */
export function estimateAmount(direction: SwapDirection, amountText: string, rate: number): string {
  if (!amountText) return '';
  const amount = parseFloat(amountText);
  if (Number.isNaN(amount) || !Number.isFinite(rate) || rate <= 0) return '';
  return direction === 'eth_to_xlm' ? (amount * rate).toFixed(2) : (amount / rate).toFixed(6);
}

export function classifyFreshness(
  lastSuccessAt: number | null,
  now: number,
  freshnessMs: number
): EstimateFreshness {
  if (lastSuccessAt === null) return 'fallback';
  return now - lastSuccessAt < freshnessMs ? 'live' : 'stale';
}
