import { useState, useEffect, useCallback, useRef } from 'react';
import {
  appendCheck,
  classifyHttpStatus,
  historyForNetwork,
  type CheckOutcome,
  type CheckReason,
  type CheckRecord,
  type DiagnosticNetwork,
} from './backendDiagnostics';

export type BackendStatus = 'checking' | 'reachable' | 'unavailable' | 'degraded';

export interface BackendStatusState {
  status: BackendStatus;
  lastChecked: Date | null;
  errorMessage: string | null;
  retry: () => void;
  /** The network the history below belongs to. */
  network: DiagnosticNetwork;
  /** Last few check outcomes for `network`, newest first. No URLs, addresses or raw errors. */
  history: CheckRecord[];
}

const POLL_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 5_000;

function getApiBase(): string {
  return import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
}

/**
 * Polls the coordinator's `/health` and keeps a short, sanitized history of the
 * outcomes for the active network.
 *
 * Switching `network` clears the history, cancels the check in flight and
 * starts a fresh one. A response that arrives after the switch is ignored, so it
 * can never be recorded against the new network.
 */
export function useBackendStatus(network: DiagnosticNetwork = 'testnet'): BackendStatusState {
  const [status, setStatus] = useState<BackendStatus>('checking');
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [history, setHistory] = useState<CheckRecord[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef<number>(0);
  const networkRef = useRef<DiagnosticNetwork>(network);

  const check = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestIdRef.current;
    const checkedNetwork = networkRef.current;
    const timerId = window.setTimeout(() => controller.abort(), TIMEOUT_MS);

    // A newer check, a network switch or an unmount makes this check stale.
    const isStale = () =>
      requestId !== requestIdRef.current || networkRef.current !== checkedNetwork;

    const record = (outcome: CheckOutcome, reason: CheckReason) => {
      const observedAt = Date.now();
      setLastChecked(new Date(observedAt));
      setHistory((previous) =>
        appendCheck(previous, { observedAt, network: checkedNetwork, outcome, reason }),
      );
    };

    setStatus('checking');

    try {
      const res = await fetch(`${getApiBase()}/health`, { signal: controller.signal });

      if (isStale()) return;

      if (!res.ok) {
        record('unavailable', classifyHttpStatus(res.status));
        setStatus('unavailable');
        setErrorMessage(`Server responded with ${res.status}`);
        return;
      }

      const body: unknown = await res.json().catch(() => null);

      if (isStale()) return;

      const isOk = typeof body === 'object' && body !== null && (body as Record<string, unknown>).status === 'ok';

      if (isOk) {
        record('reachable', 'ok');
        setStatus('reachable');
        setErrorMessage(null);
      } else {
        record('degraded', 'unexpected-body');
        setStatus('degraded');
        setErrorMessage('Coordinator returned an unexpected status');
      }
    } catch (err: unknown) {
      if (isStale()) return;
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      record('unavailable', isTimeout ? 'timeout' : 'unreachable');
      setStatus('unavailable');
      setErrorMessage(isTimeout ? 'Connection timed out' : 'Cannot reach coordinator');
    } finally {
      window.clearTimeout(timerId);
    }
  }, []);

  // Runs on mount and on every network switch: drop the old network's history,
  // invalidate whatever is still in flight, and check again.
  useEffect(() => {
    networkRef.current = network;
    requestIdRef.current += 1;
    abortRef.current?.abort();
    setHistory([]);
    setLastChecked(null);
    setErrorMessage(null);
    void check();
  }, [network, check]);

  useEffect(() => {
    const id = window.setInterval(check, POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(id);
      requestIdRef.current += 1;
      abortRef.current?.abort();
    };
  }, [check]);

  return {
    status,
    lastChecked,
    errorMessage,
    retry: check,
    network,
    // Filtered on read as well, so a record from the previous network can never
    // show for the current one, even for a render between a switch and its cleanup.
    history: historyForNetwork(history, network),
  };
}
