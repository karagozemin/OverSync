# OverSync frontend

## Recover transaction history after reconnecting

Transaction history keeps the last successful view separately for each wallet
and selected network. If the coordinator is unavailable, the saved rows remain
visible and are marked **May be stale**; use **Retry** after connectivity returns.
An update that shares an order ID or transaction hash updates the existing row
instead of adding a duplicate.

Reproduce the recovery flow:

1. Connect a wallet on Testnet and open **History**. Wait for the coordinator
   history request to succeed.
2. In browser DevTools, select **Network > Offline**. The previous row should
   remain visible with **May be stale** and the history-unavailable message.
3. Restore **Online** while the history request is failing, then select **Retry**
   after the failure. Return a successful response containing an existing
   order ID, hashlock, or transaction hash with an updated `status`.

Expected output: the same single transaction row remains visible during the
failure, then its status updates after retry; a second row is not added.

Run the focused automated coverage from the repository root:

```sh
pnpm --filter @oversync/frontend exec vitest run \
  src/components/TransactionHistory.test.tsx \
  src/components/TransactionHistory.recovery.test.tsx \
  src/lib/orderHistory.test.ts
```

Expected output: all selected test files pass, including rapid reconnect
coalescing, account/network changes, failed recovery, and duplicate rows.
