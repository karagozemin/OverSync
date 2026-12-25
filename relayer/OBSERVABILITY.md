# Relayer observability: preset usage report and poll health

This document covers two read-only helpers added for issues #576 and #570.
Both use fixed-size state and never store visitor or order identifiers.

## Preset usage report (#576)

`PresetManager.recordPresetUsage(presetId, executionTime, success, timestamp?)`
records each selection into a bounded in-memory history
(`DEFAULT_PRESET_USAGE_HISTORY = 500`; older entries are evicted first).
`getPresetUsageReport(window, { now? })` maps that history against the current
preset catalog without mutating the manager.

- `window` is half-open: `from <= timestamp < to` in Unix seconds.
- Duplicate selections count separately.
- Ids that are not in the current catalog (for example retired presets) are
  listed in `unknownPresets` and counted in `unknownEntries`; they are never
  dropped. `share` is each preset's fraction of all in-window entries.
- Output is deterministic: presets sort by count descending, then id
  ascending; unknown ids sort by id.
- `warnings` flags incomplete coverage: `empty_history`, `history_truncated`
  (at least one entry was evicted), `window_start_uncovered` (truncated and
  `window.from < oldestTimestamp`), and `window_end_uncovered` (`window.to`
  is later than `now`).

### Reproducible example

```ts
import { PresetManager } from './src/preset-manager.js';

const manager = new PresetManager();
const fast = manager.getPresetByName('fast')!;
const medium = manager.getPresetByName('medium')!;

manager.recordPresetUsage(fast.id, 120, true, 1_000);
manager.recordPresetUsage(fast.id, 180, false, 1_100);
manager.recordPresetUsage(medium.id, 90, true, 1_200);
manager.recordPresetUsage('retired-preset', 70, true, 1_300);

const report = manager.getPresetUsageReport({ from: 1_000, to: 1_400 }, { now: 1_500 });
console.log(JSON.stringify(report, null, 2));
```

Expected output (other default presets appear with `count: 0`; trimmed here):

```json
{
  "window": { "from": 1000, "to": 1400, "durationSeconds": 400 },
  "totalEntries": 4,
  "knownEntries": 3,
  "unknownEntries": 1,
  "presets": [
    {
      "presetId": "<fast id>",
      "name": "fast",
      "count": 2,
      "share": 0.5,
      "successful": 1,
      "failed": 1,
      "successRate": 0.5,
      "averageExecutionTimeMs": 150,
      "totalExecutionTimeMs": 300
    },
    {
      "presetId": "<medium id>",
      "name": "medium",
      "count": 1,
      "share": 0.25,
      "successful": 1,
      "failed": 0,
      "successRate": 1,
      "averageExecutionTimeMs": 90,
      "totalExecutionTimeMs": 90
    }
  ],
  "unknownPresets": [{ "presetId": "retired-preset", "count": 1 }],
  "history": {
    "capacity": 500,
    "size": 4,
    "truncated": false,
    "oldestTimestamp": 1000,
    "newestTimestamp": 1300
  },
  "warnings": []
}
```

## Adaptive poll health and site presence (#570)

`startAdaptivePoll({ ..., now? })` returns a handle whose `getSnapshot()`
returns a read-only view of poll health. Scheduling is unchanged: an initial
run at 0 ms, `activeIntervalMs` while active or attentive, and
`idleIntervalMs` (default 120 s) in deep idle.

- Counters and durations are grouped by known wake reason: `initial`, `timer`,
  `wake` (`runs`, `ticks`, `skipped`, `errors`, `totalDurationMs`,
  `maxDurationMs`, `minDurationMs`).
- A `wake()` during an in-flight run sets `pendingWake` and increments
  `coalescedWakes`; one immediate follow-up run starts when the current run
  ends. Repeated `wake()` calls while an immediate wake is already queued are
  coalesced too.
- `wake()` cancels the pending timer (counted in `timerCancellations`) and
  runs immediately. `stop()` cancels the timer and ignores later wakes.
- Durations are measured with the injectable `now` clock (default `Date.now`).
  The snapshot has a fixed set of keys: memory does not grow with wake count.
- The snapshot contains no visitor or order identifiers.
- `site-presence.ts` exposes `getSitePresenceSnapshot()` with `ttlMs`,
  `lastVisitorAtMs`, `hasRecentVisitor`, and `visitorPresent`, plus an
  injectable clock through `configureSitePresence(ttlMs, { now })`.

### Reproducible example

Run from `relayer/` with fake timers, for example in a Node/vitest script:

```ts
import { startAdaptivePoll } from './src/adaptive-poll.js';

let clock = 0;
const handle = startAdaptivePoll({
  label: 'eth-incoming',
  activeIntervalMs: 5_000,
  idleIntervalMs: 120_000,
  isActive: () => false,
  tick: async () => {},
  now: () => clock,
});

// Let the initial run happen (skipped because nothing is active).
await new Promise((resolve) => setTimeout(resolve, 0));
// Wake cancels the pending timer and runs immediately.
handle.wake();
await new Promise((resolve) => setTimeout(resolve, 0));
console.log(JSON.stringify(handle.getSnapshot(), null, 2));
handle.stop();
```

Expected snapshot (timings depend on the fake clock; structure is fixed):

```json
{
  "label": "eth-incoming",
  "stopped": false,
  "running": false,
  "pendingWake": false,
  "activeIntervalMs": 5000,
  "idleIntervalMs": 120000,
  "wakeRequests": 1,
  "coalescedWakes": 0,
  "timerCancellations": 1,
  "lastWakeReason": "wake",
  "lastTickAtMs": 0,
  "lastTickDurationMs": 0,
  "totalTickDurationMs": 0,
  "byWakeReason": {
    "initial": { "runs": 1, "ticks": 0, "skipped": 1, "errors": 0, "totalDurationMs": 0, "maxDurationMs": 0, "minDurationMs": 0 },
    "timer": { "runs": 0, "ticks": 0, "skipped": 0, "errors": 0, "totalDurationMs": 0, "maxDurationMs": 0, "minDurationMs": null },
    "wake": { "runs": 1, "ticks": 0, "skipped": 1, "errors": 0, "totalDurationMs": 0, "maxDurationMs": 0, "minDurationMs": 0 }
  }
}
```
# Relayer observability

The relayer's JSON `GET /metrics` response includes `gasFeeTrends`, alongside
the health metrics and relay-submission counters. This is operational
telemetry; it does not change gas prices used for quotes or transactions.

`gasFeeTrends.standard` and `.priority` summarize valid integer fee samples from
the gas tracker over the trailing five minutes. The tracker keeps at most 100
samples and replaces an observation if it has the same timestamp as an
existing sample. Fee values and statistics are decimal strings so large values
remain exact.

Each fee summary has a `sampleCount`, `median`, nearest-rank 95th
`highPercentile`, `freshestSampleAt` (Unix milliseconds), `sampleAgeMs`,
`freshness`, and `sufficientData`. Median and high percentile are `null` until
three valid samples are available. Freshness is `fresh` through 60 seconds,
`stale` after that, or `unavailable` when the window contains no samples.

See [`examples/relayer-gas-fee-trends.example.json`](examples/relayer-gas-fee-trends.example.json)
for a representative response fragment.
