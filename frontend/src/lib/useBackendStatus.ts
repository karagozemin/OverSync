import { resolveApiBaseUrl } from './orderRecovery';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_BACKEND_HEALTH_THRESHOLDS,
  applyHealthObservation,
  createBackendHealthState,
  getObservationAgeMs,
  getProbeCooldownRemainingMs,
  type BackendHealthStatus,
  type BackendHealthThresholds,
  type BackendReadiness,
  type HealthObservation,
} from './backendHealth';
import {
  appendCheck,
  classifyHttpStatus,
  historyForNetwork,
  type CheckOutcome,
  type CheckReason,
  type CheckRecord,
  type DiagnosticNetwork,
} from './backendDiagnostics';

export type { BackendHealthStatus, BackendReadiness };

export interface BackendStatusState {
  /** Visual health label for the status banner. */
  status: BackendHealthStatus;
  /** Functional readiness derived from the timed health model. */
  readiness: BackendReadiness;
  isReady: boolean;
  isLoading: boolean;
  /** Wall-clock time of the last completed probe. */
  lastChecked: Date | null;
  /** Age of the last completed observation, refreshed every second. */
  observationAgeMs: number | null;
  errorMessage: string | null;
  message: string | null;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  isProbing: boolean;
  probeCooldownRemainingMs: number;
  /** Accessible feedback for the most recent manual probe. */
  probeFeedback: string | null;
  probe: () => Promise<void>;
  retry: () => Promise<void>;
  refresh: () => Promise<void>;
  /** The network the history below belongs to. */
  network: DiagnosticNetwork;
  /** Last few check outcomes for `network`, newest first. No URLs, addresses or raw errors. */
  history: CheckRecord[];
}

export interface BackendHealthOptions {
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  thresholds?: Partial<BackendHealthThresholds>;
  /** Injectable clock; defaults to `Date.now`. */
  now?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const CLOCK_TICK_MS = 1_000;

function getConnection(): EventTarget | null {
  if (typeof navigator === 'undefined') return null;
  const candidate = (navigator as Navigator & { connection?: EventTarget }).connection;
  return candidate ?? null;
}

/**
 * Polls the coordinator's `/api/health`, feeds each result into the timed health
 * model, and keeps a short, sanitized history of the raw outcomes for the
 * active network.
 *
 * Switching `network` clears the history and the health state, cancels the
 * probe in flight and starts a fresh one. A response that arrives after the
 * switch is ignored, so it can never be recorded against the new network.
 */
export function useBackendStatus(
  network: DiagnosticNetwork = 'testnet',
  options: BackendHealthOptions = {},
): BackendStatusState {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  const thresholds = useMemo<BackendHealthThresholds>(
    () => ({
      ...DEFAULT_BACKEND_HEALTH_THRESHOLDS,
      ...options.thresholds,
    }),
    [
      options.thresholds?.slowResponseMs,
      options.thresholds?.failureThreshold,
      options.thresholds?.recoveryThreshold,
      options.thresholds?.probeCooldownMs,
    ],
  );

  const [health, setHealth] = useState(createBackendHealthState);
  const [isProbing, setIsProbing] = useState(false);
  const [lastProbeStartedAt, setLastProbeStartedAt] = useState<number | null>(null);
  const [probeFeedback, setProbeFeedback] = useState<string | null>(null);
  const [clock, setClock] = useState(now);
  const [history, setHistory] = useState<CheckRecord[]>([]);

  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const lastProbeStartedAtRef = useRef<number | null>(null);
  const networkRef = useRef<DiagnosticNetwork>(network);

  const check = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestIdRef.current;
    const timerId = window.setTimeout(() => controller.abort(), TIMEOUT_MS);

  const cancelProbe = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    requestIdRef.current += 1;
    setIsProbing(false);
  }, []);

  const runProbe = useCallback(
    async (trigger: 'auto' | 'manual' = 'manual') => {
      const startedAt = now();

      if (trigger === 'manual' && lastProbeStartedAtRef.current !== null) {
        const remaining = getProbeCooldownRemainingMs(
          lastProbeStartedAtRef.current,
          startedAt,
          thresholds.probeCooldownMs,
        );
        if (remaining > 0) {
          setProbeFeedback(`Please wait ${Math.ceil(remaining / 1_000)}s before checking again.`);
          return;
        }
      }

      // A newer probe always supersedes the one in flight. Bumping the request
      // id makes the older response a no-op even if it already reached us.
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const requestId = ++requestIdRef.current;
      const checkedNetwork = networkRef.current;
      const record = (outcome: CheckOutcome, reason: CheckReason) => {
        const observedAt = now();
        setHistory((previous) =>
          appendCheck(previous, { observedAt, network: checkedNetwork, outcome, reason }),
        );
      };
      let timedOut = false;
      const timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, requestTimeoutMs);

      lastProbeStartedAtRef.current = startedAt;
      setLastProbeStartedAt(startedAt);
      setIsProbing(true);
      if (trigger === 'manual') {
        setProbeFeedback('Health check started…');
      }

      try {
        const response = await fetch(`${resolveApiBaseUrl()}/api/health`, {
          signal: controller.signal,
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });
        const latencyMs = Math.max(0, now() - startedAt);

        if (requestId !== requestIdRef.current) return;

        if (!response.ok) {
          const message = `Server responded with ${response.status}`;
          record('unavailable', classifyHttpStatus(response.status));
          applyObservation({ kind: 'failure', at: now(), latencyMs, message });
          if (trigger === 'manual') setProbeFeedback(`Health check failed: ${message}`);
          return;
        }

        const body: unknown = await response.json().catch(() => null);
        if (requestId !== requestIdRef.current) return;

        const isOk =
          typeof body === 'object' &&
          body !== null &&
          (body as Record<string, unknown>).status === 'ok';

        if (isOk) {
          record('reachable', 'ok');
          applyObservation({ kind: 'success', at: now(), latencyMs });
          if (trigger === 'manual') {
            setProbeFeedback(
              latencyMs >= thresholds.slowResponseMs
                ? 'Coordinator is reachable but responding slowly.'
                : 'Coordinator is reachable.',
            );
          }
        } else {
          record('degraded', 'unexpected-body');
          applyObservation({
            kind: 'degraded',
            at: now(),
            latencyMs,
            message: 'Coordinator returned an unexpected status',
          });
          if (trigger === 'manual') {
            setProbeFeedback('Coordinator returned an unexpected status.');
          }
        }
      } catch {
        if (requestId !== requestIdRef.current) return;

        const message = timedOut ? 'Connection timed out' : 'Cannot reach coordinator';
        record('unavailable', timedOut ? 'timeout' : 'unreachable');
        applyObservation({ kind: 'failure', at: now(), message });
        if (trigger === 'manual') setProbeFeedback(`Health check failed: ${message}`);
      } finally {
        window.clearTimeout(timeoutId);
        if (requestId === requestIdRef.current) {
          setIsProbing(false);
        }
      }
    },
    [applyObservation, now, requestTimeoutMs, thresholds],
  );

  const probe = useCallback(() => runProbe('manual'), [runProbe]);

  // Poll on a fixed cadence and tear down both the interval and any in-flight
  // request on unmount. A network switch re-runs this: it drops what was
  // observed on the previous network and probes again right away.
  useEffect(() => {
    if (networkRef.current !== network) {
      networkRef.current = network;
      setHistory([]);
      setHealth(createBackendHealthState());
      setProbeFeedback(null);
    }
    void runProbe('auto');
    const intervalId = window.setInterval(() => {
      void runProbe('auto');
    }, pollIntervalMs);

    return () => {
      window.clearInterval(intervalId);
      cancelProbe();
    };
  }, [cancelProbe, network, pollIntervalMs, runProbe]);

  // Keep observation age and probe cooldown moving without re-fetching.
  useEffect(() => {
    const tickId = window.setInterval(() => setClock(now()), CLOCK_TICK_MS);
    return () => window.clearInterval(tickId);
  }, [now]);

  // Network transitions supersede any probe that started under the old
  // conditions. Going offline is known immediately; coming back online probes
  // right away instead of waiting for the next poll.
  useEffect(() => {
    const handleOffline = () => {
      cancelProbe();
      applyObservation({ kind: 'offline', at: now(), message: 'Browser is offline' });
      setProbeFeedback('You are offline. Health checks resume when the connection returns.');
    };

    const handleOnline = () => {
      cancelProbe();
      setProbeFeedback('Connection restored. Re-checking coordinator…');
      void runProbe('auto');
    };

    const handleConnectionChange = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        handleOffline();
      } else {
        handleOnline();
      }
    };

    const connection = getConnection();
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    connection?.addEventListener('change', handleConnectionChange);

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      connection?.removeEventListener('change', handleConnectionChange);
    };
  }, [applyObservation, cancelProbe, now, runProbe]);

  const observationAgeMs = getObservationAgeMs(health, clock);
  const cooldownNow = lastProbeStartedAt === null ? clock : Math.max(clock, lastProbeStartedAt);
  const probeCooldownRemainingMs = getProbeCooldownRemainingMs(
    lastProbeStartedAt,
    cooldownNow,
    thresholds.probeCooldownMs,
  );
  const isReady = health.readiness === 'ready';

  return {
    status: health.status,
    readiness: health.readiness,
    isReady,
    isLoading: health.readiness === 'loading',
    lastChecked: health.lastObservedAt === null ? null : new Date(health.lastObservedAt),
    observationAgeMs,
    errorMessage: isReady ? null : health.message,
    message: health.message,
    consecutiveFailures: health.consecutiveFailures,
    consecutiveSuccesses: health.consecutiveSuccesses,
    isProbing,
    probeCooldownRemainingMs,
    probeFeedback,
    probe,
    retry: probe,
    refresh: probe,
    network,
    // Filtered on read as well, so a record from the previous network can never
    // show for the current one, even for a render between a switch and its cleanup.
    history: historyForNetwork(history, network),
  };
}
