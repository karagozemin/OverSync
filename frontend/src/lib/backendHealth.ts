/**
 * Timed backend health model (issue #582).
 *
 * The coordinator can be slow, briefly flaky, or genuinely down. Collapsing
 * those into one boolean makes the UI shout "offline" after a single dropped
 * request and then keep shouting after the first successful probe. This module
 * is the pure state machine behind `useBackendStatus`: it applies hysteresis to
 * both directions, so an outage needs `failureThreshold` consecutive failures
 * and a recovery needs `recoveryThreshold` consecutive successes.
 *
 * A successful-but-slow response is reported separately from an outage. The
 * model never decides whether a transfer may be submitted; it only describes
 * what the last observations said.
 */

export type BackendHealthStatus =
  | 'checking'
  | 'reachable'
  | 'slow'
  | 'degraded'
  | 'unavailable';

/**
 * Functional readiness, derived from the health state. `ready` is the only
 * value callers should treat as "the coordinator can accept work".
 */
export type BackendReadiness = 'loading' | 'ready' | 'not-ready' | 'down';

export interface BackendHealthThresholds {
  /** A successful response at or above this latency is reported as slow. */
  slowResponseMs: number;
  /** Consecutive failed probes required before declaring an outage. */
  failureThreshold: number;
  /** Consecutive successful probes required before clearing an outage. */
  recoveryThreshold: number;
  /** Minimum spacing between manual probes. */
  probeCooldownMs: number;
}

export const DEFAULT_BACKEND_HEALTH_THRESHOLDS: BackendHealthThresholds = {
  slowResponseMs: 2_500,
  failureThreshold: 2,
  recoveryThreshold: 2,
  probeCooldownMs: 5_000,
};

export type HealthObservationKind = 'success' | 'degraded' | 'failure' | 'offline';

export interface HealthObservation {
  kind: HealthObservationKind;
  /** Epoch milliseconds when the observation completed. */
  at: number;
  /** Round-trip time of a successful probe. */
  latencyMs?: number;
  /** Short, user-safe explanation. Never include response bodies or secrets. */
  message?: string | null;
}

export interface BackendHealthState {
  status: BackendHealthStatus;
  readiness: BackendReadiness;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastObservedAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  slow: boolean;
  message: string | null;
}

export function createBackendHealthState(): BackendHealthState {
  return {
    status: 'checking',
    readiness: 'loading',
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastObservedAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    slow: false,
    message: null,
  };
}

function isRecovering(state: BackendHealthState): boolean {
  return state.status === 'unavailable' || state.readiness === 'down';
}

/**
 * Folds one probe result into the previous health state.
 *
 * Rules:
 * - A transient failure after a healthy observation stays `degraded`/`ready`
 *   until `failureThreshold` is reached.
 * - `offline` is immediate: the browser already knows the network is gone.
 * - A success after an outage stays `unavailable`/`down` until
 *   `recoveryThreshold` successes have arrived.
 * - A slow success is `slow`/`ready`, not an outage.
 */
export function applyHealthObservation(
  state: BackendHealthState,
  observation: HealthObservation,
  thresholds: BackendHealthThresholds = DEFAULT_BACKEND_HEALTH_THRESHOLDS,
): BackendHealthState {
  const failureThreshold = Math.max(1, Math.floor(thresholds.failureThreshold));
  const recoveryThreshold = Math.max(1, Math.floor(thresholds.recoveryThreshold));

  if (observation.kind === 'success') {
    const consecutiveSuccesses = state.consecutiveSuccesses + 1;
    const slow =
      typeof observation.latencyMs === 'number' &&
      observation.latencyMs >= thresholds.slowResponseMs;
    const recovering = isRecovering(state);

    if (recovering && consecutiveSuccesses < recoveryThreshold) {
      return {
        ...state,
        status: 'unavailable',
        readiness: 'down',
        consecutiveFailures: 0,
        consecutiveSuccesses,
        lastObservedAt: observation.at,
        lastSuccessAt: observation.at,
        slow,
        message: `Recovering (${consecutiveSuccesses}/${recoveryThreshold} successful checks)`,
      };
    }

    return {
      ...state,
      status: slow ? 'slow' : 'reachable',
      readiness: 'ready',
      consecutiveFailures: 0,
      consecutiveSuccesses,
      lastObservedAt: observation.at,
      lastSuccessAt: observation.at,
      slow,
      message: slow
        ? `Coordinator responded slowly (${observation.latencyMs} ms)`
        : observation.message ?? null,
    };
  }

  if (observation.kind === 'offline') {
    return {
      ...state,
      status: 'unavailable',
      readiness: 'down',
      consecutiveFailures: Math.max(state.consecutiveFailures + 1, failureThreshold),
      consecutiveSuccesses: 0,
      lastObservedAt: observation.at,
      lastFailureAt: observation.at,
      slow: false,
      message: observation.message ?? 'Browser is offline',
    };
  }

  const consecutiveFailures = state.consecutiveFailures + 1;
  const outage = consecutiveFailures >= failureThreshold;
  const degraded = observation.kind === 'degraded';
  const readiness: BackendReadiness = outage
    ? 'down'
    : degraded
      ? 'not-ready'
      : state.lastSuccessAt !== null
        ? 'ready'
        : 'not-ready';

  return {
    ...state,
    status: outage ? 'unavailable' : 'degraded',
    readiness,
    consecutiveFailures,
    consecutiveSuccesses: 0,
    lastObservedAt: observation.at,
    lastFailureAt: observation.at,
    slow: false,
    message:
      observation.message ??
      (outage
        ? 'Coordinator is unavailable'
        : degraded
          ? 'Coordinator returned an unexpected status'
          : `Health probe failed (${consecutiveFailures}/${failureThreshold})`),
  };
}

/** Milliseconds since the last completed observation, or `null` before one. */
export function getObservationAgeMs(
  state: Pick<BackendHealthState, 'lastObservedAt'>,
  now: number,
): number | null {
  if (state.lastObservedAt === null) return null;
  return Math.max(0, now - state.lastObservedAt);
}

/** Milliseconds left before another manual probe is allowed. */
export function getProbeCooldownRemainingMs(
  lastProbeStartedAt: number | null,
  now: number,
  cooldownMs: number,
): number {
  if (lastProbeStartedAt === null) return 0;
  return Math.max(0, cooldownMs - (now - lastProbeStartedAt));
}
