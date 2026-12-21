import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import BackendStatusBanner, { formatObservationAge } from './BackendStatusBanner';
import type { BackendStatusState } from '../lib/useBackendStatus';

function state(overrides: Partial<BackendStatusState> = {}): BackendStatusState {
  return {
    status: 'reachable',
    readiness: 'ready',
    isReady: true,
    isLoading: false,
    lastChecked: new Date('2026-01-01T00:00:00.000Z'),
    observationAgeMs: 4_000,
    errorMessage: null,
    message: null,
    consecutiveFailures: 0,
    consecutiveSuccesses: 1,
    isProbing: false,
    probeCooldownRemainingMs: 0,
    probeFeedback: null,
    probe: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('BackendStatusBanner', () => {
  it('shows the observation age instead of only a wall-clock timestamp', () => {
    render(<BackendStatusBanner statusState={state({ observationAgeMs: 65_000 })} />);

    expect(screen.getByText(/Observed 1m ago/)).toBeInTheDocument();
  });

  it('distinguishes a slow coordinator from an outage', () => {
    render(
      <BackendStatusBanner
        statusState={state({
          status: 'slow',
          message: 'Coordinator responded slowly (3100 ms)',
        })}
      />,
    );

    expect(screen.getByText('Coordinator responding slowly')).toBeInTheDocument();
    expect(screen.getByText(/3100 ms/)).toBeInTheDocument();
    expect(screen.queryByText('Coordinator unavailable')).not.toBeInTheDocument();
  });

  it('disables the manual probe during the cooldown and exposes the feedback', () => {
    render(
      <BackendStatusBanner
        statusState={state({
          status: 'unavailable',
          readiness: 'down',
          isReady: false,
          probeCooldownRemainingMs: 3_200,
          probeFeedback: 'Please wait 4s before checking again.',
        })}
      />,
    );

    const button = screen.getByRole('button', { name: 'Retry backend connection check' });
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Retry in 4s');
    expect(button).toHaveAttribute('aria-describedby', 'backend-probe-feedback');
    expect(screen.getByText('Please wait 4s before checking again.')).toBeInTheDocument();
  });

  it('calls the manual probe when enabled', async () => {
    const probe = vi.fn().mockResolvedValue(undefined);
    render(<BackendStatusBanner statusState={state({ probe })} />);

    await userEvent.click(screen.getByRole('button', { name: 'Retry backend connection check' }));
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('marks the live region busy while a probe is running', () => {
    render(<BackendStatusBanner statusState={state({ isProbing: true })} />);

    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Retry backend connection check' })).toBeDisabled();
  });

  it('formats observation ages for the status line', () => {
    expect(formatObservationAge(null)).toBe('not yet observed');
    expect(formatObservationAge(1_000)).toBe('just now');
    expect(formatObservationAge(12_000)).toBe('12s ago');
    expect(formatObservationAge(3_600_000)).toBe('1h ago');
  });
});
