import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  startAdaptivePoll,
  createVirtualScheduler,
  simulateAdaptivePoll,
  type PollTraceEvent,
  type VirtualScheduler
} from "../src/adaptive-poll.js";

const active = (value: boolean): PollTraceEvent => ({ timeMs: 0, type: "active", value });
const attentive = (timeMs: number, value: boolean): PollTraceEvent => ({ timeMs, type: "attentive", value });
const wake = (timeMs: number): PollTraceEvent => ({ timeMs, type: "wake" });

function trace(...events: PollTraceEvent[]): PollTraceEvent[] {
  return events.slice().sort((a, b) => a.timeMs - b.timeMs);
}

describe("createVirtualScheduler", () => {
  it("fires timers in deadline order and never runs backwards", () => {
    const scheduler = createVirtualScheduler(100);
    const fired: number[] = [];
    scheduler.setTimeout(() => fired.push(3), 50);
    scheduler.setTimeout(() => fired.push(1), 10);
    scheduler.setTimeout(() => fired.push(2), 30);

    scheduler.advanceTo(200);
    expect(fired).toEqual([1, 2, 3]);
    expect(scheduler.now()).toBe(200);

    // Time never runs backwards.
    scheduler.advanceTo(50);
    expect(scheduler.now()).toBe(200);

    // clearTimeout removes a pending timer.
    const late = scheduler.setTimeout(() => fired.push(9), 100);
    scheduler.clearTimeout(late);
    scheduler.advanceTo(400);
    expect(fired).toEqual([1, 2, 3]);
  });
});

describe("simulateAdaptivePoll — trace validation", () => {
  const scheduler = createVirtualScheduler();

  it("throws on an out-of-order timeline", async () => {
    await expect(
      simulateAdaptivePoll(
        { label: "t", activeIntervalMs: 1000, isActive: () => true, tick: async () => {}, scheduler },
        [wake(200), wake(100)] as PollTraceEvent[],
        { horizonMs: 1000 }
      )
    ).rejects.toThrow(/not ordered/);
  });

  it("caps the simulation horizon and ignores events beyond it", async () => {
    const ticks: number[] = [];
    const summary = await simulateAdaptivePoll(
      {
        label: "t",
        activeIntervalMs: 1000,
        idleIntervalMs: 60_000,
        isActive: () => true,
        tick: async () => {
          ticks.push(0);
        },
        scheduler
      },
      trace(
        { timeMs: 0, type: "active", value: true },
        { timeMs: 50, type: "wake" },
        { timeMs: 500, type: "wake" } // beyond horizon: ignored
      ),
      { horizonMs: 100 }
    );

    expect(summary.tickCount).toBe(2); // bootstrap at t=0, then the wake at t=50 pulls a run
    expect(summary.horizonMs).toBe(100);
    expect(summary.ticksAtMs).toEqual([0, 50]);
    expect(JSON.stringify(summary)).toContain(`"horizonMs":100`);
  });
});

describe("simulateAdaptivePoll — production decisions", () => {
  const scheduler = createVirtualScheduler();

  it("reports sustained idle time with no ticks", async () => {
    const summary = await simulateAdaptivePoll(
      {
        label: "idle",
        activeIntervalMs: 1000,
        idleIntervalMs: 300_000,
        isActive: () => false,
        tick: async () => {
          throw new Error("tick must not run while idle");
        },
        scheduler
      },
      trace(wake(10_000)), // nobody is around: the wake is logged but never served by a tick
      { horizonMs: 60_000 }
    );

    expect(summary.tickCount).toBe(0);
    expect(summary.ticksAtMs).toEqual([]);
    // A wake pulls an idle re-check forward even when nothing is active.
    expect(summary.idlePeriods).toBe(2);
    expect(summary.idleTotalMs).toBe(600_000);
    expect(summary.wakeCount).toBe(0);
    expect(summary.averageWakeLatencyMs).toBeNull();
  });

  it("covers a short active burst", async () => {
    const summary = await simulateAdaptivePoll(
      {
        label: "burst",
        activeIntervalMs: 1000,
        idleIntervalMs: 60_000,
        isActive: () => true,
        tick: async () => {},
        scheduler
      },
      trace(
        { timeMs: 0, type: "active", value: true },
        { timeMs: 100, type: "wake" },
        { timeMs: 500, type: "active", value: false }
      ),
      { horizonMs: 5_000 }
    );

    // Bootstrap tick at t=0, then the wake at t=100 pulls the next run to t=100,
    // after which the active cadence continues until the burst ends at t=500.
    expect(summary.tickCount).toBe(2);
    expect(summary.ticksAtMs).toEqual([0, 100]);
    expect(summary.wakeCount).toBe(1);
    expect(summary.wakeLatenciesMs).toEqual([0]);
    expect(summary.idlePeriods).toBe(1);
    expect(summary.idleTotalMs).toBe(60_000);
  });

  it("services repeated wakes during a simulated long tick deterministically", async () => {
    // A long tick advances the virtual clock by 4s while the tick runs.
    let lastTickStart = 0;
    const scheduler = createVirtualScheduler();
    const summary = await simulateAdaptivePoll(
      {
        label: "long-tick",
        activeIntervalMs: 1000,
        idleIntervalMs: 60_000,
        isActive: () => true,
        tick: async () => {
          lastTickStart = scheduler.now();
          scheduler.advanceTo(scheduler.now() + 4_000);
        },
        scheduler
      },
      trace(
        { timeMs: 0, type: "active", value: true },
        { timeMs: 500, type: "wake" },
        { timeMs: 1500, type: "wake" },
        { timeMs: 2500, type: "wake" }
      ),
      { horizonMs: 2_500 }
    );

    // Each wake pulls the next run forward to its instant with zero
    // latency. The long tick advances the virtual clock while it runs, so a
    // wake that lands mid-tick is served at the next run.
    expect(summary.tickCount).toBe(4);
    expect(summary.ticksAtMs).toEqual([0, 500, 1500, 2500]);
    expect(summary.wakeCount).toBe(3);
    expect(summary.wakeLatenciesMs).toEqual([0, 0, 0]);
    expect(summary.averageWakeLatencyMs).toBe(0);
    // The long tick advances the virtual clock independently of simulation
    // time: after four ticks the scheduler clock has moved by 4s per tick.
    expect(lastTickStart).toBe(12_000);
  });

  it("produces repeatable JSON output for two configurations", async () => {
    const sharedTrace = trace(
      { timeMs: 0, type: "active", value: true },
      { timeMs: 0, type: "wake" },
      { timeMs: 2_500, type: "active", value: false },
      { timeMs: 4_000, type: "wake" },
      { timeMs: 4_000, type: "active", value: true }
    );

    const run = async (activeIntervalMs: number, idleIntervalMs: number) => {
      const summary = await simulateAdaptivePoll(
        {
          label: "cfg",
          activeIntervalMs,
          idleIntervalMs,
          isActive: () => true,
          tick: async () => {},
          scheduler: createVirtualScheduler()
        },
        sharedTrace,
        { horizonMs: 12_000 }
      );
      return JSON.stringify(summary);
    };

    const configA = await run(1000, 60_000);
    const configB = await run(5000, 120_000);

    // Same configuration + same trace = byte-identical JSON, every time.
    expect(await run(1000, 60_000)).toBe(configA);
    expect(await run(5000, 120_000)).toBe(configB);

    // The two configurations exercise different polling decisions.
    const parsedA = JSON.parse(configA);
    const parsedB = JSON.parse(configB);
    expect(parsedA.tickCount).not.toBe(parsedB.tickCount);
    expect(parsedA.tickCount).toBe(12);
    expect(parsedA.ticksAtMs).toEqual([0, 1000, 2000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000]);
    expect(parsedA.wakeCount).toBe(2);
    expect(parsedA.wakeLatenciesMs).toEqual([0, 0]);
    expect(parsedA.averageWakeLatencyMs).toBe(0);
    expect(parsedA.idlePeriods).toBe(1);
    expect(parsedA.idleTotalMs).toBe(60_000);
    expect(parsedB.tickCount).toBe(3);
    expect(parsedB.ticksAtMs).toEqual([0, 4000, 9000]);
    expect(parsedB.wakeCount).toBe(2);
    expect(parsedB.wakeLatenciesMs).toEqual([0, 0]);
    // `active=false` at t=2500 is only a trace event; no run is scheduled
    // there (only wakes pull the schedule), so there are no idle periods.
    expect(parsedB.idlePeriods).toBe(0);
    expect(parsedB.idleTotalMs).toBe(0);
  });
});

describe("startAdaptivePoll (production path, real timers)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ticks only while active and wakes on demand", async () => {
    const ticks: number[] = [];
    let active = false;
    const handle = startAdaptivePoll({
      label: "ut",
      activeIntervalMs: 1000,
      idleIntervalMs: 60_000,
      isActive: () => active,
      tick: async () => {
        ticks.push(Date.now());
      }
    });

    await Promise.resolve();
    vi.advanceTimersByTime(0);
    await Promise.resolve();
    // Bootstrap run at t=0 while idle: no tick, deep idle re-check scheduled.
    expect(ticks).toEqual([]);
    expect(active).toBe(false);

    active = true;
    handle.wake();
    vi.advanceTimersByTime(0);
    await Promise.resolve();
    // Wake while active: immediate tick.
    expect(ticks).toHaveLength(1);

    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    expect(ticks).toHaveLength(2);

    active = false;
    vi.advanceTimersByTime(60_000);
    await Promise.resolve();
    // Idle again: no more ticks.
    expect(ticks).toHaveLength(2);

    handle.stop();
    vi.advanceTimersByTime(1_000_000);
    expect(ticks).toHaveLength(2);
  });
});
