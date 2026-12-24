import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MAX_CHECK_HISTORY } from './backendDiagnostics';
import { useBackendStatus } from './useBackendStatus';

const T0 = new Date('2026-12-21T10:00:00.000Z');

type Net = 'testnet' | 'mainnet';

// Every check counts at once here; the timed model is covered in
// useBackendStatus.health.test.ts.
const IMMEDIATE = { thresholds: { failureThreshold: 1, recoveryThreshold: 1, probeCooldownMs: 0 } };

function healthy(): Response {
  return { ok: true, status: 200, json: async () => ({ status: 'ok' }) } as unknown as Response;
}

function httpError(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A fetch that never answers and rejects the way a browser does when aborted. */
function hangingFetch(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    });
  });
}

const fetchMock = vi.fn();

const flush = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });

/** Start a manual retry and let its promises settle. */
const retry = (result: { current: { retry: () => void } }) =>
  act(async () => {
    result.current.retry();
    await vi.advanceTimersByTimeAsync(0);
  });

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function mount(initial: Net = 'testnet') {
  return renderHook(({ network }: { network: Net }) => useBackendStatus(network, IMMEDIATE), {
    initialProps: { network: initial },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(T0);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('recording checks', () => {
  test('records the outcome, observation time and active network', async () => {
    fetchMock.mockResolvedValue(healthy());
    const { result } = mount('testnet');
    await flush();

    expect(result.current.status).toBe('reachable');
    expect(result.current.network).toBe('testnet');
    expect(result.current.history).toEqual([
      { observedAt: T0.getTime(), network: 'testnet', outcome: 'reachable', reason: 'ok' },
    ]);
    expect(result.current.lastChecked?.getTime()).toBe(T0.getTime());
  });

  test('keeps only the last few checks, newest first', async () => {
    fetchMock.mockResolvedValue(healthy());
    const { result } = mount();
    await flush();

    for (let i = 1; i <= MAX_CHECK_HISTORY + 2; i += 1) {
      vi.setSystemTime(T0.getTime() + i * 1000);
      await retry(result);
    }

    const times = result.current.history.map((entry) => entry.observedAt);
    expect(times).toHaveLength(MAX_CHECK_HISTORY);
    expect(times[0]).toBe(T0.getTime() + (MAX_CHECK_HISTORY + 2) * 1000);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times).not.toContain(T0.getTime());
  });

  test('keeps polling and adds each poll to the history', async () => {
    fetchMock.mockResolvedValue(healthy());
    const { result } = mount();
    await flush();

    await advance(60_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.history).toHaveLength(2);
  });

  test('classifies HTTP errors and bad bodies without keeping the status or body', async () => {
    fetchMock.mockResolvedValueOnce(httpError(503));
    const { result } = mount();
    await flush();
    expect(result.current.history[0]).toMatchObject({ outcome: 'unavailable', reason: 'http-5xx' });

    fetchMock.mockResolvedValueOnce(httpError(404));
    await retry(result);
    expect(result.current.history[0]).toMatchObject({ outcome: 'unavailable', reason: 'http-4xx' });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'down', detail: 'db password is hunter2' }),
    });
    await retry(result);
    expect(result.current.history[0]).toMatchObject({ outcome: 'degraded', reason: 'unexpected-body' });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    });
    await retry(result);
    expect(result.current.history[0]).toMatchObject({ outcome: 'degraded', reason: 'unexpected-body' });

    const stored = JSON.stringify(result.current.history);
    expect(stored).not.toMatch(/hunter2|503|404|Unexpected token/);
  });

  test('stores no URL, address or raw error text from a failed request', async () => {
    fetchMock.mockRejectedValue(
      new Error(
        'connect ECONNREFUSED https://coordinator.internal/health GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW 0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      ),
    );
    const { result } = mount();
    await flush();

    expect(result.current.history).toEqual([
      { observedAt: T0.getTime(), network: 'testnet', outcome: 'unavailable', reason: 'unreachable' },
    ]);
    expect(JSON.stringify(result.current.history)).not.toMatch(
      /coordinator\.internal|ECONNREFUSED|GABCDEFG|0xdead|https?:/,
    );
  });
});

describe('timeout and recovery', () => {
  test('a timeout is recorded, and the next successful retry is recorded after it', async () => {
    fetchMock.mockImplementationOnce(hangingFetch);
    const { result } = mount();
    await flush();
    expect(result.current.status).toBe('checking');

    await advance(5_000);

    expect(result.current.status).toBe('unavailable');
    expect(result.current.errorMessage).toBe('Connection timed out');
    expect(result.current.history).toMatchObject([{ outcome: 'unavailable', reason: 'timeout' }]);

    vi.setSystemTime(T0.getTime() + 20_000);
    fetchMock.mockResolvedValueOnce(healthy());
    await retry(result);

    expect(result.current.status).toBe('reachable');
    expect(result.current.errorMessage).toBeNull();
    expect(result.current.history.map((entry) => `${entry.outcome}/${entry.reason}`)).toEqual([
      'reachable/ok',
      'unavailable/timeout',
    ]);
  });
});

describe('network changes', () => {
  test('switching network clears the history and records the new network', async () => {
    fetchMock.mockResolvedValue(healthy());
    const { result, rerender } = mount('testnet');
    await flush();
    await retry(result);
    expect(result.current.history).toHaveLength(2);

    rerender({ network: 'mainnet' });
    // Immediately after the switch nothing from testnet is visible.
    expect(result.current.network).toBe('mainnet');
    expect(result.current.history).toEqual([]);
    await flush();

    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0].network).toBe('mainnet');
  });

  test('a retry still in flight when the network switches cannot enter the new history', async () => {
    const first = deferred<Response>();
    fetchMock.mockResolvedValueOnce(healthy()); // initial check, testnet
    const { result, rerender } = mount('testnet');
    await flush();

    fetchMock.mockReturnValueOnce(first.promise); // the retry that will be overtaken
    await retry(result);
    const retrySignal = (fetchMock.mock.calls[1][1] as RequestInit).signal as AbortSignal;

    fetchMock.mockResolvedValueOnce(httpError(500)); // first check on mainnet
    rerender({ network: 'mainnet' });
    await flush();
    expect(retrySignal.aborted).toBe(true);
    expect(result.current.history).toMatchObject([{ network: 'mainnet', reason: 'http-5xx' }]);

    // The old retry now succeeds. It must not show up, or change the status.
    await act(async () => {
      first.resolve(healthy());
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.status).toBe('unavailable');
    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toMatchObject({ network: 'mainnet', outcome: 'unavailable' });
  });

  test('a late failure from the previous network is ignored too', async () => {
    const late = deferred<Response>();
    fetchMock.mockReturnValueOnce(late.promise);
    const { result, rerender } = mount('testnet');
    await flush();

    fetchMock.mockResolvedValueOnce(healthy());
    rerender({ network: 'mainnet' });
    await flush();

    await act(async () => {
      late.reject(new Error('socket hang up'));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.status).toBe('reachable');
    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0].network).toBe('mainnet');
  });

  test('a timeout that was started on the previous network does not fire into the new one', async () => {
    fetchMock.mockImplementationOnce(hangingFetch);
    const { result, rerender } = mount('testnet');
    await flush();

    fetchMock.mockResolvedValueOnce(healthy());
    rerender({ network: 'mainnet' });
    await flush();

    await advance(10_000);

    expect(result.current.history.map((entry) => entry.reason)).toEqual(['ok']);
  });

  test('switching away and straight back before any new check finishes does not bring old entries back', async () => {
    fetchMock.mockResolvedValue(healthy());
    const { result, rerender } = mount('testnet');
    await flush();
    await retry(result);
    expect(result.current.history).toHaveLength(2);

    // Neither switch lets its check finish before the next one.
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    rerender({ network: 'mainnet' });
    rerender({ network: 'testnet' });

    expect(result.current.network).toBe('testnet');
    expect(result.current.history).toEqual([]);

    fetchMock.mockResolvedValue(healthy());
    await retry(result);
    expect(result.current.history).toHaveLength(1);
  });

  test('switching back starts from an empty history again', async () => {
    fetchMock.mockResolvedValue(healthy());
    const { result, rerender } = mount('testnet');
    await flush();
    rerender({ network: 'mainnet' });
    await flush();
    rerender({ network: 'testnet' });
    expect(result.current.history).toEqual([]);
    await flush();
    expect(result.current.history).toHaveLength(1);
  });
});

describe('overlapping checks', () => {
  test('an older check that finishes after a newer one is ignored', async () => {
    const older = deferred<Response>();
    fetchMock.mockReturnValueOnce(older.promise);
    const { result } = mount();
    await flush();

    fetchMock.mockResolvedValueOnce(healthy());
    await retry(result);
    expect(result.current.status).toBe('reachable');

    await act(async () => {
      older.resolve(httpError(500));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.status).toBe('reachable');
    expect(result.current.history).toHaveLength(1);
  });

  test('a check that finishes after unmount is dropped quietly', async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);
    const { result, unmount } = mount();
    await flush();
    unmount();

    await act(async () => {
      pending.resolve(healthy());
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.history).toEqual([]);
  });
});
