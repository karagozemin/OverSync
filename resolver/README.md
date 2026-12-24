# OverSync Resolver

Reference resolver runner for the OverSync cross-chain bridge.

Docker builds use the repository root as their context (the resolver depends on the `@oversync/sdk` workspace package). `Dockerfile.dockerignore` keeps local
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

## Readiness History

The local history viewer validates direct-child JSON reports, orders them by
`observedAt`, and summarizes one network at a time. Reports are bounded to 250
files and 1 MiB per file. A report has this shape:

```json
{
  "observedAt": "2026-01-01T00:00:00Z",
  "network": "testnet",
  "checks": [
    { "id": "evm-rpc", "status": "ok" },
    { "id": "soroban-rpc", "status": "fail" }
  ]
}
```

Create timestamped reports with `oversync-resolver readiness --json`, then
run:

```bash
pnpm --filter @oversync/resolver exec tsx src/index.ts readiness-history ./reports
pnpm --filter @oversync/resolver exec tsx src/index.ts readiness-history ./reports --json
```

The terminal summary uses stable check IDs and shows observations, failures,
maximum consecutive failures, recoveries, gaps, and maximum consecutive gaps.
JSON mode emits the same safe summary and never includes report details.

## Source Order Fixture

The `source-order` command accepts one tagged local JSON fixture and selects
the existing Ethereum or Soroban observation adapter. It performs no RPC,
signing, or transaction construction.

```json
{
  "chain": "ethereum",
  "order": {
    "orderId": "42",
    "sender": "0x1111111111111111111111111111111111111111",
    "beneficiary": "0x2222222222222222222222222222222222222222",
    "token": "0x3333333333333333333333333333333333333333",
    "amount": "9007199254740993",
    "safetyDeposit": "7",
    "hashlock": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "timelock": "1700000000001",
    "blockNumber": "123"
  }
}
```

```bash
pnpm --filter @oversync/resolver exec tsx src/index.ts source-order ./fixture.json --json
```

The JSON output preserves exact decimal amount and deadline strings:

```json
{"chain":"ethereum","adapter":"observedFromEthereumEvent","sourceChain":"ethereum","orderId":"42","sender":"0x1111111111111111111111111111111111111111","beneficiary":"0x2222222222222222222222222222222222222222","token":"0x3333333333333333333333333333333333333333","amount":"9007199254740993","safetyDeposit":"7","hashlock":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","timelock":"1700000000001","observation":"123"}
```

## Comparing Readiness Reports

To see which checks regressed between two operator runs (even when both runs report the same overall `ready` flag), save each report and compare them offline:

```bash
pnpm start readiness --json > before.json
# ...change configuration...
pnpm start readiness --json > after.json

pnpm start readiness-compare before.json after.json
pnpm start readiness-compare before.json after.json --json --fail-on-regression
```

`readiness-compare` makes no RPC calls and reads no environment variables. It validates both files (shape, check IDs, statuses, and that both reports are for the same `network`), matches checks by `id`, and ranks statuses `fail < warn < ok`:

* **Regressions / improvements**: a check whose status got worse / better.
* **Added / missing**: a check ID present only in the second / first report.

Output contains only check IDs, statuses, the network and counts; labels, details, addresses and URLs from the files are never printed. Exit codes: `0` compared (also when regressions exist, unless `--fail-on-regression` is set), `1` regression found with `--fail-on-regression`, `2` invalid input. `readiness` without `--json` behaves exactly as before.

## Fill Plan Fixture Runner

Contributors can check for planner regressions against deterministic fixtures. Each case supplies explicit timing (`nowSeconds`, `timelockBufferSeconds`), explicit pricing (`feeBasisPoints`), and exact expected public destination fields. The runner uses a local config adapter with no private keys, calls the existing planner in dry-run mode, and never signs or submits a transaction.

The fixture format is bounded to 100 cases, finite timestamp and fee ranges, and decimal integer strings for amounts in atomic units.

### Reproducible example

Run the checked-in example from the repository root:

```bash
pnpm --filter @oversync/resolver plan-fixtures fixtures/fill-plan.example.json
```

Expected output (exit code `0`):

```text
PASS cases[0] eth-to-xlm-default-fee
PASS cases[1] xlm-to-eth-custom-fee
Summary: 2 passed, 0 failed, 2 total
```

Abbreviated fixture shape (`resolver/fixtures/fill-plan.example.json`):

```json
{
  "version": 1,
  "cases": [
    {
      "id": "eth-to-xlm-default-fee",
      "order": {
        "sourceChain": "ethereum",
        "orderId": "42",
        "sender": "0x1111111111111111111111111111111111111111",
        "beneficiary": "0x2222222222222222222222222222222222222222",
        "token": "0x0000000000000000000000000000000000000000",
        "amount": "1000000000000000000",
        "safetyDeposit": "1000000000000000",
        "hashlock": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "timelock": "1800003600"
      },
      "timing": { "nowSeconds": 1800000000, "timelockBufferSeconds": 600 },
      "pricing": { "feeBasisPoints": 10 },
      "expected": {
        "ok": true,
        "direction": "eth_to_xlm",
        "destination": {
          "destinationChain": "stellar",
          "beneficiary": "0x2222222222222222222222222222222222222222",
          "refundAddress": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
          "token": "0x0000000000000000000000000000000000000000",
          "amount": "999000000000000000",
          "safetyDeposit": "1000000000000000",
          "hashlock": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "timelockSeconds": "3000"
        }
      }
    }
  ]
}
```

On a mismatch the runner prints stable per-case paths and exits with code `1`, for example:

```text
FAIL cases[0] eth-to-xlm-default-fee
  cases[0].expected.destination.amount: Expected field mismatch (expected 999000000000000000, got 995000000000000000)
Summary: 0 passed, 1 failed, 1 total
```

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
