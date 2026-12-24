import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FRESHNESS_MS,
  classifyFreshness,
  createPriceFetcher,
  estimateAmount,
  parsePriceResponse,
} from './priceEstimate';

describe('estimateAmount', () => {
  it('recomputes in either direction from the same rate', () => {
    expect(estimateAmount('eth_to_xlm', '0.5', 10000)).toBe('5000.00');
    expect(estimateAmount('xlm_to_eth', '5000', 10000)).toBe('0.500000');
    // The same rate converts back: the two directions agree.
    expect(Number(estimateAmount('xlm_to_eth', estimateAmount('eth_to_xlm', '2', 8000), 8000))).toBeCloseTo(2, 6);
  });

  it('keeps the displayed formatting: 2 decimals of XLM, 6 decimals of ETH', () => {
    expect(estimateAmount('eth_to_xlm', '1', 3.14159)).toBe('3.14');
    expect(estimateAmount('xlm_to_eth', '1', 3)).toBe('0.333333');
  });

  it('returns an empty estimate for an unusable amount or rate', () => {
    for (const amount of ['', 'abc', '.']) {
      expect(estimateAmount('eth_to_xlm', amount, 10000)).toBe('');
    }
    for (const rate of [0, -1, NaN, Infinity]) {
      expect(estimateAmount('eth_to_xlm', '1', rate)).toBe('');
      expect(estimateAmount('xlm_to_eth', '1', rate)).toBe('');
    }
  });
});

describe('classifyFreshness', () => {
  it('is fallback until a successful update exists', () => {
    expect(classifyFreshness(null, 1_000_000, DEFAULT_FRESHNESS_MS)).toBe('fallback');
  });

  it('is live strictly inside the window and stale from the boundary on', () => {
    const at = 1_000;
    expect(classifyFreshness(at, at, 30_000)).toBe('live');
    expect(classifyFreshness(at, at + 29_999, 30_000)).toBe('live');
    expect(classifyFreshness(at, at + 30_000, 30_000)).toBe('stale');
    expect(classifyFreshness(at, at + 10 * 60_000, 30_000)).toBe('stale');
  });
});

describe('parsePriceResponse', () => {
  const good = { xlmPerEth: 9000, ethUsd: 3000, xlmUsd: 0.33, source: 'cache' };

  it('accepts a valid body and normalizes the source', () => {
    expect(parsePriceResponse(good)).toEqual(good);
    expect(parsePriceResponse({ ...good, source: 'anything-else' }).source).toBe('coingecko');
  });

  it('rejects malformed bodies', () => {
    for (const body of [null, undefined, 'x', [], {}, { ...good, xlmPerEth: 0 }, { ...good, ethUsd: -1 }, { ...good, xlmUsd: 'nope' }, { ...good, xlmPerEth: Infinity }]) {
      expect(() => parsePriceResponse(body)).toThrow('malformed');
    }
  });
});

describe('createPriceFetcher', () => {
  it('requests /api/prices with the abort signal and parses the body', async () => {
    const body = { xlmPerEth: 9000, ethUsd: 3000, xlmUsd: 0.33 };
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => body });
    const controller = new AbortController();
    const snapshot = await createPriceFetcher('https://api.example', fetchImpl)(controller.signal);
    expect(fetchImpl).toHaveBeenCalledWith('https://api.example/api/prices', { signal: controller.signal });
    expect(snapshot.xlmPerEth).toBe(9000);
  });

  it('throws on a non-OK response', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    await expect(createPriceFetcher('', fetchImpl)(new AbortController().signal)).rejects.toThrow('503');
  });
});
