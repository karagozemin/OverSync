/**
 * quoteFreshness.ts
 *
 * Pure state model for price quotes in the bridge form.
 *
 * Every route (ETH → XLM and XLM → ETH) keeps its own:
 *   • request identity  – requestId + route + amount that produced the request
 *   • observation time  – when the relayer observed the price (fetchedAt)
 *   • freshness          – derived from observation time and the current clock
 *
 * Responses are accepted only when they match the active route's latest
 * request identity. Late replies from an older request or from the route the
 * user already left are discarded.
 */

export type BridgeRoute = 'eth_to_xlm' | 'xlm_to_eth';

/** Quotes older than this (from observation time) are marked expired. */
export const QUOTE_TTL_MS = 60_000;

/** How often the UI refreshes the clock used to classify quote freshness. */
export const QUOTE_TICK_MS = 1_000;

export interface QuoteRequestIdentity {
  requestId: number;
  route: BridgeRoute;
  amount: string;
  requestedAt: number;
}

export interface PriceQuote {
  xlmPerEth: number;
  ethUsd: number;
  xlmUsd: number;
  source: 'coingecko' | 'cache' | 'fallback';
}

export type QuoteStatus = 'idle' | 'loading' | 'ready' | 'error';
export type QuoteFreshness = 'fresh' | 'expired' | 'missing';

export interface RouteQuoteState {
  route: BridgeRoute;
  request: QuoteRequestIdentity | null;
  status: QuoteStatus;
  quote: PriceQuote | null;
  /** Unix epoch milliseconds when the price was observed. */
  observedAt: number | null;
  error: string | null;
}

export type RouteQuoteMap = Record<BridgeRoute, RouteQuoteState>;

export interface QuoteState {
  activeRoute: BridgeRoute | null;
  routes: RouteQuoteMap;
}

export type QuoteAction =
  | { type: 'start'; request: QuoteRequestIdentity }
  | { type: 'resolve'; request: QuoteRequestIdentity; quote: PriceQuote; observedAt: number }
  | { type: 'reject'; request: QuoteRequestIdentity; error: string }
  | { type: 'clear'; route: BridgeRoute };

export const BRIDGE_ROUTES: BridgeRoute[] = ['eth_to_xlm', 'xlm_to_eth'];

export function createRouteQuoteState(route: BridgeRoute): RouteQuoteState {
  return {
    route,
    request: null,
    status: 'idle',
    quote: null,
    observedAt: null,
    error: null,
  };
}

export function createQuoteState(): QuoteState {
  return {
    activeRoute: null,
    routes: {
      eth_to_xlm: createRouteQuoteState('eth_to_xlm'),
      xlm_to_eth: createRouteQuoteState('xlm_to_eth'),
    },
  };
}

export function isSameQuoteRequest(
  current: QuoteRequestIdentity | null | undefined,
  incoming: QuoteRequestIdentity,
): boolean {
  return (
    Boolean(current) &&
    current!.requestId === incoming.requestId &&
    current!.route === incoming.route &&
    current!.amount === incoming.amount
  );
}

/**
 * A response is current only when it belongs to the active route and matches
 * that route's latest request identity.
 */
export function isQuoteResponseCurrent(
  state: QuoteState,
  incoming: QuoteRequestIdentity,
): boolean {
  if (state.activeRoute !== incoming.route) return false;
  return isSameQuoteRequest(state.routes[incoming.route].request, incoming);
}

export function classifyQuoteFreshness(
  observedAt: number | null,
  nowMs: number,
  ttlMs: number = QUOTE_TTL_MS,
): QuoteFreshness {
  if (observedAt === null || !Number.isFinite(observedAt)) return 'missing';
  return nowMs - observedAt >= ttlMs ? 'expired' : 'fresh';
}

export function quoteStateReducer(state: QuoteState, action: QuoteAction): QuoteState {
  switch (action.type) {
    case 'start': {
      const { request } = action;
      const routes: RouteQuoteMap = { ...state.routes };

      // Leaving a route cancels its pending request identity, but keeps any
      // already accepted quote and observation time for that route.
      for (const route of BRIDGE_ROUTES) {
        if (route === request.route) continue;
        const other = routes[route];
        if (other.status === 'loading') {
          routes[route] = {
            ...other,
            request: null,
            status: other.quote ? 'ready' : 'idle',
            error: null,
          };
        }
      }

      const current = routes[request.route];
      const keepPreviousQuote =
        current.quote !== null &&
        current.request?.route === request.route &&
        current.request?.amount === request.amount;

      routes[request.route] = {
        route: request.route,
        request,
        status: 'loading',
        quote: keepPreviousQuote ? current.quote : null,
        observedAt: keepPreviousQuote ? current.observedAt : null,
        error: null,
      };

      return { activeRoute: request.route, routes };
    }

    case 'resolve': {
      if (!isQuoteResponseCurrent(state, action.request)) return state;
      const current = state.routes[action.request.route];
      return {
        ...state,
        routes: {
          ...state.routes,
          [action.request.route]: {
            ...current,
            request: action.request,
            status: 'ready',
            quote: action.quote,
            observedAt: action.observedAt,
            error: null,
          },
        },
      };
    }

    case 'reject': {
      if (!isQuoteResponseCurrent(state, action.request)) return state;
      const current = state.routes[action.request.route];
      return {
        ...state,
        routes: {
          ...state.routes,
          [action.request.route]: {
            ...current,
            request: action.request,
            status: 'error',
            error: action.error,
          },
        },
      };
    }

    case 'clear': {
      return {
        activeRoute: action.route,
        routes: {
          ...state.routes,
          [action.route]: createRouteQuoteState(action.route),
        },
      };
    }

    default:
      return state;
  }
}
