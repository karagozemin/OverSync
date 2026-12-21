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

### Machine-readable output

Add `--json` for automation: stdout carries exactly one versioned JSON
document (`version: 1`) with stable check IDs, `pass`/`fail`/`skipped`
statuses kept distinct, summary counts, and static remediation hints for
non-passing checks. Raw environment values, derived addresses, and provider
error messages are omitted.

```bash
pnpm start preflight --json
```

Exit behavior is the same in both formats: `1` when any check fails, `0`
otherwise — skipped checks alone do not fail the command.
