# Partial-fill fixture generator

Reproduces rounding and remainder cases of the relayer's partial-fill accounting locally. It builds a
bounded sequence of fill attempts in exact integer units from a seed, runs each one through the real
`ProgressiveFillManager` (`src/partial-fills.ts`), and records per-step amounts and conservation
results as JSON that can be replayed.

It runs against a fresh in-memory manager. It sends nothing, signs nothing, reads no environment and
touches no order or database; the only file it writes is the one you name with `--out`.

- Code: `src/partial-fill-fixtures.ts` (generator, replay), `src/partial-fill-fixtures-cli.ts` (CLI)
- Tests: `test/partial-fill-fixtures.test.ts`

## What it records

For each attempt (`kind`, `fragmentIndex`, `amount` in base units, as strings):

- `outcome`: `accepted`, or `rejected` with the manager's own `reason`
- `filledBefore` / `filledAfter`, `remainingBefore` / `remainingAfter`, `fillPercentage`, `orderStatus`
- `ledgerFilled`: the sum of accepted amounts in the generator's own ledger
- `conservation`: `ok` is true when all of these hold, otherwise the names of the failed checks
  - `filled_plus_remaining_equals_total`
  - `filled_within_zero_and_total`
  - `manager_filled_equals_ledger`
  - `rejected_step_changed_filled`

Attempt kinds: `partial` (random amount from 1 to the remainder), `exact_remainder`,
`leave_one_unit` (remainder minus one), `single_unit` (1), `overfill` (remainder plus one),
`repeat_fragment` (a used fragment again) and `repeat_input` (the previous attempt, unchanged).
`--scenario` scripts the first attempts: `single_unit_remainder`, `overfill`, `repeat_input`; the
default `random` has no script. Attempts after the script are chosen from the seed.

Limits: `--total` is a positive integer of at most 78 digits, `--steps` is 1 to 200, `--seed` is 1 to
128 characters, and `--fragments` is one of 1, 2, 4, 5, 10, 20, 25, 50, 100.

## Reproducible example

Run from `relayer/`. The same seed and options always give the same output, byte for byte.

```
pnpm exec tsx src/partial-fill-fixtures-cli.ts --seed demo --total 10 --fragments 2 --steps 5 --scenario single_unit_remainder --format table
```

```
#1 leave_one_unit fragment 0 amount 9: accepted; filled 0 -> 9, remaining 1, conservation ok
#2 overfill fragment 1 amount 2: rejected (Fill amount exceeds remaining amount); filled 9 -> 9, remaining 1, conservation ok
#3 single_unit fragment 1 amount 1: accepted; filled 9 -> 10, remaining 0, conservation ok
#4 repeat_fragment fragment 1 amount 1: rejected (Fragment already filled); filled 10 -> 10, remaining 0, conservation ok
#5 overfill fragment 0 amount 1: rejected (Fragment already filled); filled 10 -> 10, remaining 0, conservation ok
summary: 2 accepted, 3 rejected, filled 10, remaining 0, conserved true
```

With one fragment the last unit can never be filled, because a used fragment cannot be filled again:

```
pnpm exec tsx src/partial-fill-fixtures-cli.ts --seed demo --total 10 --fragments 1 --steps 3 --scenario single_unit_remainder --format table
```

```
#1 leave_one_unit fragment 0 amount 9: accepted; filled 0 -> 9, remaining 1, conservation ok
#2 overfill fragment 0 amount 2: rejected (Fragment already filled); filled 9 -> 9, remaining 1, conservation ok
#3 single_unit fragment 0 amount 1: rejected (Fragment already filled); filled 9 -> 9, remaining 1, conservation ok
summary: 1 accepted, 2 rejected, filled 9, remaining 1, conserved true
```

A seeded random run:

```
pnpm exec tsx src/partial-fill-fixtures-cli.ts --seed demo --total 1000 --fragments 4 --steps 8 --format table
```

```
#1 overfill fragment 0 amount 1001: rejected (Fill amount exceeds remaining amount); filled 0 -> 0, remaining 1000, conservation ok
#2 partial fragment 0 amount 186: accepted; filled 0 -> 186, remaining 814, conservation ok
#3 partial fragment 3 amount 145: accepted; filled 186 -> 331, remaining 669, conservation ok
#4 single_unit fragment 1 amount 1: accepted; filled 331 -> 332, remaining 668, conservation ok
#5 overfill fragment 2 amount 669: rejected (Fill amount exceeds remaining amount); filled 332 -> 332, remaining 668, conservation ok
#6 repeat_input fragment 2 amount 669: rejected (Fill amount exceeds remaining amount); filled 332 -> 332, remaining 668, conservation ok
#7 leave_one_unit fragment 2 amount 667: accepted; filled 332 -> 999, remaining 1, conservation ok
#8 partial fragment 0 amount 1: rejected (Fragment already filled); filled 999 -> 999, remaining 1, conservation ok
summary: 4 accepted, 4 rejected, filled 999, remaining 1, conserved true
```

### Export and replay

Without `--format table` the full fixture is written as JSON (to stdout, or to `--out`). `--replay`
runs the recorded inputs through the accounting again and compares every recorded result:

```
pnpm exec tsx src/partial-fill-fixtures-cli.ts --seed demo --total 1000 --fragments 4 --steps 8 --out fixture.json
pnpm exec tsx src/partial-fill-fixtures-cli.ts --replay fixture.json
```

```
{
  "ok": true,
  "stepsReplayed": 8,
  "mismatches": []
}
```

If the accounting changes, or a recorded result is edited (here step 3's `filledAfter`), replay says
where, and exits 1:

```
{
  "ok": false,
  "stepsReplayed": 8,
  "mismatches": [
    {
      "step": 2,
      "field": "filledAfter",
      "recorded": "5",
      "replayed": "331"
    }
  ]
}
```

Exit codes: 0 all steps conserved (or replay matched), 1 a conservation check failed (or replay
differed), 2 invalid options or an unreadable fixture, for example `--fragments 3`:

```
error: fragments must be one of 1, 2, 4, 5, 10, 20, 25, 50, 100 (the merkle tree builder needs a count that divides 100)
```

## What is modelled, and what is not

Each fixture says `"proofVerification": "leaf-hash-only"`. Two properties of the code it runs
shape that.

- **Settlement.** `executePartialFill` leaves an accepted fill `pending`, and its accounting counts
  only `executed` fills. Nothing in this repository marks a fill `executed`, so on its own the
  remaining amount never moves. The generator marks each accepted fill `executed` in memory, as a
  settled fill would be.
- **Merkle proofs.** `MerkleTreeSecrets.verifyProof` rejects the proofs the same tree builds for almost
  every fragment: with a total of 1000, one fragment passes only for index 0, two fragments only for
  index 0, and 4, 5 or 10 fragments pass for none (`Invalid merkle proof`). Proof hashing in
  `computeProofHash` always hashes the running value first and ignores which side the sibling is on.
  So the generator narrows the proof check to "this fragment exists and the secret hash matches its
  leaf". The fragment-used-once rule, the remaining-amount check and the order status are the manager's
  own. This does not test, or fix, proof verification.
- **Fragment counts.** `generateSecrets` computes `100 / secretsCount` and `createMerkleTree` passes it
  to `BigInt`, which throws unless the count divides 100. Hence the list of supported `--fragments`.

The generator only produces non-negative integer amounts. It does not try zero, negative or
fractional amounts, which the manager handles differently: `0` is accepted and changes nothing, `1.5`
and `abc` throw from `BigInt`, and a negative amount passes validation and then throws while the
progress is calculated.
