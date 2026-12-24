import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { startAdaptivePoll, type AdaptivePollHandle } from "../src/adaptive-poll.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  await vi.advanceTimersByTimeAsync(0);
};

describe("startAdaptivePoll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const makePoll = (over: Partial<Parameters<typeof startAdaptivePoll>[0]> = {}) => {
    const isActive = vi.fn(() => true);
    const isAttentive = vi.fn(() => false);
    const tick = vi.fn(async () => {});
    const handle: AdaptivePollHandle = startAdaptivePoll({
      label: "test",
      activeIntervalMs: 1000,
      idleIntervalMs: 5000,
      failureBackoffMs: 100,
      maxBackoffMs: 400,
      isActive,
      isAttentive,
      tick,
      ...over,
    });
    return { handle, isActive, isAttentive, tick };
  };

  it("coalesces a burst of wakes during a slow tick into one follow-up check", async () => {
    const first = deferred();
    const tick = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(undefined);
    const { handle } = makePoll({ tick });

    // Initial timer fires and starts the first tick (still pending).
    await flush();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(handle.getState()).toBe("running");

    handle.wake();
    handle.wake();
    handle.wake();

    // No concurrent tick and no timer while the tick is running.
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    first.resolve();
    await flush();

    // Exactly one follow-up check runs immediately.
    expect(tick).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    expect(handle.getState()).toBe("scheduled");

    // No extra follow-up remains after the coalesced check.
    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(2);

    handle.stop();
  });

  it("uses capped exponential backoff on repeated failures and resets after recovery", async () => {
    const tick = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("fail 1"))
      .mockRejectedValueOnce(new Error("fail 2"))
      .mockRejectedValueOnce(new Error("fail 3"))
      .mockRejectedValueOnce(new Error("fail 4"))
      .mockResolvedValue(undefined);
    const { handle } = makePoll({ tick });

    await flush(); // failure 1
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // Backoff 100ms.
    await vi.advanceTimersByTimeAsync(99);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);

    // Backoff 200ms.
    await vi.advanceTimersByTimeAsync(199);
    expect(tick).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(3);

    // Backoff 400ms (cap).
    await vi.advanceTimersByTimeAsync(400);
    expect(tick).toHaveBeenCalledTimes(4);

    // Still capped at 400ms.
    await vi.advanceTimersByTimeAsync(399);
    expect(tick).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(5);

    // Recovery resets to the normal active interval (1000ms).
    await vi.advanceTimersByTimeAsync(999);
    expect(tick).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(1);

    handle.stop();
  });

  it("delays a pending wake by the failure backoff instead of retrying tightly", async () => {
    const failing = deferred();
    const tick = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => failing.promise)
      .mockResolvedValue(undefined);
    const { handle } = makePoll({ tick });

    await flush();
    expect(tick).toHaveBeenCalledTimes(1);

    // Wake during the failing tick becomes one pending follow-up.
    handle.wake();
    handle.wake();
    failing.reject(new Error("rpc down"));
    await flush();

    // Retry waits the 100ms backoff rather than firing immediately.
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);

    handle.stop();
  });

  it("keeps at most one timer when wake is called repeatedly while scheduled", async () => {
    const { handle, tick } = makePoll();

    await flush();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // Wake calls while scheduled for the normal interval only replace the timer.
    handle.wake();
    handle.wake();
    handle.wake();
    expect(vi.getTimerCount()).toBe(1);

    await flush();
    expect(tick).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    handle.stop();
  });

  it("preserves idle and attentive cadence and checks active work before RPC", async () => {
    const isActive = vi.fn(() => false);
    const isAttentive = vi.fn(() => false);
    const tick = vi.fn(async () => {});
    const { handle } = makePoll({ isActive, isAttentive, tick });

    await flush();
    // Inactive: no RPC, uses idle interval.
    expect(isActive).toHaveBeenCalled();
    expect(tick).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4999);
    expect(isActive).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(isActive).toHaveBeenCalledTimes(2);
    expect(tick).not.toHaveBeenCalled();

    // Attentive (but still inactive): attentive interval, still no RPC.
    isAttentive.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(isActive).toHaveBeenCalledTimes(3);
    expect(tick).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(999);
    expect(isActive).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(isActive).toHaveBeenCalledTimes(4);

    // Active: tick runs and active interval is used.
    isActive.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(2);

    handle.stop();
  });

  it("stop during a tick clears timers and suppresses rescheduling after late completion", async () => {
    const pending = deferred();
    const tick = vi.fn<() => Promise<void>>().mockImplementationOnce(() => pending.promise);
    const { handle } = makePoll({ tick });

    await flush();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(handle.getState()).toBe("running");

    handle.wake();
    handle.stop();
    expect(handle.getState()).toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);

    // Late completion must not schedule another check.
    pending.resolve();
    await flush();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(handle.getState()).toBe("stopped");

    // Wakes after stop are ignored.
    handle.wake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop clears a pending timer while scheduled", async () => {
    const { handle, tick } = makePoll();

    await flush();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    handle.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tick).toHaveBeenCalledTimes(1);
  });
});
