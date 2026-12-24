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
  /** Injectable millisecond clock for the health counters. Defaults to `Date.now`. */
  now?: () => number;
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
    failureBackoffMs = activeIntervalMs,
    maxBackoffMs = Math.max(60_000, activeIntervalMs, idleIntervalMs),
    tick,
    now = () => Date.now(),
  } = options;

  const initialBackoffMs = Math.max(1, failureBackoffMs);
  const backoffCapMs = Math.max(initialBackoffMs, maxBackoffMs);

  let state: AdaptivePollState = 'scheduled';
  let timer: ReturnType<typeof setTimeout> | null = null;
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
    if (!timer) return false;
    clearTimeout(timer);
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
    timer = setTimeout(() => {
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
          backoffUntil = Date.now() + delay;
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
      if (timer && timerReason === 'wake') {
        // A wake is already queued (immediately, or behind the failure delay).
        coalescedWakes += 1;
        return;
      }
      if (clearTimer()) timerCancellations += 1;
      // While backing off, a wake respects the remaining failure delay.
      if (consecutiveFailures > 0) {
        schedule(Math.max(0, backoffUntil - Date.now()), 'wake');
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
