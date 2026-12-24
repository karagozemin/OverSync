import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBackendStatus } from './useBackendStatus';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function okResponse(body: unknown = { status: 'ok' }): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

function errorResponse(status = 503): Response {
  return {
    ok: false,
    status,
    json: async () => ({}),
  } as Response;
}

interface FetchCall {
  url: string;
  signal: AbortSignal;
  resolve: (response: Response) => void;
}

function installFetch() {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const pending = deferred<Response>();
    const signal = init?.signal as AbortSignal | undefined;
    signal?.addEventListener('abort', () => {
      pending.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
    calls.push({ url: String(input), signal: signal as AbortSignal, resolve: pending.resolve });
    return pending.promise;
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

async function resolveCall(call: FetchCall, response: Response): Promise<void> {
  await act(async () => {
    call.resolve(response);
    await Promise.resolve();
    await Promise.resolve();
  });
}

const FAST_THRESHOLDS = {
  slowResponseMs: 2_500,
  failureThreshold: 2,
  recoveryThreshold: 2,
  probeCooldownMs: 0,
};

describe('useBackendStatus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('flaps between reachable, degraded, outage, and recovery with hysteresis', async () => {
    const { calls } = installFetch();
    const { result } = renderHook(() =>
      useBackendStatus('testnet', { pollIntervalMs: 1_000, thresholds: FAST_THRESHOLDS }),
    );

    expect(calls).toHaveLength(1);
    expect(result.current.status).toBe('checking');
    expect(result.current.isLoading).toBe(true);

    await resolveCall(calls[0], okResponse());
    expect(result.current.status).toBe('reachable');
    expect(result.current.isReady).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    await resolveCall(calls[1], errorResponse());
    expect(result.current.status).toBe('degraded');
    expect(result.current.readiness).toBe('ready');

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    await resolveCall(calls[2], errorResponse());
    expect(result.current.status).toBe('unavailable');
    expect(result.current.readiness).toBe('down');

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    await resolveCall(calls[3], okResponse());
    expect(result.current.status).toBe('unavailable');
    expect(result.current.consecutiveSuccesses).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    await resolveCall(calls[4], okResponse());
    expect(result.current.status).toBe('reachable');
    expect(result.current.consecutiveSuccesses).toBe(2);
  });

  it('marks the browser offline immediately and re-probes when it comes back', async () => {
    const { calls } = installFetch();
    const { result } = renderHook(() =>
      useBackendStatus('testnet', { pollIntervalMs: 1_000, thresholds: FAST_THRESHOLDS }),
    );

    await resolveCall(calls[0], okResponse());
    expect(result.current.status).toBe('reachable');

    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(result.current.status).toBe('unavailable');
    expect(result.current.readiness).toBe('down');
    expect(result.current.probeFeedback).toMatch(/offline/i);

    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(calls).toHaveLength(2);

    await resolveCall(calls[1], okResponse());
    expect(result.current.status).toBe('unavailable');

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    await resolveCall(calls[2], okResponse());
    expect(result.current.status).toBe('reachable');
  });

  it('cancels an in-flight probe when the network changes', async () => {
    const { calls } = installFetch();
    renderHook(() => useBackendStatus('testnet', { pollIntervalMs: 1_000, thresholds: FAST_THRESHOLDS }));

    expect(calls[0].signal.aborted).toBe(false);
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });

    expect(calls[0].signal.aborted).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('cancels a superseded probe and ignores its late response', async () => {
    const { calls } = installFetch();
    const { result } = renderHook(() =>
      useBackendStatus('testnet', { pollIntervalMs: 1_000, thresholds: FAST_THRESHOLDS }),
    );

    await resolveCall(calls[0], okResponse());
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(calls).toHaveLength(2);

    act(() => {
      void result.current.probe();
    });
    expect(calls).toHaveLength(3);
    expect(calls[1].signal.aborted).toBe(true);

    await resolveCall(calls[2], okResponse());
    expect(result.current.status).toBe('reachable');

    await resolveCall(calls[1], errorResponse());
    expect(result.current.status).toBe('reachable');
    expect(result.current.consecutiveFailures).toBe(0);
  });

  it('enforces the manual probe cooldown with accessible feedback', async () => {
    const { calls } = installFetch();
    const { result } = renderHook(() =>
      useBackendStatus('testnet', {
        pollIntervalMs: 60_000,
        thresholds: { ...FAST_THRESHOLDS, probeCooldownMs: 5_000 },
      }),
    );

    await resolveCall(calls[0], okResponse());
    expect(result.current.probeCooldownRemainingMs).toBeGreaterThan(0);

    act(() => {
      void result.current.probe();
    });
    expect(calls).toHaveLength(1);
    expect(result.current.probeFeedback).toMatch(/Please wait 5s/);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(result.current.probeCooldownRemainingMs).toBe(0);

    act(() => {
      void result.current.probe();
    });
    expect(calls).toHaveLength(2);
  });

  it('reports slow responses separately from outages', async () => {
    let nowMs = 1_000;
    const clock = () => nowMs;
    const { calls } = installFetch();
    const { result } = renderHook(() =>
      useBackendStatus('testnet', {
        pollIntervalMs: 60_000,
        now: clock,
        thresholds: { ...FAST_THRESHOLDS, slowResponseMs: 1_000 },
      }),
    );

    nowMs = 3_000;
    await resolveCall(calls[0], okResponse());

    expect(result.current.status).toBe('slow');
    expect(result.current.readiness).toBe('ready');
    expect(result.current.isReady).toBe(true);
  });

  it('shows observation age that keeps moving without new probes', async () => {
    const { calls } = installFetch();
    const { result } = renderHook(() =>
      useBackendStatus('testnet', { pollIntervalMs: 60_000, thresholds: FAST_THRESHOLDS }),
    );

    await resolveCall(calls[0], okResponse());
    expect(result.current.observationAgeMs).toBe(0);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(result.current.observationAgeMs).toBe(5_000);
    expect(calls).toHaveLength(1);
  });

  it('turns a timed-out probe into a failure and clears the timer', async () => {
    const { calls } = installFetch();
    const { result } = renderHook(() =>
      useBackendStatus('testnet', { pollIntervalMs: 60_000, requestTimeoutMs: 2_000, thresholds: FAST_THRESHOLDS }),
    );

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls[0].signal.aborted).toBe(true);
    expect(result.current.status).toBe('degraded');
    expect(result.current.message).toBe('Connection timed out');
  });

  it('only probes the health endpoint, never an order or transfer route', async () => {
    const { calls } = installFetch();
    renderHook(() => useBackendStatus('testnet', { pollIntervalMs: 1_000, thresholds: FAST_THRESHOLDS }));

    expect(calls[0].url.endsWith('/health')).toBe(true);
    expect(calls.some((call) => /\/orders?(\/|$|\?)/i.test(call.url))).toBe(false);
  });

  it('clears polling and aborts in-flight work on unmount', async () => {
    const { calls } = installFetch();
    const { unmount } = renderHook(() =>
      useBackendStatus('testnet', { pollIntervalMs: 1_000, thresholds: FAST_THRESHOLDS }),
    );

    unmount();

    expect(calls[0].signal.aborted).toBe(true);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(calls).toHaveLength(1);
  });
});
