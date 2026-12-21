/**
 * Poll loop with two speeds:
 * - **Attentive** (visitor on site or order in flight): re-check every `activeIntervalMs`
 * - **Deep idle** (no visitors, no orders): re-check every `idleIntervalMs`
 *
 * `tick()` (RPC) runs only when `isActive()` is true. Attentive mode does
 * not hit the chain — it just keeps the loop ready so a new order is picked
 * up within one active window.
 *
 * Health counters (issue #570): bounded counters and durations are kept per
 * wake reason (`initial`, `timer`, `wake`). A read-only snapshot is available
 * through `getSnapshot()`. The snapshot contains no visitor or order
 * identifiers. Time is injectable through `now` so durations are testable.
 */

import type { AdaptivePollSnapshot, WakeReason, WakeReasonStats } from './types.js';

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
  tick: () => Promise<void>;
  /** Injectable millisecond clock. Defaults to `Date.now`. */
  now?: () => number;
}

export interface AdaptivePollHandle {
  stop(): void;
  /** Run a check immediately (e.g. visitor ping or new order). */
  wake(): void;
  /** Read-only health snapshot. Mutating it does not change poll state. */
  getSnapshot(): AdaptivePollSnapshot;
}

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
    idleIntervalMs = 120_000,
    isActive,
    isAttentive = () => false,
    tick,
    now = () => Date.now(),
  } = options;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerReason: WakeReason | null = null;
  let generation = 0;
  let running = false;
  let pendingWake = false;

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

  const cancelTimer = (): boolean => {
    if (timer === null) return false;
    clearTimeout(timer);
    timer = null;
    timerReason = null;
    generation += 1;
    return true;
  };

  const schedule = (delayMs: number, reason: WakeReason) => {
    if (stopped) return;
    const myGeneration = ++generation;
    timerReason = reason;
    timer = setTimeout(() => {
      if (myGeneration !== generation || stopped) return;
      timer = null;
      timerReason = null;
      void run(reason);
    }, delayMs);
  };

  const run = async (reason: WakeReason): Promise<void> => {
    if (stopped || running) return;
    running = true;
    pendingWake = false;
    const bucket = byWakeReason[reason];
    bucket.runs += 1;
    lastWakeReason = reason;
    const startedAt = now();
    const active = isActive();
    const attentive = isAttentive();
    try {
      if (active) {
        bucket.ticks += 1;
        await tick();
      } else {
        bucket.skipped += 1;
      }
    } catch (err: any) {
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

      running = false;
      if (stopped) {
        timer = null;
        timerReason = null;
        return;
      }
      if (pendingWake) {
        pendingWake = false;
        schedule(0, 'wake');
      } else {
        schedule(active || attentive ? activeIntervalMs : idleIntervalMs, 'timer');
      }
    }
  };

  schedule(0, 'initial');
  console.log(
    `[${label}] adaptive poll — attentive ${activeIntervalMs / 1000}s / deep idle ${idleIntervalMs / 1000}s, RPC only when active`
  );

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      pendingWake = false;
      if (cancelTimer()) timerCancellations += 1;
    },
    wake() {
      if (stopped) return;
      wakeRequests += 1;
      if (running) {
        // Coalesce into one immediate follow-up run after the current tick.
        pendingWake = true;
        coalescedWakes += 1;
        return;
      }
      if (timer !== null && timerReason === 'wake') {
        // An immediate wake is already queued; do not reset anything.
        coalescedWakes += 1;
        return;
      }
      if (cancelTimer()) timerCancellations += 1;
      schedule(0, 'wake');
    },
    getSnapshot(): AdaptivePollSnapshot {
      const copy = (stats: WakeReasonStats): WakeReasonStats => ({ ...stats });
      return {
        label,
        stopped,
        running,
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
          initial: copy(byWakeReason.initial),
          timer: copy(byWakeReason.timer),
          wake: copy(byWakeReason.wake),
        },
      };
    },
  };
}
