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
