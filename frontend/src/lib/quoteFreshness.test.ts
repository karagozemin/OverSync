import { describe, expect, test } from 'vitest';
import {
  QUOTE_TTL_MS,
  classifyQuoteFreshness,
  createQuoteState,
  isQuoteResponseCurrent,
  quoteStateReducer,
  type PriceQuote,
  type QuoteRequestIdentity,
} from './quoteFreshness';

function quote(xlmPerEth: number): PriceQuote {
  return { xlmPerEth, ethUsd: 2500, xlmUsd: 0.25, source: 'coingecko' };
}

function request(
  overrides: Partial<QuoteRequestIdentity> = {},
): QuoteRequestIdentity {
  return {
    requestId: 1,
    route: 'eth_to_xlm',
    amount: '1',
    requestedAt: 1_000,
    ...overrides,
  };
}

describe('classifyQuoteFreshness', () => {
  test('returns missing before any observation exists', () => {
    expect(classifyQuoteFreshness(null, 5_000)).toBe('missing');
  });

  test('returns fresh inside the TTL and expired at/after the TTL', () => {
    const observedAt = 10_000;
    expect(classifyQuoteFreshness(observedAt, observedAt + QUOTE_TTL_MS - 1)).toBe('fresh');
    expect(classifyQuoteFreshness(observedAt, observedAt + QUOTE_TTL_MS)).toBe('expired');
    expect(classifyQuoteFreshness(observedAt, observedAt + QUOTE_TTL_MS + 5_000)).toBe('expired');
  });
});

describe('quoteStateReducer', () => {
  test('discards an out-of-order response for an older request on the same route', () => {
    const first = request({ requestId: 1, amount: '1' });
    const second = request({ requestId: 2, amount: '2' });

    let state = createQuoteState();
    state = quoteStateReducer(state, { type: 'start', request: first });
    state = quoteStateReducer(state, { type: 'start', request: second });

    // Newer request resolves first.
    state = quoteStateReducer(state, {
      type: 'resolve',
      request: second,
      quote: quote(20_000),
      observedAt: 2_000,
    });
    expect(state.routes.eth_to_xlm.quote?.xlmPerEth).toBe(20_000);

    // Older reply arrives late and must be ignored.
    const afterLate = quoteStateReducer(state, {
      type: 'resolve',
      request: first,
      quote: quote(10_000),
      observedAt: 2_100,
    });
    expect(afterLate).toBe(state);
    expect(afterLate.routes.eth_to_xlm.quote?.xlmPerEth).toBe(20_000);
    expect(isQuoteResponseCurrent(afterLate, first)).toBe(false);
  });

  test('keeps route state separate and discards replies from the route the user left', () => {
    const ethRequest = request({ requestId: 1, route: 'eth_to_xlm', amount: '1' });

    let state = createQuoteState();
    state = quoteStateReducer(state, { type: 'start', request: ethRequest });

    // User reverses direction before the ETH → XLM reply arrives.
    const xlmRequest = request({ requestId: 2, route: 'xlm_to_eth', amount: '1' });
    state = quoteStateReducer(state, { type: 'start', request: xlmRequest });
    expect(state.activeRoute).toBe('xlm_to_eth');
    expect(state.routes.eth_to_xlm.request).toBeNull();

    // Late ETH → XLM reply is discarded.
    const afterLateEth = quoteStateReducer(state, {
      type: 'resolve',
      request: ethRequest,
      quote: quote(10_000),
      observedAt: 2_000,
    });
    expect(afterLateEth).toBe(state);
    expect(afterLateEth.routes.eth_to_xlm.quote).toBeNull();

    // XLM → ETH reply is accepted for its own route only.
    state = quoteStateReducer(state, {
      type: 'resolve',
      request: xlmRequest,
      quote: { ...quote(10_000), xlmPerEth: 9_500 },
      observedAt: 3_000,
    });
    expect(state.routes.xlm_to_eth.quote?.xlmPerEth).toBe(9_500);
    expect(state.routes.eth_to_xlm.quote).toBeNull();
    expect(state.routes.xlm_to_eth.observedAt).toBe(3_000);
  });

  test('stores observation time per route and keeps expired values retained', () => {
    const ethRequest = request({ requestId: 1, route: 'eth_to_xlm', amount: '1' });
    const xlmRequest = request({ requestId: 2, route: 'xlm_to_eth', amount: '1' });

    let state = createQuoteState();
    state = quoteStateReducer(state, { type: 'start', request: ethRequest });
    state = quoteStateReducer(state, {
      type: 'resolve',
      request: ethRequest,
      quote: quote(10_000),
      observedAt: 10_000,
    });

    state = quoteStateReducer(state, { type: 'start', request: xlmRequest });
    state = quoteStateReducer(state, {
      type: 'resolve',
      request: xlmRequest,
      quote: quote(11_000),
      observedAt: 30_000,
    });

    const now = 10_000 + QUOTE_TTL_MS;
    expect(classifyQuoteFreshness(state.routes.eth_to_xlm.observedAt, now)).toBe('expired');
    expect(classifyQuoteFreshness(state.routes.xlm_to_eth.observedAt, now)).toBe('fresh');

    // Expired ETH quote is still retained, but clearly classified as expired.
    expect(state.routes.eth_to_xlm.quote?.xlmPerEth).toBe(10_000);
  });
});
