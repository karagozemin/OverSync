# @oversync/sdk

Shared TypeScript SDK for the OverSync cross-chain bridge: Ethereum + Soroban
HTLC clients, secret utilities, a shared order state machine, and a typed
transfer-history client for the coordinator.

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
