# OverSync Resolver

Reference resolver runner for the OverSync cross-chain bridge.

Docker builds use this directory as their context. `.dockerignore` keeps local
environment files, Git data, dependencies, coverage, caches, and editor artifacts
out of that context while retaining the files required by `Dockerfile`.

## Preflight Command

Before registering or staking as an operator, you can run the read-only preflight check to validate your local configuration (`.env`), check RPC reachability, verify testnet configurations, and ensure the resolver status is queryable.

This command is strictly read-only: it performs no contract writes, sends no transactions, and requires no fund movement.

### Running Preflight

Run the command from the root of the repository:

```bash
pnpm --filter @oversync/resolver run start preflight
```

Or directly inside the `resolver` directory:

```bash
pnpm start preflight
```

### Outputs

The command will output the PASS/FAIL/SKIPPED status for each check:

* **PASS**: Check passed successfully.
* **FAIL**: Check failed; prints actionable next steps (e.g. `Configure REGISTRY_ADDRESS`).
* **SKIPPED**: Check was skipped due to missing configuration.

## Offline Fixture Evaluation

`evaluate` runs a recorded batch of source orders through the same planner and
validation the live resolver uses, at a fixed reference time. It loads no
`.env`, needs no wallet keys or RPC URLs, opens no network connection and never
submits a transaction, so you can check how the planner treats Ethereum and
Stellar orders before connecting to either chain.

```bash
pnpm --filter @oversync/resolver exec tsx src/index.ts evaluate fixtures/evaluate-ethereum.json
pnpm --filter @oversync/resolver exec tsx src/index.ts evaluate fixtures/evaluate-stellar.json --json
```

Options: `--json` for machine-readable output, `--fee-bps <n>` and
`--timelock-buffer <seconds>` to override the planner defaults (10 bps, 600 s).

### Fixture format

```json
{
  "referenceTime": "1767225600",
  "orders": [
    {
      "sourceChain": "ethereum",
      "orderId": "1",
      "sender": "0x1111111111111111111111111111111111111111",
      "beneficiary": "0x2222222222222222222222222222222222222222",
      "token": "0x0000000000000000000000000000000000000000",
      "amount": "100000000000000000",
      "safetyDeposit": "1000000000000000",
      "hashlock": "0xabababababababababababababababababababababababababababababababab",
      "timelock": "1767229200"
    }
  ]
}
```

`referenceTime`, `amount`, `safetyDeposit` and `timelock` are non-negative
decimal **strings** parsed as exact integers. A bare JSON number is accepted
only when it is a safe integer, because a larger one has already been rounded by
the JSON parser; such a value is rejected rather than guessed. A fixture is
limited to 1 MiB and 1000 orders.

### Output and exit status

Rows are reported in fixture order. An accepted row shows the direction, the
permitted destination amount, the safety deposit and the destination timelock
window; a rejected row shows a stable code:

| Code | Meaning |
| --- | --- |
| `INVALID_ROW` | The entry is not a JSON object. |
| `INVALID_FIELD` | A field is missing, malformed or not an exact integer. |
| `ORDER_EXPIRED` | `timelock` is not after `referenceTime` (equal is expired). |
| `DESTINATION_AMOUNT_NOT_POSITIVE` | The amount after the fee is zero. |
| `SAFETY_DEPOSIT_NEGATIVE`, `TIMELOCK_OUT_OF_BOUNDS`, `PLANNER_REJECTED` | Other planner validation failures. |

Expected output for `fixtures/evaluate-ethereum.json`:

```text
Reference time: 1767225600
Orders: 3  accepted: 2  rejected: 1

#0 1 eth_to_xlm  ACCEPTED  amount=99900000000000000 safetyDeposit=1000000000000000 timelock=3000s
#1 2 eth_to_xlm  ACCEPTED  amount=999000000000000000000000000000000000 safetyDeposit=1000000000000000 timelock=3000s
#2 3 eth_to_xlm  REJECTED  ORDER_EXPIRED: timelock 1767225600 is not after reference time 1767225600
```

Exit status is `0` when every row is accepted, `1` when any row is rejected and
`2` when the fixture cannot be used at all (unreadable, invalid JSON, too large).
