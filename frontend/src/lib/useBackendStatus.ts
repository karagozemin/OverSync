import { useCallback, useEffect, useRef, useState } from 'react';

export type BackendStatusKind = 'checking' | 'reachable' | 'unavailable' | 'degraded';

export interface BackendStatusState {
  status: BackendStatusKind;
  lastChecked: Date | null;
  errorMessage: string | null;
  retry: () => void;
  isOnline: boolean;
  isBackendAvailable: boolean;
  reconnectCount: number;
  markBackendAvailable: () => void;
  markBackendUnavailable: () => void;
}

interface BackendStatusOptions {
  checkHealth?: boolean;
}

const POLL_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 5_000;

function getApiBase(): string {
  return import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
}

export function useBackendStatus({ checkHealth = false }: BackendStatusOptions = {}): BackendStatusState {
  const [isOnline, setIsOnline] = useState(
    () => typeof navigator === 'undefined' || navigator.onLine,
  );
  const [isBackendAvailable, setIsBackendAvailable] = useState(true);
  const [reconnectCount, setReconnectCount] = useState(0);
  const [status, setStatus] = useState<BackendStatusKind>('checking');
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);

  const markBackendAvailable = useCallback(() => {
    setIsBackendAvailable(true);
    setStatus('reachable');
    setLastChecked(new Date());
    setErrorMessage(null);
  }, []);

  const markBackendUnavailable = useCallback(() => {
    setIsBackendAvailable(false);
    setStatus('unavailable');
    setLastChecked(new Date());
    setErrorMessage('Cannot reach coordinator');
  }, []);

  const check = useCallback(async () => {
    if (!checkHealth) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestIdRef.current;
    const timerId = window.setTimeout(() => controller.abort(), TIMEOUT_MS);
    setStatus('checking');

    try {
      const response = await fetch(`${getApiBase()}/health`, { signal: controller.signal });
      if (requestId !== requestIdRef.current) return;
      const body: unknown = await response.json().catch(() => null);
      if (requestId !== requestIdRef.current) return;
      setLastChecked(new Date());

      if (!response.ok) {
        setIsBackendAvailable(false);
        setStatus('unavailable');
        setErrorMessage(`Server responded with ${response.status}`);
      } else if (
        typeof body === 'object' &&
        body !== null &&
        (body as Record<string, unknown>).status === 'ok'
      ) {
        setIsBackendAvailable(true);
        setStatus('reachable');
        setErrorMessage(null);
      } else {
        setIsBackendAvailable(false);
        setStatus('degraded');
        setErrorMessage('Coordinator returned an unexpected status');
      }
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      setLastChecked(new Date());
      setIsBackendAvailable(false);
      setStatus('unavailable');
      setErrorMessage(
        error instanceof Error && error.name === 'AbortError'
          ? 'Connection timed out'
          : 'Cannot reach coordinator',
      );
    } finally {
      window.clearTimeout(timerId);
    }
  }, [checkHealth]);

  const retry = useCallback(() => {
    if (checkHealth) {
      void check();
    } else {
      setReconnectCount((count) => count + 1);
    }
  }, [check, checkHealth]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setReconnectCount((count) => count + 1);
      if (checkHealth) void check();
    };
    const handleOffline = () => {
      setIsOnline(false);
      setIsBackendAvailable(false);
      setStatus('unavailable');
      setErrorMessage('Network connection is offline');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if (checkHealth) {
      void check();
      const interval = window.setInterval(() => void check(), POLL_INTERVAL_MS);
      return () => {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
        window.clearInterval(interval);
        abortRef.current?.abort();
      };
    }
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [check, checkHealth]);

  return {
    status,
    lastChecked,
    errorMessage,
    retry,
    isOnline,
    isBackendAvailable,
    reconnectCount,
    markBackendAvailable,
    markBackendUnavailable,
  };
}
