# @oversync/frontend

React + Vite bridge UI. See the repository
[README](../README.md) for the full stack and
[CONTRIBUTING.md](../CONTRIBUTING.md) for local setup.

```bash
pnpm --filter @oversync/frontend dev
pnpm --filter @oversync/frontend test
pnpm --filter @oversync/frontend exec tsc --noEmit
```

## Backend status health model

`src/lib/backendHealth.ts` is a pure timed state machine and
`src/lib/useBackendStatus.ts` wires it to `/api/health`. It separates a slow
response from an outage, requires two consecutive failures before reporting an
outage, requires two consecutive successes before clearing one, shows the age
of the last observation, and bounds manual probes with a cooldown. The full
contract is documented in [`docs/HEALTH_API.md`](../docs/HEALTH_API.md).

Reproducible example:

```bash
cd frontend
cat > health-example.ts <<'EOF'
import { applyHealthObservation, createBackendHealthState } from "./src/lib/backendHealth.ts";

const thresholds = {
  slowResponseMs: 1000,
  failureThreshold: 2,
  recoveryThreshold: 2,
  probeCooldownMs: 5000,
};

let state = createBackendHealthState();
for (const observation of [
  { kind: "success", at: 0, latencyMs: 100 },
  { kind: "failure", at: 1000 },
  { kind: "failure", at: 2000 },
  { kind: "success", at: 3000, latencyMs: 100 },
  { kind: "success", at: 4000, latencyMs: 100 },
] as const) {
  state = applyHealthObservation(state, observation, thresholds);
  console.log(observation.kind, "->", state.status, state.readiness, "|", state.message);
}
EOF
node --experimental-strip-types health-example.ts
rm health-example.ts
```

Expected output:

```text
success -> reachable ready | null
failure -> degraded ready | Health probe failed (1/2)
failure -> unavailable down | Coordinator is unavailable
success -> unavailable down | Recovering (1/2 successful checks)
success -> reachable ready | null
```

## Public transfer receipt

`src/components/HtlcReceiptCard.tsx` renders the SDK projection from
`@oversync/sdk/receipts`. The print button isolates the receipt with
`body.receipt-print-mode`; the `@media print` rules in `src/index.css` hide every
other page element. The projection itself, including incomplete-reference
states, is documented in
[`packages/sdk/README.md`](../packages/sdk/README.md).

## Quote expiry

`BridgeForm` takes its rate from `usePriceRate`, which refreshes every 30
seconds, on a route change and on demand. `src/lib/quoteFreshness.ts` holds the
expiry rule: a rate older than `QUOTE_TTL_MS` (60 seconds) is **expired**, for
example when several refreshes in a row have failed.

- Age is measured from when the browser received the rate, not from the
  relayer's `fetchedAt`, so a wrong device clock does not expire a new quote.
- While a quote is expired the last value stays visible, the amount stays
  editable, and submit is disabled until a refresh succeeds.
- **Refresh quote** and **Retry quote** only call `/api/prices`. They never call
  wallet APIs.

## Recover transaction history after reconnecting

Transaction history shows saved rows only for the connected wallet and network.
Rows saved without an address cannot be attributed and stay visible. While the
coordinator is unavailable the last rows remain on screen, marked
**May be stale**. An update that shares an order ID, hashlock or transaction hash
updates the existing row instead of adding a duplicate.

To reproduce the recovery flow:

1. Connect a wallet on Testnet, open **History** and wait for the rows to load.
2. In browser DevTools, select **Network > Offline**. The rows stay visible with
   **May be stale**.
3. Select **Online**. History refreshes once, however many reconnect events the
   browser sends. If that refresh fails, select **Retry history**.

Expected output: the same single row stays visible during the outage and its
status updates after the refresh. A second row is not added.

```sh
pnpm --filter @oversync/frontend exec vitest run \
  src/components/TransactionHistory.reconnect.test.tsx
```
