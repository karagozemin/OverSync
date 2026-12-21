import { afterEach, describe, expect, it, vi } from 'vitest';
import { pingBackendWake, wakeBackend } from './wakeBackend';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('wakeBackend', () => {
  it('only calls the health endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({} as Response);
    vi.stubGlobal('fetch', fetchMock);

    await wakeBackend();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/health$/);
    expect(String(url)).not.toMatch(/\/orders?(\/|$|\?)/i);
    expect(init).toMatchObject({ method: 'GET', keepalive: true });
  });

  it('keeps the best-effort wake non-throwing', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);

    expect(() => pingBackendWake()).not.toThrow();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
