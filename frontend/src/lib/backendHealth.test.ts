import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BACKEND_HEALTH_THRESHOLDS,
  applyHealthObservation,
  createBackendHealthState,
  getObservationAgeMs,
  getProbeCooldownRemainingMs,
  type BackendHealthState,
} from './backendHealth';

const THRESHOLDS = {
  ...DEFAULT_BACKEND_HEALTH_THRESHOLDS,
  failureThreshold: 2,
  recoveryThreshold: 2,
  slowResponseMs: 1_000,
  probeCooldownMs: 5_000,
};

function healthy(at = 1_000): BackendHealthState {
  return applyHealthObservation(createBackendHealthState(), { kind: 'success', at, latencyMs: 100 }, THRESHOLDS);
}

describe('backend health model', () => {
  it('starts in a loading state', () => {
    expect(createBackendHealthState()).toMatchObject({
      status: 'checking',
      readiness: 'loading',
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      lastObservedAt: null,
    });
  });

  it('keeps a transient failure after a healthy probe out of the outage state', () => {
    const next = applyHealthObservation(healthy(), { kind: 'failure', at: 2_000 }, THRESHOLDS);

    expect(next.status).toBe('degraded');
    expect(next.readiness).toBe('ready');
    expect(next.consecutiveFailures).toBe(1);
    expect(next.message).toContain('1/2');
  });

  it('declares an outage only after the failure threshold', () => {
    const first = applyHealthObservation(healthy(), { kind: 'failure', at: 2_000 }, THRESHOLDS);
    const second = applyHealthObservation(first, { kind: 'failure', at: 3_000 }, THRESHOLDS);

    expect(second.status).toBe('unavailable');
    expect(second.readiness).toBe('down');
    expect(second.consecutiveFailures).toBe(2);
  });

  it('requires the recovery threshold before clearing an outage', () => {
    const down = applyHealthObservation(
      applyHealthObservation(healthy(), { kind: 'failure', at: 2_000 }, THRESHOLDS),
      { kind: 'failure', at: 3_000 },
      THRESHOLDS,
    );

    const firstSuccess = applyHealthObservation(down, { kind: 'success', at: 4_000, latencyMs: 50 }, THRESHOLDS);
    expect(firstSuccess.status).toBe('unavailable');
    expect(firstSuccess.readiness).toBe('down');
    expect(firstSuccess.message).toContain('1/2');

    const secondSuccess = applyHealthObservation(firstSuccess, { kind: 'success', at: 5_000, latencyMs: 50 }, THRESHOLDS);
    expect(secondSuccess.status).toBe('reachable');
    expect(secondSuccess.readiness).toBe('ready');
    expect(secondSuccess.consecutiveSuccesses).toBe(2);
  });

  it('reports a slow successful probe without declaring an outage', () => {
    const state = applyHealthObservation(
      createBackendHealthState(),
      { kind: 'success', at: 1_000, latencyMs: 1_500 },
      THRESHOLDS,
    );

    expect(state.status).toBe('slow');
    expect(state.readiness).toBe('ready');
    expect(state.slow).toBe(true);
    expect(state.message).toContain('slowly');
  });

  it('treats an unexpected coordinator payload as not-ready', () => {
    const state = applyHealthObservation(
      healthy(),
      { kind: 'degraded', at: 2_000, message: 'Coordinator returned an unexpected status' },
      THRESHOLDS,
    );

    expect(state.status).toBe('degraded');
    expect(state.readiness).toBe('not-ready');
  });

  it('recovers immediately from a degraded response without treating it as an outage', () => {
    const degraded = applyHealthObservation(
      healthy(),
      { kind: 'degraded', at: 2_000, message: 'Coordinator returned an unexpected status' },
      THRESHOLDS,
    );
    const recovered = applyHealthObservation(
      degraded,
      { kind: 'success', at: 3_000, latencyMs: 100 },
      THRESHOLDS,
    );

    expect(recovered.status).toBe('reachable');
    expect(recovered.readiness).toBe('ready');
  });

  it('treats an offline browser as an immediate outage', () => {
    const state = applyHealthObservation(healthy(), { kind: 'offline', at: 2_000 }, THRESHOLDS);

    expect(state.status).toBe('unavailable');
    expect(state.readiness).toBe('down');
    expect(state.consecutiveFailures).toBeGreaterThanOrEqual(2);
  });

  it('reports observation age from the last completed probe', () => {
    expect(getObservationAgeMs(createBackendHealthState(), 5_000)).toBeNull();
    expect(getObservationAgeMs(healthy(2_000), 7_500)).toBe(5_500);
    expect(getObservationAgeMs(healthy(2_000), 1_000)).toBe(0);
  });

  it('bounds the manual probe cooldown', () => {
    expect(getProbeCooldownRemainingMs(null, 10_000, 5_000)).toBe(0);
    expect(getProbeCooldownRemainingMs(10_000, 10_500, 5_000)).toBe(4_500);
    expect(getProbeCooldownRemainingMs(10_000, 16_000, 5_000)).toBe(0);
  });
});
