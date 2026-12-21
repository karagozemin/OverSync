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
