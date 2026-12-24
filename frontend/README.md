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
