import { useEffect, useState } from 'react';

export function useOrder(orderId: string): {
  order: { status: string } | null;
  error: Error | null;
} {
  const [order, setOrder] = useState<{ status: string } | null>(null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!orderId) return;
    let cancelled = false;
    const base = import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
    fetch(`${base}/api/orders/${encodeURIComponent(orderId)}`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`Order request failed: ${response.status}`);
        const body = await response.json() as { order?: { status: string } };
        if (!cancelled) setOrder(body.order ?? null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err : new Error(String(err)));
      });
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  return { order, error };
}
