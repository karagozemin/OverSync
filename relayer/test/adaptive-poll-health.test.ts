import { describe, it, expect, vi, afterEach } from 'vitest';
import { startAdaptivePoll } from '../src/adaptive-poll.js';
import {
  configureSitePresence,
  getSitePresenceSnapshot,
  hasRecentVisitor,
  markVisitorPresent,
  resetSitePresence
} from '../src/site-presence.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startAdaptivePoll — health snapshot', () => {
  it('backs off to idleIntervalMs when inactive and resumes activeIntervalMs when active', async () => {
    vi.useFakeTimers();
    let active = false;
    let clock = 0;
    const tick = vi.fn(async () => {});

    const poll = startAdaptivePoll({
      label: 'backoff',
      activeIntervalMs: 1_000,
      idleIntervalMs: 5_000,
      isActive: () => active,
      isAttentive: () => false,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getSnapshot().byWakeReason.initial).toMatchObject({
      runs: 1,
      ticks: 0,
      skipped: 1
    });
    expect(tick).not.toHaveBeenCalled();

    // Idle cadence is 5s: no run at 4.999s, one run at 5s (still idle).
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll.getSnapshot().byWakeReason.timer.runs).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll.getSnapshot().byWakeReason.timer).toMatchObject({ runs: 1, skipped: 1 });
    expect(tick).not.toHaveBeenCalled();

    // Turn active: the next timer run finally ticks, then uses 1s cadence.
    active = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(poll.getSnapshot().byWakeReason.timer).toMatchObject({ runs: 2, ticks: 1, skipped: 1 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(poll.getSnapshot().byWakeReason.timer.ticks).toBe(2);

    poll.stop();
  });

  it('keeps the attentive cadence while no order is active', async () => {
    vi.useFakeTimers();
    let clock = 0;
    let attentive = true;
    const tick = vi.fn(async () => {});

    const poll = startAdaptivePoll({
      label: 'attentive',
      activeIntervalMs: 1_000,
      idleIntervalMs: 10_000,
      isActive: () => false,
      isAttentive: () => attentive,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(poll.getSnapshot().byWakeReason.timer.runs).toBe(1);
    expect(tick).not.toHaveBeenCalled();

    attentive = false;
    await vi.advanceTimersByTimeAsync(1_000); // one more active-cadence run was queued
    await vi.advanceTimersByTimeAsync(9_999);
    expect(poll.getSnapshot().byWakeReason.timer.runs).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll.getSnapshot().byWakeReason.timer.runs).toBe(3);

    poll.stop();
  });

  it('measures tick durations with injectable time and groups them by wake reason', async () => {
    vi.useFakeTimers();
    let clock = 100;
    const tick = vi.fn(async () => {
      clock += 250;
    });

    const poll = startAdaptivePoll({
      label: 'durations',
      activeIntervalMs: 1_000,
      idleIntervalMs: 1_000,
      isActive: () => true,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    let snap = poll.getSnapshot();
    expect(snap.lastWakeReason).toBe('initial');
    expect(snap.lastTickAtMs).toBe(100);
    expect(snap.lastTickDurationMs).toBe(250);
    expect(snap.totalTickDurationMs).toBe(250);
    expect(snap.byWakeReason.initial).toMatchObject({
      runs: 1,
      ticks: 1,
      totalDurationMs: 250,
      maxDurationMs: 250,
      minDurationMs: 250
    });

    await vi.advanceTimersByTimeAsync(1_000);
    snap = poll.getSnapshot();
    expect(snap.lastWakeReason).toBe('timer');
    expect(snap.byWakeReason.timer).toMatchObject({
      runs: 1,
      ticks: 1,
      totalDurationMs: 250,
      minDurationMs: 250,
      maxDurationMs: 250
    });
    expect(snap.totalTickDurationMs).toBe(500);

    poll.stop();
  });

  it('coalesces rapid wakes during an in-flight tick into one follow-up run', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const gate = deferred();
    let calls = 0;
    const tick = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await gate.promise;
    });

    const poll = startAdaptivePoll({
      label: 'coalesce',
      activeIntervalMs: 1_000,
      idleIntervalMs: 10_000,
      isActive: () => true,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getSnapshot().running).toBe(true);

    poll.wake();
    poll.wake();
    poll.wake();

    let snap = poll.getSnapshot();
    expect(snap.wakeRequests).toBe(3);
    expect(snap.coalescedWakes).toBe(3);
    expect(snap.pendingWake).toBe(true);
    expect(snap.running).toBe(true);
    expect(snap.byWakeReason.wake.runs).toBe(0);

    clock += 40;
    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    snap = poll.getSnapshot();
    expect(snap.running).toBe(false);
    expect(snap.pendingWake).toBe(false);
    expect(snap.byWakeReason.initial).toMatchObject({ runs: 1, ticks: 1, totalDurationMs: 40 });

    // The pending wake ran exactly once as an immediate follow-up.
    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(poll.getSnapshot().byWakeReason.wake).toMatchObject({ runs: 1, ticks: 1 });

    poll.stop();
  });

  it('cancels the pending timer on wake and coalesces repeated wake calls', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const tick = vi.fn(async () => {});

    const poll = startAdaptivePoll({
      label: 'cancel',
      activeIntervalMs: 5_000,
      idleIntervalMs: 5_000,
      isActive: () => true,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);

    // Timer runs at 5s. Wake at 1s cancels it and schedules an immediate run.
    await vi.advanceTimersByTimeAsync(1_000);
    poll.wake();
    poll.wake();

    let snap = poll.getSnapshot();
    expect(snap.wakeRequests).toBe(2);
    expect(snap.timerCancellations).toBe(1);
    expect(snap.coalescedWakes).toBe(1);

    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(2);
    snap = poll.getSnapshot();
    expect(snap.byWakeReason.wake.runs).toBe(1);
    expect(snap.byWakeReason.timer.runs).toBe(0);

    // The cancelled 5s timer (from t=0) must never fire: at t=5s no new run.
    await vi.advanceTimersByTimeAsync(3_999);
    expect(tick).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);
    // The follow-up run at t=1s scheduled the next timer 5s later (t=6s).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tick).toHaveBeenCalledTimes(3);
    expect(poll.getSnapshot().byWakeReason.timer.runs).toBe(1);

    poll.stop();
  });

  it('stop cancels the timer and ignores later wakes and in-flight completion', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const gate = deferred();
    const tick = vi.fn(async () => {
      await gate.promise;
    });

    const poll = startAdaptivePoll({
      label: 'stop',
      activeIntervalMs: 1_000,
      idleIntervalMs: 1_000,
      isActive: () => true,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getSnapshot().running).toBe(true);

    poll.stop();
    poll.wake();
    let snap = poll.getSnapshot();
    expect(snap.stopped).toBe(true);
    expect(snap.wakeRequests).toBe(0);
    expect(snap.timerCancellations).toBe(0);

    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);

    snap = poll.getSnapshot();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(snap.byWakeReason.initial.runs).toBe(1);
    expect(snap.byWakeReason.timer.runs).toBe(0);
    expect(snap.byWakeReason.wake.runs).toBe(0);

    // Stopping again is a no-op.
    poll.stop();
    expect(poll.getSnapshot().timerCancellations).toBe(0);
  });

  it('counts tick errors without stopping the loop', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let clock = 0;
    let fail = true;
    const tick = vi.fn(async () => {
      if (fail) throw new Error('rpc down');
    });

    const poll = startAdaptivePoll({
      label: 'errors',
      activeIntervalMs: 1_000,
      idleIntervalMs: 1_000,
      isActive: () => true,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getSnapshot().byWakeReason.initial).toMatchObject({
      runs: 1,
      ticks: 1,
      errors: 1
    });

    fail = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(poll.getSnapshot().byWakeReason.timer).toMatchObject({
      runs: 1,
      ticks: 1,
      errors: 0
    });

    poll.stop();
  });

  it('keeps memory bounded and returns a read-only snapshot', async () => {
    vi.useFakeTimers();
    let clock = 0;
    const tick = vi.fn(async () => {});

    const poll = startAdaptivePoll({
      label: 'bounded',
      activeIntervalMs: 1_000,
      idleIntervalMs: 1_000,
      isActive: () => true,
      tick,
      now: () => clock
    });

    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 2_000; i += 1) {
      poll.wake();
    }
    await vi.advanceTimersByTimeAsync(0);

    const snap = poll.getSnapshot();
    expect(Object.keys(snap).sort()).toEqual(
      [
        'activeIntervalMs',
        'byWakeReason',
        'coalescedWakes',
        'idleIntervalMs',
        'label',
        'lastTickAtMs',
        'lastTickDurationMs',
        'lastWakeReason',
        'pendingWake',
        'running',
        'stopped',
        'timerCancellations',
        'totalTickDurationMs',
        'wakeRequests'
      ].sort()
    );
    expect(Object.keys(snap.byWakeReason).sort()).toEqual(['initial', 'timer', 'wake']);
    expect(snap.wakeRequests).toBe(2_000);
    // The first wake cancelled the pending timer; the other 1,999 coalesced.
    expect(snap.timerCancellations).toBe(1);
    expect(snap.coalescedWakes).toBe(1_999);

    // Mutating the snapshot must not change internal state.
    snap.byWakeReason.timer.runs = 999;
    snap.wakeRequests = 0;
    const fresh = poll.getSnapshot();
    expect(fresh.byWakeReason.timer.runs).not.toBe(999);
    expect(fresh.wakeRequests).toBe(2_000);

    poll.stop();
  });
});

describe('site-presence snapshot', () => {
  it('uses an injectable clock and reports presence without identifiers', () => {
    resetSitePresence();
    let clock = 10_000;
    configureSitePresence(1_000, { now: () => clock });

    expect(getSitePresenceSnapshot()).toEqual({
      hasRecentVisitor: false,
      lastVisitorAtMs: 0,
      ttlMs: 1_000,
      visitorPresent: false
    });

    markVisitorPresent();
    expect(hasRecentVisitor()).toBe(true);
    expect(getSitePresenceSnapshot()).toEqual({
      hasRecentVisitor: true,
      lastVisitorAtMs: 10_000,
      ttlMs: 1_000,
      visitorPresent: true
    });

    // Inside the TTL.
    clock = 10_999;
    expect(hasRecentVisitor()).toBe(true);
    // At the TTL boundary the visitor is considered gone.
    clock = 11_000;
    expect(hasRecentVisitor()).toBe(false);
    expect(getSitePresenceSnapshot()).toMatchObject({
      hasRecentVisitor: false,
      visitorPresent: false,
      lastVisitorAtMs: 10_000
    });
    expect(Object.keys(getSitePresenceSnapshot()).sort()).toEqual([
      'hasRecentVisitor',
      'lastVisitorAtMs',
      'ttlMs',
      'visitorPresent'
    ]);

    resetSitePresence();
  });

  it('restores the default clock and TTL on reset', () => {
    resetSitePresence();
    configureSitePresence(50, { now: () => 1 });
    markVisitorPresent();
    resetSitePresence();

    const snap = getSitePresenceSnapshot();
    expect(snap.ttlMs).toBe(5 * 60_000);
    expect(snap.lastVisitorAtMs).toBe(0);
    expect(snap.hasRecentVisitor).toBe(false);
  });
});
