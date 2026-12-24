# Coordinator Health API Specification

The `/health` endpoint provides operators, orchestrators (like Kubernetes or Docker), and automated monitoring tools a secure way to verify the deployment state, active build metadata, and core downstream dependency status of the OverSync Coordinator.

---

## Endpoint Configuration

- **Route:** `/health`
- **Method:** `GET`
- **Content-Type:** `application/json`
- **Authentication:** None (Publicly accessible for infrastructure probes)

---

## Response Schema Architecture

The payload is structurally split into a high-level backward-compatible layer, an isolated environment context block, and a secure dependency check status object.

### Fields and Types

| Field Path                               | Type             | Description                                                                                                                              |
| :--------------------------------------- | :--------------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                 | `string`         | General operational status. Always returns `"ok"` if the Express server is handling requests.                                            |
| `service`                                | `string`         | The hardcoded identity signature of this workspace layer (`"oversync-coordinator"`).                                                     |
| `version`                                | `string`         | The active software version fetched directly from the coordinator workspace's `package.json` context.                                    |
| `uptimeSeconds`                          | `number`         | Number of elapsed seconds since this specific coordinator instance was booted.                                                           |
| `timestamp`                              | `string`         | Automated ISO 8601 string representation of the node's current system clock.                                                             |
| `build.env`                              | `string`         | Target network environment mode parsed from the host machine's `NETWORK_MODE` (`"testnet"` or `"mainnet"`).                              |
| `build.commit`                           | `string \| null` | The exact deployment Git commit SHA injected dynamically during build time via standard CI variables (`GIT_COMMIT`, `COMMIT_SHA`, etc.). |
| `dependencies.database.mode`             | `string`         | The active persistence layer layout parsed from the connection string schema (`"sqlite"`, `"postgres"`, or `"unknown"`).                 |
| `dependencies.ethereum.rpcUrlConfigured` | `boolean`        | Flag signaling whether an EVM blockchain connection string or API token layer is actively loaded.                                        |
| `dependencies.ethereum.rpcUrl`           | `string \| null` | Sanitized protocol and host domain origin of the EVM endpoint. Sub-paths, keys, and authorization details are aggressively stripped.     |
| `dependencies.soroban.rpcUrlConfigured`  | `boolean`        | Flag signaling whether a Stellar/Soroban smart contract event poller link is explicitly active.                                          |
| `dependencies.soroban.rpcUrl`            | `string \| null` | Sanitized protocol and host domain origin of the Stellar/Horizon infrastructure network endpoint.                                        |

---

## Security & Redaction Protocols

To enforce absolute data privacy and prevent operational infrastructure leaks, the route processes all raw connection components through a native parsing engine before rendering the final JSON payload:

1. **Token Stripping:** Query parameters, API keys, and endpoint paths (such as Infura project tokens or Horizon path strings) are completely sliced out.
2. **Credential Masking:** Embedded inline basic authentication items (`//user:password@host`) are automatically removed, exposing only clean network domains.
3. **Fallback Actions:** If a connection string is structurally malformed or unparseable by standard URL specifications, the route forcefully falls back to a safe text mask (`"[REDACTED]"`).

---

## Sample Payloads

### 1. Default Local Development (SQLite)

```json
{
  "status": "ok",
  "service": "oversync-coordinator",
  "version": "0.1.0",
  "uptimeSeconds": 42,
  "timestamp": "2026-06-28T23:35:00.123Z",
  "build": {
    "env": "testnet",
    "commit": null
  },
  "dependencies": {
    "database": {
      "mode": "sqlite"
    },
    "ethereum": {
      "rpcUrlConfigured": true,
      "rpcUrl": "[https://sepolia.infura.io](https://sepolia.infura.io)"
    },
    "soroban": {
      "rpcUrlConfigured": true,
      "rpcUrl": "[https://horizon-testnet.stellar.org](https://horizon-testnet.stellar.org)"
    }
  }
}
```

---

## Client-side health state (frontend)

The status banner is driven by a timed state machine in
[`frontend/src/lib/backendHealth.ts`](../frontend/src/lib/backendHealth.ts) and
[`frontend/src/lib/useBackendStatus.ts`](../frontend/src/lib/useBackendStatus.ts).
The coordinator health endpoint itself is unchanged; this layer only decides
how to describe the observations.

### Thresholds

| Option | Default | Meaning |
| :----- | ------: | :------ |
| `slowResponseMs` | `2500` | A successful response at or above this latency is reported as **slow**, not as an outage. |
| `failureThreshold` | `2` | Consecutive failed probes required before the banner says **unavailable**. A single failure after a healthy probe stays **degraded** and keeps transactions unblocked. |
| `recoveryThreshold` | `2` | Consecutive successful probes required before an outage is cleared. |
| `probeCooldownMs` | `5000` | Minimum spacing between manual **Retry** probes. The button shows the remaining cooldown. |

The hook also:

- refreshes the displayed observation age every second without making a request;
- aborts a probe that is superseded by a manual probe, an `online`/`offline`
  transition, or unmount;
- marks the browser offline immediately, then re-probes when it comes back;
- never calls an order or transfer route from a health probe;
- keeps the last few raw check outcomes per network for the **Details** view, and
  starts over when the app network changes.

### Reproducible example

Run the pure state machine directly:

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

The same transitions are asserted in
[`frontend/src/lib/backendHealth.test.ts`](../frontend/src/lib/backendHealth.test.ts)
and the timer, cooldown, cancellation, and cleanup behaviour in
[`frontend/src/lib/useBackendStatus.test.ts`](../frontend/src/lib/useBackendStatus.test.ts).
