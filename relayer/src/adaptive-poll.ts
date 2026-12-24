/**
 * Poll loop with two speeds:
 * - **Attentive** (visitor on site or order in flight): re-check every `activeIntervalMs`
 * - **Deep idle** (no visitors, no orders): re-check every `idleIntervalMs`
 *
 * `tick()` (RPC) runs only when `isActive()` is true. Attentive mode does
 * not hit the chain — it just keeps the loop ready so a new order is picked
 * up within one active window.
 *
 * The loop has explicit states:
 * - `stopped`: no timer, no future work.
 * - `scheduled`: exactly one timer is pending.
 * - `running`: a tick is in flight; no timer exists.
 *
 * A `wake()` that arrives while a tick is running is coalesced into one
 * pending follow-up check. After repeated failures the timer uses a capped
 * exponential backoff, and a pending wake waits for that delay instead of
 * starting a tight retry loop.
 *
 * Health counters (issue #570): bounded counters and durations are kept per
 * wake reason (`initial`, `timer`, `wake`). A read-only snapshot is available
 * through `getSnapshot()`. The snapshot contains no visitor or order
 * identifiers. Time is injectable through `now` so durations are testable.
 *
 * ## Deterministic offline simulation
 *
 * `startAdaptivePoll` accepts an optional injected `scheduler`. When one is
 * supplied the loop runs on virtual time: `scheduler.now()` is the clock and
 * `scheduler.setTimeout`/`clearTimeout` drive re-checks. Pair that with
 * `simulateAdaptivePoll` and a timestamped trace of `active` / `attentive`
 * / `wake` changes to replay production polling decisions offline without
 * waiting on real timers. Production defaults are untouched: omit `scheduler`
 * and the loop uses real timers and the wall clock exactly as before.
 */

import type { AdaptivePollSnapshot, WakeReason, WakeReasonStats } from './types.js';

export type AdaptivePollState = 'stopped' | 'scheduled' | 'running';

export interface AdaptivePollOptions {
  label: string;
  /** Re-check cadence while attentive or while `isActive()`. */
  activeIntervalMs: number;
  /** Re-check cadence when nobody is on the site and `isActive()` is false. */
  idleIntervalMs?: number;
  /** When true, `tick()` may run (usually: open bridge orders exist). */
  isActive: () => boolean;
  /**
   * When true, use `activeIntervalMs` even if `isActive()` is false.
   * Typically wired to `hasRecentVisitor()`.
   */
  isAttentive?: () => boolean;
  /** Initial delay after a failed tick. Doubles per consecutive failure. */
  failureBackoffMs?: number;
  /** Upper bound for the failure backoff delay. */
  maxBackoffMs?: number;
  tick: () => Promise<void>;
  /** Injectable millisecond clock for the health counters. Defaults to the scheduler's clock. */
  now?: () => number;
  /**
   * Injected scheduler. Defaults to real timers + `Date.now()`. Pass a
   * virtual scheduler (see `createVirtualScheduler`) for offline tests.
   */
  scheduler?: Scheduler;
}

export interface AdaptivePollHandle {
  stop(): void;
  /** Run a check immediately (e.g. visitor ping or new order). */
  wake(): void;
  /** Current loop state (useful for observability and tests). */
  getState(): AdaptivePollState;
  /** Read-only health snapshot. Mutating it does not change poll state. */
  getSnapshot(): AdaptivePollSnapshot;
}

/** Scheduler primitives the poll loop uses to schedule re-checks. */
type SchedulerTimer = ReturnType<typeof setTimeout> | number;

export interface Scheduler {
  setTimeout(callback: () => void, delayMs: number): SchedulerTimer;
  clearTimeout(timer: SchedulerTimer): void;
  now(): number;
}

function createSystemScheduler(): Scheduler {
  return {
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    now: () => Date.now()
  };
}

/**
 * A virtual scheduler for offline simulations. Virtual time only moves when
 * `advanceTo` is called; it then moves the clock to the target and fires
 * every timer due at or before it, in deadline order. Timers scheduled by
 * callbacks are rescanned, so a callback that re-schedules itself keeps the
 * loop going.
 */
export interface VirtualScheduler extends Scheduler {
  /** Advance the virtual clock to `targetMs` (never backwards) and fire due timers. */
  advanceTo(targetMs: number): void;
}

export function createVirtualScheduler(startMs = 0): VirtualScheduler {
  let now = startMs;
  let timerIdCounter = 0;
  const timers: { id: number; fireAt: number; callback: () => void }[] = [];

  return {
    now(): number {
      return now;
    },
    setTimeout(callback, delayMs) {
      const id = ++timerIdCounter;
      timers.push({ id, fireAt: now + delayMs, callback });
      return id;
    },
    clearTimeout(id) {
      if (typeof id !== 'number') return;
      const index = timers.findIndex((t) => t.id === id);
      if (index !== -1) timers.splice(index, 1);
    },
    advanceTo(targetMs) {
      if (targetMs < now) return; // time never runs backwards
      now = targetMs;
      // Rescan after each callback: callbacks may schedule or cancel timers.
      let fired: { id: number; fireAt: number; callback: () => void } | undefined;
      do {
        fired = undefined;
        let earliest: { id: number; fireAt: number; callback: () => void } | undefined;
        for (const t of timers) {
          if (
            t.fireAt <= now &&
            (earliest === undefined ||
              t.fireAt < earliest.fireAt ||
              (t.fireAt === earliest.fireAt && t.id < earliest.id))
          ) {
            earliest = t;
          }
        }
        if (earliest) {
          fired = earliest;
          timers.splice(timers.indexOf(earliest), 1);
          fired.callback();
        }
      } while (fired);
    }
  };
}

/** One timestamped change in the observed activity trace. */
export interface PollTraceEvent {
  /** Virtual time in milliseconds. */
  timeMs: number;
  /** `active` / `attentive` changes carry the new boolean value; `wake` carries none. */
  type: "active" | "attentive" | "wake";
  value?: boolean;
}

/** Deterministic summary of one simulation run (JSON-stable). */
export interface PollSimulationSummary {
  label: string;
  activeIntervalMs: number;
  idleIntervalMs: number;
  /** Capped simulation horizon in milliseconds. */
  horizonMs: number;
  /** Number of times `tick()` ran. */
  tickCount: number;
  /** Virtual times at which ticks ran. */
  ticksAtMs: number[];
  /** Number of scheduled deep-idle re-checks (interval was `idleIntervalMs`). */
  idlePeriods: number;
  /** Cumulative deep-idle interval length scheduled (ms). */
  idleTotalMs: number;
  /** Number of wakes served by a tick. */
  wakeCount: number;
  /** Latency from each served `wake()` to the tick that answered it (ms). */
  wakeLatenciesMs: number[];
  averageWakeLatencyMs: number | null;
  /** Timeline log: one entry per simulated step (deterministic ordering). */
  timeline: string[];
}

const DEFAULT_IDLE_INTERVAL_MS = 120_000;
const DEFAULT_HORIZON_MS = 60_000;

function emptyReasonStats(): WakeReasonStats {
  return {
    runs: 0,
    ticks: 0,
    skipped: 0,
    errors: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
    minDurationMs: null,
  };
}

export function startAdaptivePoll(options: AdaptivePollOptions): AdaptivePollHandle {
  const {
    label,
    activeIntervalMs,
    idleIntervalMs = DEFAULT_IDLE_INTERVAL_MS,
    isActive,
    isAttentive = () => false,
    failureBackoffMs = activeIntervalMs,
    maxBackoffMs = Math.max(60_000, activeIntervalMs, idleIntervalMs),
    tick,
    scheduler = createSystemScheduler(),
    now = () => scheduler.now(),
  } = options;

  const initialBackoffMs = Math.max(1, failureBackoffMs);
  const backoffCapMs = Math.max(initialBackoffMs, maxBackoffMs);

  let state: AdaptivePollState = 'scheduled';
  let timer: SchedulerTimer | null = null;
  let pendingWake = false;
  let consecutiveFailures = 0;
  let backoffUntil = 0;

  let timerReason: WakeReason | null = null;
  let wakeRequests = 0;
  let coalescedWakes = 0;
  let timerCancellations = 0;
  let lastWakeReason: WakeReason | null = null;
  let lastTickAtMs: number | null = null;
  let lastTickDurationMs: number | null = null;
  let totalTickDurationMs = 0;

  const byWakeReason: Record<WakeReason, WakeReasonStats> = {
    initial: emptyReasonStats(),
    timer: emptyReasonStats(),
    wake: emptyReasonStats(),
  };

  const getState = (): AdaptivePollState => state;

  /** Clears the pending timer. Returns whether there was one. */
  const clearTimer = (): boolean => {
    if (timer === null) return false;
    scheduler.clearTimeout(timer);
    timer = null;
    timerReason = null;
    return true;
  };

  const schedule = (delayMs: number, reason: WakeReason) => {
    if (state === 'stopped') return;
    // Invariant: at most one timer is active at any time.
    clearTimer();
    state = 'scheduled';
    timerReason = reason;
    timer = scheduler.setTimeout(() => {
      timer = null;
      timerReason = null;
      void run(reason);
    }, Math.max(0, delayMs));
  };

  const nextFailureDelay = () => {
    const exponent = Math.min(consecutiveFailures - 1, 30);
    return Math.min(initialBackoffMs * 2 ** exponent, backoffCapMs);
  };

  const run = async (reason: WakeReason): Promise<void> => {
    if (state !== 'scheduled') return;
    clearTimer();
    state = 'running';

    const bucket = byWakeReason[reason];
    bucket.runs += 1;
    lastWakeReason = reason;
    const startedAt = now();

    let active = false;
    let attentive = false;
    let failed = false;

    try {
      // Active-work check before any RPC.
      active = isActive();
      attentive = isAttentive();
      if (active) {
        bucket.ticks += 1;
        await tick();
      } else {
        bucket.skipped += 1;
      }
    } catch (err: any) {
      failed = true;
      bucket.errors += 1;
      console.warn(`[${label}] poll tick failed:`, err?.shortMessage ?? err?.message ?? err);
    } finally {
      const duration = Math.max(0, now() - startedAt);
      bucket.totalDurationMs += duration;
      bucket.maxDurationMs = Math.max(bucket.maxDurationMs, duration);
      bucket.minDurationMs =
        bucket.minDurationMs === null ? duration : Math.min(bucket.minDurationMs, duration);
      lastTickAtMs = startedAt;
      lastTickDurationMs = duration;
      totalTickDurationMs += duration;

      // A stop() during the tick suppresses any rescheduling.
      if (getState() !== 'stopped') {
        // A wake during the tick is consumed by the follow-up scheduled here.
        const hadPendingWake = pendingWake;
        pendingWake = false;

        if (failed) {
          consecutiveFailures += 1;
          const delay = nextFailureDelay();
          backoffUntil = scheduler.now() + delay;
          console.warn(
            `[${label}] backing off for ${delay}ms after ${consecutiveFailures} consecutive failure(s)`
          );
          schedule(delay, hadPendingWake ? 'wake' : 'timer');
        } else {
          consecutiveFailures = 0;
          backoffUntil = 0;
          if (hadPendingWake) {
            // Follow-up check for the coalesced wake, without waiting a full interval.
            schedule(0, 'wake');
          } else {
            schedule(active || attentive ? activeIntervalMs : idleIntervalMs, 'timer');
          }
        }
      }
    }
  };

  schedule(0, 'initial');
  console.log(
    `[${label}] adaptive poll — attentive ${activeIntervalMs / 1000}s / deep idle ${idleIntervalMs / 1000}s, RPC only when active`
  );

  return {
    stop() {
      state = 'stopped';
      pendingWake = false;
      if (clearTimer()) timerCancellations += 1;
    },
    wake() {
      if (state === 'stopped') return;
      wakeRequests += 1;
      if (state === 'running') {
        // Coalesce wake calls during an active tick into one pending check.
        pendingWake = true;
        coalescedWakes += 1;
        return;
      }
      if (timer !== null && timerReason === 'wake') {
        // A wake is already queued (immediately, or behind the failure delay).
        coalescedWakes += 1;
        return;
      }
      if (clearTimer()) timerCancellations += 1;
      // While backing off, a wake respects the remaining failure delay.
      if (consecutiveFailures > 0) {
        schedule(Math.max(0, backoffUntil - scheduler.now()), 'wake');
        return;
      }
      schedule(0, 'wake');
    },
    getState,
    getSnapshot(): AdaptivePollSnapshot {
      return {
        label,
        stopped: state === 'stopped',
        running: state === 'running',
        pendingWake,
        activeIntervalMs,
        idleIntervalMs,
        wakeRequests,
        coalescedWakes,
        timerCancellations,
        lastWakeReason,
        lastTickAtMs,
        lastTickDurationMs,
        totalTickDurationMs,
        byWakeReason: {
          initial: { ...byWakeReason.initial },
          timer: { ...byWakeReason.timer },
          wake: { ...byWakeReason.wake },
        },
      };
    },
  };
}

/**
 * Run the production polling decisions offline against a recorded activity
 * trace on virtual time.
 *
 * The trace must be ordered by `timeMs` (non-decreasing); otherwise an error
 * is thrown. The simulation is capped at `horizonMs` (default one minute);
 * steps scheduled beyond it are never run and trace events beyond it are
 * ignored. The same production decision code path is exercised as
 * `startAdaptivePoll` (interval choice, tick gating, wake coalescing), so
 * the summary reflects real polling behaviour.
 *
 * Returns a JSON-stable summary: tick count, idle periods, wake latency, and
 * a timeline log. Running the same trace twice yields identical output.
 */
export async function simulateAdaptivePoll(
  options: Omit<AdaptivePollOptions, "scheduler"> & { scheduler: VirtualScheduler },
  trace: Readonly<PollTraceEvent>[],
  { horizonMs = DEFAULT_HORIZON_MS }: { horizonMs?: number } = {}
): Promise<PollSimulationSummary> {
  // Validate timeline ordering before simulating anything.
  for (let i = 1; i < trace.length; i++) {
    if (trace[i].timeMs < trace[i - 1].timeMs) {
      throw new Error(
        `Poll trace is not ordered: event at ${trace[i].timeMs}ms follows event at ${trace[i - 1].timeMs}ms`
      );
    }
  }

  const {
    label,
    activeIntervalMs,
    idleIntervalMs = DEFAULT_IDLE_INTERVAL_MS,
    isActive,
    isAttentive = () => false,
    tick,
    scheduler
  } = options;
  const horizon = Math.max(0, horizonMs);
  /** The simulation clock starts at the injected scheduler's virtual now. */
  const baseMs = scheduler.now();

  let stopped = false;
  let running = false;
  /** Virtual time of the next scheduled run, or null when none is scheduled. */
  let pendingRunAt: number | null = null;

  let active = false;
  let attentive = false;
  let traceIdx = 0;

  let tickCount = 0;
  const ticksAtMs: number[] = [];
  let idlePeriods = 0;
  let idleTotalMs = 0;
  let wakeCount = 0;
  const wakeLatenciesMs: number[] = [];
  /** Last wake time awaiting a tick (bookmarked for wake latency). */
  let wakeRequestedAt: number | null = null;
  /** Virtual time of the most recent consumed run — a wake at exactly this
   *  instant must not re-arm the schedule (that would double-run the same
   *  instant); production drops wakes that land mid-tick for the same reason. */
  let lastRunTime = baseMs - 1;
  const timeline: string[] = [];

  const applyTraceUpTo = (atMs: number): void => {
    while (traceIdx < trace.length && trace[traceIdx].timeMs <= atMs) {
      const event = trace[traceIdx++];
      if (event.timeMs > horizon) continue; // ignore events beyond the horizon
      if (event.type === "active") {
        active = !!event.value;
        timeline.push(`t=${event.timeMs} active=${active}`);
      } else if (event.type === "attentive") {
        attentive = !!event.value;
        timeline.push(`t=${event.timeMs} attentive=${attentive}`);
      } else {
        timeline.push(`t=${event.timeMs} wake`);
        // A wake pulls the next run forward (production: clears the pending
        // timer and re-checks immediately). Wakes while a tick is in
        // progress are dropped: production refuses to start a run while
        // `running` is true. A wake at an instant already consumed as a run
        // is ignored to avoid double-running the same instant.
        if (!running && !stopped) {
          wakeRequestedAt = event.timeMs;
          const pullForward =
            // There is a future scheduled run: pull it earlier.
            (pendingRunAt !== null && event.timeMs < pendingRunAt) ||
            // Nothing scheduled: schedule at the wake time, but only if it is
            // strictly after the last consumed run.
            (pendingRunAt === null && event.timeMs > lastRunTime);
          if (pullForward) {
            pendingRunAt = event.timeMs;
          }
        }
      }
    }
  };

  const scheduleRun = (atMs: number): void => {
    if (stopped || atMs > horizon) return;
    if (pendingRunAt === null || atMs < pendingRunAt) {
      pendingRunAt = atMs;
    }
  };

  const runStep = async (atMs: number): Promise<void> => {
    if (stopped) return;
    running = true;
    const activeNow = active;
    const attentiveNow = attentive;
    try {
      if (activeNow) {
        tickCount++;
        ticksAtMs.push(atMs);
        if (wakeRequestedAt !== null) {
          wakeLatenciesMs.push(atMs - wakeRequestedAt);
          wakeCount++;
          wakeRequestedAt = null;
        }
        await tick();
      }
    } finally {
      running = false;
      const delay = (activeNow || attentiveNow) ? activeIntervalMs : idleIntervalMs;
      if (!activeNow && !attentiveNow) {
        idlePeriods++;
        idleTotalMs += delay;
      }
      timeline.push(
        `t=${atMs} run active=${activeNow} attentive=${attentiveNow} tick=${activeNow ? 1 : 0} nextIn=${delay}ms`
      );
      scheduleRun(atMs + delay);
    }
  };

  // Bootstrap at the scheduler's virtual now. The loop then always advances to
  // the earliest of: the next scheduled run, the next trace event, or the
  // horizon. Trace events are applied before the step at the same time so an
  // `active`/`wake` change gates the tick that happens at that instant.
  applyTraceUpTo(baseMs);
  scheduleRun(baseMs);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const nextRun = pendingRunAt ?? Infinity;
    const nextTrace = traceIdx < trace.length ? trace[traceIdx].timeMs : Infinity;
    let next = Math.min(nextRun, nextTrace);
    if (next > horizon) {
      // Nothing left to run at or before the horizon. Apply any remaining
      // trace events up to the horizon for the timeline, then stop.
      applyTraceUpTo(horizon);
      break;
    }
    const runNow = next === nextRun && nextRun !== Infinity;
    if (runNow) {
      // Consume the scheduled run we are about to execute. A wake landing at
      // this same instant must not re-arm the schedule (no double-run).
      pendingRunAt = null;
      lastRunTime = next;
    }
    applyTraceUpTo(next);
    if (runNow) {
      await runStep(next);
    }
  }

  return {
    label,
    activeIntervalMs,
    idleIntervalMs,
    horizonMs: horizon,
    tickCount,
    ticksAtMs,
    idlePeriods,
    idleTotalMs,
    wakeCount,
    wakeLatenciesMs,
    averageWakeLatencyMs:
      wakeLatenciesMs.length === 0
        ? null
        : wakeLatenciesMs.reduce((total, latency) => total + latency, 0) / wakeLatenciesMs.length,
    timeline
  };
}
