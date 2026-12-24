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
