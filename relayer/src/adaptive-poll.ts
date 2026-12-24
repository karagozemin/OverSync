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
 */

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
}

export interface AdaptivePollHandle {
  stop(): void;
  /** Run a check immediately (e.g. visitor ping or new order). */
  wake(): void;
  /** Current loop state (useful for observability and tests). */
  getState(): AdaptivePollState;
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
  } = options;

  const initialBackoffMs = Math.max(1, failureBackoffMs);
  const backoffCapMs = Math.max(initialBackoffMs, maxBackoffMs);

  let state: AdaptivePollState = 'scheduled';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingWake = false;
  let consecutiveFailures = 0;
  let backoffUntil = 0;

  const getState = (): AdaptivePollState => state;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (delayMs: number) => {
    if (state === 'stopped') return;
    // Invariant: at most one timer is active at any time.
    clearTimer();
    state = 'scheduled';
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, Math.max(0, delayMs));
  };

  const nextFailureDelay = () => {
    const exponent = Math.min(consecutiveFailures - 1, 30);
    return Math.min(initialBackoffMs * 2 ** exponent, backoffCapMs);
  };

  const run = async () => {
    if (state !== 'scheduled') return;
    clearTimer();
    state = 'running';

    let active = false;
    let attentive = false;
    let failed = false;

    try {
      // Active-work check before any RPC.
      active = isActive();
      attentive = isAttentive();
      if (active) {
        await tick();
      }
    } catch (err: any) {
      failed = true;
      console.warn(`[${label}] poll tick failed:`, err?.shortMessage ?? err?.message ?? err);
    } finally {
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
          schedule(delay);
        } else {
          consecutiveFailures = 0;
          backoffUntil = 0;
          if (hadPendingWake) {
            // Follow-up check for the coalesced wake, without waiting a full interval.
            schedule(0);
          } else {
            schedule(active || attentive ? activeIntervalMs : idleIntervalMs);
          }
        }
      }
    }
  };

  schedule(0);
  console.log(
    `[${label}] adaptive poll — attentive ${activeIntervalMs / 1000}s / deep idle ${idleIntervalMs / 1000}s, RPC only when active`
  );

  return {
    stop() {
      state = 'stopped';
      pendingWake = false;
      clearTimer();
    },
    wake() {
      if (state === 'stopped') return;
      if (state === 'running') {
        // Coalesce wake calls during an active tick into one pending check.
        pendingWake = true;
        return;
      }
      // While backing off, a wake respects the remaining failure delay.
      if (consecutiveFailures > 0) {
        schedule(Math.max(0, backoffUntil - Date.now()));
        return;
      }
      schedule(0);
    },
    getState,
  };
}
