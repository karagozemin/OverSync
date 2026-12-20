/** Tell the relayer someone opened the app so chain pollers stay attentive. */
export function pingBackendWake(): void {
  const apiBase = import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
  fetch(`${apiBase}/api/health`, { method: 'GET', keepalive: true }).catch(() => {
    // Best-effort — site works without it; order creation also wakes pollers.
  });
}

/**
 * Re-check coordinator health after an explicit user retry.
 * Never creates an order and never touches wallet APIs.
 */
export async function wakeBackend(): Promise<void> {
  const apiBase = import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
  try {
    await fetch(`${apiBase}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      keepalive: true,
    });
  } catch {
    // Health status is refreshed by the caller; this wake is best-effort.
  }
}
