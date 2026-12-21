# @oversync/sdk

Shared TypeScript helpers for OverSync clients, including the canonical order
state machine.

## Explaining a recorded lifecycle

`explainOrderLifecycle(steps)` checks an ordered list of transition summaries
from the coordinator. It returns the accepted prefix, the last valid status and
the first failure with its index and permitted next states. It does not mutate
the input.

Successful transfer:

```ts
import { explainOrderLifecycle, type OrderTransitionSummary } from "@oversync/sdk";

const T = 1_700_000_000;
const steps: OrderTransitionSummary[] = [
  { from: null, to: "announced", timestamp: T },
  { from: "announced", to: "src_locked", timestamp: T + 1 },
  { from: "src_locked", to: "dst_locked", timestamp: T + 2 },
  { from: "dst_locked", to: "secret_revealed", timestamp: T + 3 },
  { from: "secret_revealed", to: "completed", timestamp: T + 4 }
];

explainOrderLifecycle(steps);
// {
//   valid: true,
//   acceptedPrefix: steps,
//   lastValidStatus: "completed",
//   failure: null,
//   stepCount: 5
// }
```

Expiry followed by refund:

```ts
explainOrderLifecycle([
  { from: null, to: "announced", timestamp: T },
  { from: "announced", to: "expired", timestamp: T + 1 },
  { from: "expired", to: "refunded", timestamp: T + 2 }
]);
// valid: true, lastValidStatus: "refunded", failure: null
```

A disconnected, backwards or illegal step returns `valid: false` and a
`failure` object such as:

```ts
{
  valid: false,
  acceptedPrefix: stepsUpToTheFailure,
  lastValidStatus: "src_locked",
  failure: {
    index: 2,
    reason: "disconnected_step",
    step: { from: "announced", to: "dst_locked", timestamp: T + 2 },
    message: "Step 2 starts at announced but the last valid status is src_locked",
    lastValidStatus: "src_locked",
    permittedNextStates: ["dst_locked", "secret_revealed", "refunded", "failed", "expired"]
  },
  stepCount: 3
}
```

Failure reasons are `disconnected_step`, `terminal_extension`,
`timestamp_reversal` and `invalid_transition`. Tied timestamps are allowed. An
empty sequence is valid with `lastValidStatus: null`; the initial `null` source
only permits the creation step to `announced`.

## Reachable outcomes

`traceReachableOutcomes(status)` returns a deterministic read-only explanation
of which terminal outcomes are still possible from a recorded status. Example
paths are shortest first and every edge is allowed by `canTransition`.

```ts
import { traceReachableOutcomes } from "@oversync/sdk";

traceReachableOutcomes("expired");
// {
//   status: "expired",
//   terminal: false,
//   outcomes: [
//     { outcome: "refunded", paths: [["expired", "refunded"]] },
//     { outcome: "failed", paths: [["expired", "failed"]] }
//   ],
//   paths: [["expired", "refunded"], ["expired", "failed"]]
// }

traceReachableOutcomes("completed");
// {
//   status: "completed",
//   terminal: true,
//   outcomes: [{ outcome: "completed", paths: [["completed"]] }],
//   paths: [["completed"]]
// }
```

The frontend `HtlcTimeline` renders this explanation in a collapsible,
read-only section and keeps possible steps visually separate from observed
progress.
