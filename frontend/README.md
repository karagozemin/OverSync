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

## Transfer review

Pressing **Bridge** no longer sends anything. It opens a review of the transfer
(route, amount, estimate and both accounts), and the wallet is only asked to
sign after **Confirm and sign**. The logic is a pure state machine in
[`src/lib/transferReview.ts`](src/lib/transferReview.ts); the panel is
[`src/components/TransferReviewPanel.tsx`](src/components/TransferReviewPanel.tsx).

States: `editing` -> `reviewing` -> `submitting`, plus `unconfirmed`.

- **Invalidation.** The review is a snapshot of the draft. Changing the
  account, route or amount while reviewing returns to `editing`.
- **Late quotes.** A quote carries the id of the review it was requested for;
  a response for a replaced review is ignored. If a live quote differs from the
  one on screen, **Confirm** is replaced by **Accept new estimate**.
- **Duplicate clicks.** `confirmReview` reports `started: true` exactly once per
  review, so a double click cannot submit twice.
- **Cancellation and rejection.** **Back**, a wallet rejection and a failed
  submission keep every value the user typed. A rejection returns to the same
  review so it can be retried.
- **Unknown result.** If a transaction was sent but neither success nor
  failure is known, the review shows its hash and offers no second confirm.

Reproducible example (the same calls the tests make):

```ts
import { initialReviewState, startReview, syncDraft, confirmReview } from './src/lib/transferReview';

const draft = { route: 'eth_to_xlm', amount: '1.5', ethAddress: '0xabc', stellarAddress: 'GAAA' } as const;

let s = startReview(initialReviewState(draft), { valid: true, estimatedAmount: '4000' });
s.phase;                                   // 'reviewing'

const first = confirmReview(s);
const second = confirmReview(first.state);
[first.started, second.started];           // [true, false]

s = startReview(initialReviewState(draft), { valid: true, estimatedAmount: '4000' });
s = syncDraft(s, { ...draft, amount: '2' });
[s.phase, s.invalidated];                  // ['editing', 'amount']
```

Run the tests:

```bash
pnpm --filter @oversync/frontend exec vitest run src/lib/transferReview.test.ts src/components/TransferReviewPanel.test.tsx
```
