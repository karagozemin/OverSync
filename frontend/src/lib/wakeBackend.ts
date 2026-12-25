function wakeUrl(): string {
  const apiBase = import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
  return `${apiBase}/api/wake`;
}

/**
 * Tell the relayer someone opened the app so chain pollers stay attentive.
 * Resolves once the wake request settles; it never touches an order route.
 */
export async function wakeBackend(): Promise<void> {
  await fetch(wakeUrl(), { method: 'GET', keepalive: true });
}

/** Best-effort wake that never rejects. */
export function pingBackendWake(): void {
  void wakeBackend().catch(() => {
    // Best-effort — site works without it; order creation also wakes pollers.
  });
}

export async function wakeBackend(): Promise<void> {
  pingBackendWake();
}
