# @oversync/sdk

Shared TypeScript SDK: Ethereum and Soroban HTLC clients, secret utilities, the order state machine
and the error types below. The package is private to this workspace.

## Provider failure classification

A failed read request (for example `EthereumHTLCClient.getOrder` or `SorobanHTLCClient.getOrder`) is
normalized into an `OverSyncError`. When the failure came from the provider (RPC or HTTP), the error
carries a `providerFailure` with a typed `category` and retry guidance, so a caller can choose a safe
next step instead of parsing messages.

| `category` | Typical cause | `retry.retryable` | `retry.action` |
| --- | --- | --- | --- |
| `rate_limited` | HTTP 429, JSON-RPC `-32005`, "too many requests" | `true` | `retry_with_backoff` |
| `timeout` | HTTP 408 or 504, `ETIMEDOUT`, `ECONNABORTED`, "timed out" | `true` | `retry_with_backoff` |
| `network` | `ECONNRESET`, `ECONNREFUSED`, DNS failure, "fetch failed" | `true` | `retry_with_backoff` |
| `server_error` | HTTP 5xx other than 504 | `true` | `retry_later` |
| `unauthorized` | HTTP 401 or 403 | `false` | `check_configuration` |
| `unknown` | anything else, including malformed error values | `false` | `report` |

`retry.retryAfterMs` is set from a numeric `Retry-After` header (capped at 5 minutes) when the
provider sent one.

What the SDK guarantees:

- **It never retries or resubmits.** `retryable` is guidance for the caller. Each `getOrder` call
  makes one request. Do not resubmit a transaction because a read failed.
- **The underlying cause stays local.** `err.originalError` holds it, but it is not enumerable, so it
  never reaches `JSON.stringify`, object spread or structured logging.
- **Serialized diagnostics are redacted.** `JSON.stringify(err)` (via `toJSON()`) contains the code,
  the category and retry guidance, and a message with URLs, 32-byte hex values and Stellar secret
  seeds replaced. It never contains a request body, a provider URL or a stack.

`classifyProviderFailure(err)` is pure and never throws, whatever shape `err` has.

### Reproducible example

After `pnpm --filter @oversync/sdk build`, from `packages/sdk`, save this as `example.mjs`:

```js
import { classifyProviderFailure, normalizeError } from "./dist/errors/index.js";

// An HTTP 429 as an RPC client surfaces it, with a provider URL and request body attached.
const cause = Object.assign(new Error("Request failed with status code 429"), {
  response: { status: 429, headers: { "retry-after": "7" } },
  url: "https://rpc.example.com/v1/MY-API-KEY",
  body: '{"method":"eth_call"}'
});

console.log(classifyProviderFailure(cause));
const err = normalizeError(cause);
console.log(JSON.stringify(err));
console.log(err.originalError === cause);
console.log(classifyProviderFailure(undefined));
```

`node example.mjs` prints:

```
{
  category: 'rate_limited',
  retry: { retryable: true, retryAfterMs: 7000, action: 'retry_with_backoff' },
  status: 429
}
{"name":"OverSyncError","code":"RPC_FAILURE","message":"RPC or network failure","providerFailure":{"category":"rate_limited","retry":{"retryable":true,"retryAfterMs":7000,"action":"retry_with_backoff"},"status":429}}
true
{ category: 'unknown', retry: { retryable: false, action: 'report' } }
```

The provider URL, the API key and the request body appear nowhere in the serialized error, and the
cause is still reachable locally (`true`). The behavior is covered by
`test/provider-failure.test.ts`, which also runs the same failures through both chain adapters and
checks they map to the same category with exactly one request each.

Tests: `pnpm --filter @oversync/sdk test`.

## Transfer history

`TransferHistoryClient` models the coordinator's `GET /orders/history` route:
exactly one address (`address`, `eth`, or `stellar`), an optional `network`
(`testnet` | `mainnet`), an optional `limit` (integer 1–200, default 50), and
an opaque pagination `cursor`. Unsupported combinations are rejected locally
before any request. Responses are validated, failures surface as typed errors
(`TransferHistoryValidationError`, `TransferHistoryRequestError`,
`TransferHistoryResponseError`, `TransferHistoryCursorLoopError`,
`TransferHistoryAbortedError`), and the page iterator is bounded, cancellable,
and detects repeated cursors. The transport is injectable, which makes the
client testable without a live coordinator.

Reproducible example (no network — a stub transport returns one page):

```ts
import { TransferHistoryClient, transferHistoryQuery } from "@oversync/sdk";

const client = new TransferHistoryClient({
  baseUrl: "https://coordinator.example",
  transport: async ({ url }) => {
    console.log(url);
    return {
      status: 200,
      body: {
        transactions: [
          {
            id: "ord_1",
            direction: "eth_to_xlm",
            status: "completed",
            hashlock: "0xabc",
            src: { chain: "ethereum", address: "0x1", asset: "ETH", amount: "10" },
            dst: { chain: "stellar", address: "G1", asset: "XLM", amount: "9" }
          }
        ],
        pagination: { limit: 25, count: 1, hasMore: false, nextCursor: null }
      }
    };
  }
});

const query = transferHistoryQuery().forEthAddress("0x1").network("testnet").limit(25);
for await (const tx of client.iterateTransactions(query)) {
  console.log(tx.id, tx.status);
}
```

Expected output:

```text
https://coordinator.example/orders/history?eth=0x1&network=testnet&limit=25
ord_1 completed
```

Drop the `transport` option to use the global `fetch` against a real
coordinator base URL.

## Bounded RPC response reads

`createBoundedFetch` and `readBodyWithLimit` keep the existing response byte
limit, media-type validation, and `RpcResponseTooLargeError` behavior. Both
accept optional progress and cancellation settings:

- `onProgress` receives `{ observedBytes, totalBytes? }` after each non-empty
  chunk. `observedBytes` is cumulative. `totalBytes` comes from a valid
  `Content-Length` header and is omitted when the header is missing or invalid.
- `signal` cancels the read. The response stream is cancelled, its lock is
  released, and the read rejects with the signal's reason (`AbortError` for a
  default `AbortController`).

Progress events contain counters only. They never contain response bytes.

### Reproducible example

```ts
import { createBoundedFetch, type RpcResponseProgress } from "@oversync/sdk";

const payload = new TextEncoder().encode(
  '{"jsonrpc":"2.0","id":1,"result":"0x2a"}'
);
const body = new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(payload.slice(0, 16));
    controller.enqueue(payload.slice(16));
    controller.close();
  }
});

const controller = new AbortController();
const boundedFetch = createBoundedFetch(
  "ethereum",
  1024,
  async () =>
    new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(payload.byteLength)
      }
    }),
  {
    signal: controller.signal,
    onProgress: ({ observedBytes, totalBytes }: RpcResponseProgress) => {
      console.log(`read ${observedBytes}/${totalBytes ?? "unknown"} bytes`);
    }
  }
);

const response = await boundedFetch("https://rpc.example.invalid");
console.log(await response.text());
```

Expected output:

```text
read 16/40 bytes
read 40/40 bytes
{"jsonrpc":"2.0","id":1,"result":"0x2a"}
```

Without a `Content-Length` header, the second value is `unknown`. Calling
`controller.abort()` while a read is in progress rejects the read with
`AbortError` and cancels the underlying stream.

Existing callers that omit the fourth argument keep the previous behavior:

```ts
const boundedFetch = createBoundedFetch("ethereum", 1024, fetchImpl);
const bytes = await readBodyWithLimit(response.body, 1024, "ethereum");
```

## Offline deployment evidence reconciliation

`reconcileDeploymentEvidence(left, right)` compares two local evidence bundles
(or canonical `deployments.<network>.json` manifests) without making RPC calls
or reading private configuration. Components are aligned by EVM/Soroban chain
family and logical role.

```ts
import {
  reconcileDeploymentEvidence,
  deploymentEvidenceReportToJson,
} from "@oversync/sdk";

const testnet = {
  network: "testnet",
  deployments: [{
    chain: "Ethereum",
    network: "testnet",
    contractName: "HTLC",
    address: "0x1111111111111111111111111111111111111111",
    explorerUrl: "https://example.com/address/0x1111111111111111111111111111111111111111",
    sourcePath: "contracts/HTLC.sol",
    status: "testnet-live",
    deployedAt: "2026-01-01T00:00:00Z",
  }],
};

const mainnet = {
  network: "mainnet",
  deployments: [{
    ...testnet.deployments[0],
    network: "mainnet",
    address: "0x2222222222222222222222222222222222222222",
  }],
};

const report = reconcileDeploymentEvidence(testnet, mainnet);
console.log(deploymentEvidenceReportToJson(report));
```

The relevant component entry is deterministic and public-only:

```json
{
  "chainFamily": "evm",
  "role": "htlc",
  "status": "address-change",
  "left": {
    "networkId": "testnet",
    "address": "0x1111111111111111111111111111111111111111"
  },
  "right": {
    "networkId": "mainnet",
    "address": "0x2222222222222222222222222222222222222222"
  }
}
```

The report distinguishes `address-change` (different network IDs),
`address-conflict` (same network ID with differing addresses), `missing`,
and `ambiguous` (duplicate roles). It does not include RPC URLs or private
manifest fields.

## Explaining a recorded lifecycle

`explainOrderLifecycle(steps)` checks an ordered list of transition summaries
from the coordinator. It returns the accepted prefix, the last valid status and
the first failure with its index and permitted next states. It does not mutate
the input.

Successful transfer:

```ts
import { explainOrderLifecycle, type OrderTransitionSummary } from "@oversync/sdk";

const T = 1_700_000_000;
const steps: OrderTransitionSummary[] = [
  { from: null, to: "announced", timestamp: T },
  { from: "announced", to: "src_locked", timestamp: T + 1 },
  { from: "src_locked", to: "dst_locked", timestamp: T + 2 },
  { from: "dst_locked", to: "secret_revealed", timestamp: T + 3 },
  { from: "secret_revealed", to: "completed", timestamp: T + 4 }
];

explainOrderLifecycle(steps);
// {
//   valid: true,
//   acceptedPrefix: steps,
//   lastValidStatus: "completed",
//   failure: null,
//   stepCount: 5
// }
```

Expiry followed by refund:

```ts
explainOrderLifecycle([
  { from: null, to: "announced", timestamp: T },
  { from: "announced", to: "expired", timestamp: T + 1 },
  { from: "expired", to: "refunded", timestamp: T + 2 }
]);
// valid: true, lastValidStatus: "refunded", failure: null
```

A disconnected, backwards or illegal step returns `valid: false` and a
`failure` object such as:

```ts
{
  valid: false,
  acceptedPrefix: stepsUpToTheFailure,
  lastValidStatus: "src_locked",
  failure: {
    index: 2,
    reason: "disconnected_step",
    step: { from: "announced", to: "dst_locked", timestamp: T + 2 },
    message: "Step 2 starts at announced but the last valid status is src_locked",
    lastValidStatus: "src_locked",
    permittedNextStates: ["dst_locked", "secret_revealed", "refunded", "failed", "expired"]
  },
  stepCount: 3
}
```

Failure reasons are `disconnected_step`, `terminal_extension`,
`timestamp_reversal` and `invalid_transition`. Tied timestamps are allowed. An
empty sequence is valid with `lastValidStatus: null`; the initial `null` source
only permits the creation step to `announced`.

## Reachable outcomes

`traceReachableOutcomes(status)` returns a deterministic read-only explanation
of which terminal outcomes are still possible from a recorded status. Example
paths are shortest first and every edge is allowed by `canTransition`.

```ts
import { traceReachableOutcomes } from "@oversync/sdk";

traceReachableOutcomes("expired");
// {
//   status: "expired",
//   terminal: false,
//   outcomes: [
//     { outcome: "refunded", paths: [["expired", "refunded"]] },
//     { outcome: "failed", paths: [["expired", "failed"]] }
//   ],
//   paths: [["expired", "refunded"], ["expired", "failed"]]
// }

traceReachableOutcomes("completed");
// {
//   status: "completed",
//   terminal: true,
//   outcomes: [{ outcome: "completed", paths: [["completed"]] }],
//   paths: [["completed"]]
// }
```

The frontend `HtlcTimeline` renders this explanation in a collapsible,
read-only section and keeps possible steps visually separate from observed
progress.

## Public transfer receipts

`buildPublicTransferReceipt` turns the confirmed parts of a transfer into a
typed, printable record. It reads only the fields named in
`PublicTransferReceiptInput`; preimages, secrets, wallet addresses, private
notes, and raw coordinator payloads are not part of the output type and cannot
leak into a rendered receipt.

Explorer URLs come from the same helpers as the rest of the SDK, so a receipt
always points at a supported network. Missing or malformed transaction hashes
remain in `references` with `status: "missing"` and produce an `incomplete`
entry instead of being silently dropped.

### Reproducible example

From the repository root, build the SDK and run:

```bash
pnpm --filter @oversync/sdk build
node --input-type=module -e '
import { buildPublicTransferReceipt } from "./packages/sdk/dist/receipts/index.js";

const receipt = buildPublicTransferReceipt({
  orderId: "order-123",
  direction: "eth-to-xlm",
  status: "completed",
  amount: "1.5",
  fromToken: "ETH",
  toToken: "XLM",
  estimatedAmount: "15000",
  networkMode: "testnet",
  ethTxHash: "0x" + "a".repeat(64),
  stellarTxHash: "b".repeat(64),
  generatedAt: "2026-01-01T00:00:00.000Z",
});

console.log(JSON.stringify(receipt, null, 2));
'
```

Expected output:

```json
{
  "schemaVersion": 1,
  "title": "OverSync transfer receipt",
  "orderId": "order-123",
  "status": "completed",
  "statusLabel": "Completed",
  "direction": "eth-to-xlm",
  "network": {
    "mode": "testnet",
    "ethereumNetwork": "sepolia",
    "stellarNetwork": "testnet",
    "ethereumLabel": "Ethereum Sepolia",
    "stellarLabel": "Stellar Testnet",
    "sourceLabel": "Ethereum Sepolia",
    "destinationLabel": "Stellar Testnet"
  },
  "source": {
    "chain": "ethereum",
    "chainLabel": "Ethereum Sepolia",
    "token": "ETH",
    "amount": { "value": "1.5", "token": "ETH", "decimals": 18, "exact": true }
  },
  "destination": {
    "chain": "stellar",
    "chainLabel": "Stellar Testnet",
    "token": "XLM",
    "amount": { "value": "15000", "token": "XLM", "decimals": 7, "exact": true }
  },
  "references": [
    {
      "kind": "lock",
      "label": "Lock",
      "chain": "ethereum",
      "chainLabel": "Ethereum Sepolia",
      "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "explorerLabel": "Etherscan",
      "explorerUrl": "https://sepolia.etherscan.io/tx/0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "status": "confirmed",
      "reason": null
    },
    {
      "kind": "claim",
      "label": "Claim",
      "chain": "stellar",
      "chainLabel": "Stellar Testnet",
      "hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "explorerLabel": "Stellar Expert",
      "explorerUrl": "https://stellar.expert/explorer/testnet/tx/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "status": "confirmed",
      "reason": null
    }
  ],
  "incomplete": [],
  "timelockSummary": "ETH locked under 24h timelock on Ethereum — XLM locked under 12h timelock on Stellar",
  "nonCustodialExplanation": "Funds were locked in on-chain HTLC contracts (SHA-256 hashlock + timelock) on both Ethereum and Stellar. No intermediary, relayer, or coordinator ever controlled your assets. Settlement required a SHA-256 preimage reveal; if the swap failed, each leg refunded to your address permissionlessly. There was no state in which your funds were stranded under operator control.",
  "generatedAt": "2026-01-01T00:00:00.000Z"
}
```

If the claim hash is not known yet, the same call with `status: "pending"` and no
`stellarTxHash` returns a `claim` reference with `"status": "missing"`,
`"hash": null`, `"explorerUrl": null`, and an entry in `incomplete`:

```json
{
  "field": "claim_reference",
  "message": "Claim transaction reference is not available yet."
}
```

The full behaviour is covered by
[`test/receipts.test.ts`](test/receipts.test.ts).
