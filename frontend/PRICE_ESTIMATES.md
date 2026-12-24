# Price estimates in the bridge form

The rate that turns an amount into an estimate is owned by `usePriceRate`
(`src/hooks/usePriceRate.ts`), not by the amount field.

- **Edits never fetch.** The estimate is `estimateAmount(direction, amount, rate)`
  (`src/lib/priceEstimate.ts`), recomputed locally from the latest valid rate in either direction.
  Typing quickly issues no request.
- **One request per source at a time.** A manual refresh while a request is running joins it.
  Changing the swap direction (the source) aborts the old source's request, and a response that
  arrives late for an old source is dropped.
- **Refreshes happen on a window, not on keystrokes.** One freshness window (30s by default, between
  the relayer's 15s cache and its 60s stale limit) after each settled request, the hook asks again,
  so a form nobody is typing in does not keep an old estimate. The timer and any request are
  released on unmount.
- **Three states, shown on the Exchange rate card:**
  `live` (last successful update is inside the window), `stale` (a rate was fetched earlier but is
  older than the window; it stays visible, labelled) and `fallback` (no successful update yet, so
  the hardcoded rate is in use). The card shows the time of the last successful update, a failure
  note when the last refresh failed, and a **Refresh price** button.
- **Nothing about settlement changes.** Quote acceptance and the amounts the relayer settles at are
  untouched; this only changes when the displayed estimate is refreshed.

## Reproducible example

Save as `frontend/example.ts` and run it from the repository root with any TypeScript runner already
in the workspace, for example `pnpm --filter @oversync/relayer exec tsx ../frontend/example.ts`:

```ts
import { estimateAmount, classifyFreshness, parsePriceResponse } from './src/lib/priceEstimate';

const rate = parsePriceResponse({ xlmPerEth: 9000, ethUsd: 3000, xlmUsd: 0.3333, source: 'cache' }).xlmPerEth;

// One fetched rate answers every edit, in either direction, with no further request.
for (const text of ['1', '12', '12.5']) {
  console.log(`eth_to_xlm ${text.padEnd(4)} ->`, estimateAmount('eth_to_xlm', text, rate));
}
console.log('xlm_to_eth 4500 ->', estimateAmount('xlm_to_eth', '4500', rate));

// Freshness of the same rate, 30s window, last successful update at t=0.
for (const age of [0, 29_999, 30_000, 120_000]) {
  console.log(`age ${String(age).padStart(6)}ms ->`, classifyFreshness(0, age, 30_000));
}
console.log('never updated   ->', classifyFreshness(null, 5_000, 30_000));
```

Expected output:

```
eth_to_xlm 1    -> 9000.00
eth_to_xlm 12   -> 108000.00
eth_to_xlm 12.5 -> 112500.00
xlm_to_eth 4500 -> 0.500000
age      0ms -> live
age  29999ms -> live
age  30000ms -> stale
age 120000ms -> stale
never updated   -> fallback
```

The request behaviour (single request under rapid edits, manual refresh recovering from a failure,
a delayed response not overwriting a new source, timers released on unmount) uses mocked prices and
fake time in `src/hooks/usePriceRate.test.tsx`:

```
pnpm --filter @oversync/frontend exec vitest run src/lib/priceEstimate.test.ts src/hooks/usePriceRate.test.tsx src/components/PriceRatePanel.test.tsx
```
