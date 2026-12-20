# OverSync frontend

React + Vite dApp for the OverSync bridge.

## Quote freshness across route changes

`BridgeForm` reads relayer prices through `useRouteQuote`
(`src/hooks/useRouteQuote.ts`). Each route (`eth_to_xlm` and `xlm_to_eth`)
keeps its own request identity (`requestId`, `route`, `amount`), observation
time (`observedAt`, taken from the relayer's `fetchedAt`) and freshness
(`fresh`, `expired`, `missing`).

Rules enforced by the pure reducer in `src/lib/quoteFreshness.ts`:

- A reply is applied only if it matches the active route's latest request.
  Late replies for an older amount or for the route the user left are ignored.
- Quotes older than `QUOTE_TTL_MS` (60 seconds) are marked **expired** in the
  UI. The last value stays visible and the amount input stays editable.
- The **Refresh quote** / **Retry quote** button only calls `/api/prices`.
  It never calls wallet APIs. In-flight requests and timers are cleaned up on
  unmount.

### Reproducible example

The example below can be copied into a new test file under `frontend/src`.

```ts
import { describe, expect, test, vi } from 'vitest';
import {
  QUOTE_TTL_MS,
  classifyQuoteFreshness,
  createQuoteState,
  quoteStateReducer,
} from './lib/quoteFreshness';

test('late route reply is discarded and old quotes expire', () => {
  const ethRequest = { requestId: 1, route: 'eth_to_xlm' as const, amount: '1', requestedAt: 1_000 };
  const xlmRequest = { requestId: 2, route: 'xlm_to_eth' as const, amount: '1', requestedAt: 1_100 };

  let state = createQuoteState();
  state = quoteStateReducer(state, { type: 'start', request: ethRequest });
  state = quoteStateReducer(state, { type: 'start', request: xlmRequest });

  // Reply for the route the user left arrives late and is discarded.
  state = quoteStateReducer(state, {
    type: 'resolve',
    request: ethRequest,
    quote: { xlmPerEth: 10_000, ethUsd: 2_500, xlmUsd: 0.25, source: 'coingecko' },
    observedAt: 1_200,
  });

  console.log(state.routes.eth_to_xlm.quote); // null
  console.log(state.routes.xlm_to_eth.status); // 'loading'

  // Accepted quote expires after the TTL but retains its observed value.
  state = quoteStateReducer(state, {
    type: 'resolve',
    request: xlmRequest,
    quote: { xlmPerEth: 9_500, ethUsd: 2_500, xlmUsd: 0.25, source: 'coingecko' },
    observedAt: 2_000,
  });
  console.log(classifyQuoteFreshness(state.routes.xlm_to_eth.observedAt, 2_000 + QUOTE_TTL_MS)); // 'expired'
  console.log(state.routes.xlm_to_eth.quote?.xlmPerEth); // 9500
});
```

Expected output:

```
null
loading
expired
9500
```

Run the focused tests with:

```bash
pnpm --filter @oversync/frontend exec vitest run \
  src/lib/quoteFreshness.test.ts \
  src/hooks/useRouteQuote.test.tsx \
  src/components/BridgeForm.quote.test.tsx
```
