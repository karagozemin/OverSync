# @oversync/sdk

Shared TypeScript layer for the OverSync bridge: Ethereum and Soroban HTLC
clients, amount conversion, the order state machine, explorer helpers, and the
public transfer receipt projection.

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
