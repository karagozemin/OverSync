import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import BackendStatusBanner, { formatObservationAge } from './BackendStatusBanner';
import type { BackendStatusState } from '../lib/useBackendStatus';
import type { CheckRecord } from '../lib/backendDiagnostics';

const T0 = Date.parse('2026-12-21T10:00:00.000Z');

const HISTORY: CheckRecord[] = [
  { observedAt: T0 + 120_000, network: 'testnet', outcome: 'reachable', reason: 'ok' },
  { observedAt: T0 + 60_000, network: 'testnet', outcome: 'unavailable', reason: 'timeout' },
  { observedAt: T0, network: 'testnet', outcome: 'degraded', reason: 'unexpected-body' },
];

function stateWith(overrides: Partial<BackendStatusState> = {}): BackendStatusState {
  return {
    status: 'reachable',
    readiness: 'ready',
    isReady: true,
    isLoading: false,
    lastChecked: new Date(T0 + 120_000),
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
    network: 'testnet',
    history: HISTORY,
    ...overrides,
  };
}

function setClipboard(writeText: ((text: string) => Promise<void>) | undefined) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: writeText ? { writeText } : undefined,
  });
}

beforeEach(() => {
  setClipboard(undefined);
});

afterEach(() => {
  setClipboard(undefined);
});

describe('BackendStatusBanner details view', () => {
  test('is collapsed until the Details control is used, and says so to assistive tech', async () => {
    const user = userEvent.setup();
    render(<BackendStatusBanner statusState={stateWith()} />);

    const toggle = screen.getByRole('button', { name: /details/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Recent checks/i)).not.toBeInTheDocument();

    await user.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = document.getElementById(toggle.getAttribute('aria-controls') as string) as HTMLElement;
    expect(panel).toBeVisible();
    expect(within(panel).getByText('testnet')).toBeInTheDocument();
    const items = within(panel).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent(/Reachable · Healthy response/);
    expect(items[1]).toHaveTextContent(/Unavailable · No answer before the timeout/);
    expect(items[2]).toHaveTextContent(/Degraded · Unexpected response body/);

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(panel).not.toBeVisible();
  });

  test('says when there is no history for the network yet', async () => {
    const user = userEvent.setup();
    render(<BackendStatusBanner statusState={stateWith({ history: [], status: 'checking', network: 'mainnet' })} />);

    await user.click(screen.getByRole('button', { name: /details/i }));

    expect(screen.getByText(/No checks recorded yet for this network/i)).toBeInTheDocument();
    expect(screen.getByText('mainnet')).toBeInTheDocument();
  });

  test('manual retry is available and probes once per click', async () => {
    const user = userEvent.setup();
    const probe = vi.fn().mockResolvedValue(undefined);
    render(<BackendStatusBanner statusState={stateWith({ probe })} />);

    await user.click(screen.getByRole('button', { name: /retry backend connection check/i }));

    expect(probe).toHaveBeenCalledTimes(1);
  });

  test('retry is disabled while a check is running', () => {
    render(<BackendStatusBanner statusState={stateWith({ status: 'checking', isProbing: true })} />);
    expect(screen.getByRole('button', { name: /retry backend connection check/i })).toBeDisabled();
  });
});

describe('BackendStatusBanner copy action', () => {
  test('copies a public summary with the network and outcomes, and confirms it', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    render(<BackendStatusBanner statusState={stateWith()} />);
    await user.click(screen.getByRole('button', { name: /details/i }));

    await user.click(screen.getByRole('button', { name: /copy diagnostic summary for support/i }));

    expect(writeText).toHaveBeenCalledTimes(1);
    const text = writeText.mock.calls[0][0] as string;
    expect(text).toContain('OverSync backend diagnostic summary');
    expect(text).toContain('Network: testnet');
    expect(text).toContain('Status: reachable');
    expect(text).toContain('2026-12-21T10:02:00.000Z reachable ok');
    expect(text).toContain('2026-12-21T10:01:00.000Z unavailable timeout');
    expect(text).toContain('2026-12-21T10:00:00.000Z degraded unexpected-body');
    expect(await screen.findByText(/Summary copied/i)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /diagnostic summary/i })).not.toBeInTheDocument();
  });

  test('the copied text holds no URL, address or raw error, even if the status carries one', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    render(
      <BackendStatusBanner
        statusState={stateWith({
          status: 'unavailable',
          errorMessage:
            'connect ECONNREFUSED https://coordinator.internal/health GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW',
        })}
      />,
    );
    await user.click(screen.getByRole('button', { name: /details/i }));

    await user.click(screen.getByRole('button', { name: /copy diagnostic summary for support/i }));

    const text = writeText.mock.calls[0][0] as string;
    expect(text).not.toMatch(/https?:|:\/\/|coordinator\.internal|ECONNREFUSED|GABCDEFG|0x[0-9a-f]{8}/i);
  });

  test('when the browser refuses the clipboard, it says so and selects the summary for manual copy', async () => {
    const user = userEvent.setup();
    setClipboard(vi.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' })));
    render(<BackendStatusBanner statusState={stateWith()} />);
    await user.click(screen.getByRole('button', { name: /details/i }));

    await user.click(screen.getByRole('button', { name: /copy diagnostic summary for support/i }));

    expect(await screen.findByText(/Could not copy automatically/i)).toBeInTheDocument();
    expect(screen.queryByText(/Summary copied/i)).not.toBeInTheDocument();
    const box = screen.getByRole('textbox', { name: /diagnostic summary/i }) as HTMLTextAreaElement;
    expect(box).toHaveAttribute('readonly');
    expect(box.value).toContain('Network: testnet');
    expect(box.value).toContain('unavailable timeout');
    expect(box).toHaveFocus();
    expect(box.selectionStart).toBe(0);
    expect(box.selectionEnd).toBe(box.value.length);
  });

  test('a missing clipboard API is handled the same way', async () => {
    const user = userEvent.setup();
    setClipboard(undefined);
    render(<BackendStatusBanner statusState={stateWith()} />);
    await user.click(screen.getByRole('button', { name: /details/i }));

    await user.click(screen.getByRole('button', { name: /copy diagnostic summary for support/i }));

    expect(await screen.findByText(/Could not copy automatically/i)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /diagnostic summary/i })).toBeInTheDocument();
  });

  test('the manual copy text stays put when the banner re-renders', async () => {
    const user = userEvent.setup();
    setClipboard(vi.fn().mockRejectedValue(new Error('denied')));
    const { rerender } = render(<BackendStatusBanner statusState={stateWith()} />);
    await user.click(screen.getByRole('button', { name: /details/i }));
    await user.click(screen.getByRole('button', { name: /copy diagnostic summary for support/i }));
    const box = (await screen.findByRole('textbox', { name: /diagnostic summary/i })) as HTMLTextAreaElement;
    const before = box.value;

    rerender(<BackendStatusBanner statusState={stateWith()} />);

    expect((screen.getByRole('textbox', { name: /diagnostic summary/i }) as HTMLTextAreaElement).value).toBe(before);
  });

  test('a copy message does not outlive a network switch', async () => {
    const user = userEvent.setup();
    setClipboard(vi.fn().mockResolvedValue(undefined));
    const { rerender } = render(<BackendStatusBanner statusState={stateWith()} />);
    await user.click(screen.getByRole('button', { name: /details/i }));
    await user.click(screen.getByRole('button', { name: /copy diagnostic summary for support/i }));
    expect(await screen.findByText(/Summary copied/i)).toBeInTheDocument();

    rerender(<BackendStatusBanner statusState={stateWith({ network: 'mainnet', history: [] })} />);

    expect(screen.queryByText(/Summary copied/i)).not.toBeInTheDocument();
  });

  test('the copy control is reachable by keyboard', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);
    render(<BackendStatusBanner statusState={stateWith()} />);
    const toggle = screen.getByRole('button', { name: /details/i });
    toggle.focus();

    await user.keyboard('{Enter}');
    await user.tab();
    expect(screen.getByRole('button', { name: /copy diagnostic summary for support/i })).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(writeText).toHaveBeenCalledTimes(1);
  });
});

describe('BackendStatusBanner timed health', () => {
  it('shows the observation age instead of only a wall-clock timestamp', () => {
    render(<BackendStatusBanner statusState={stateWith({ observationAgeMs: 65_000 })} />);

    expect(screen.getByText(/Observed 1m ago/)).toBeInTheDocument();
  });

  it('distinguishes a slow coordinator from an outage', () => {
    render(
      <BackendStatusBanner
        statusState={stateWith({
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
        statusState={stateWith({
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
    render(<BackendStatusBanner statusState={stateWith({ probe })} />);

    await userEvent.click(screen.getByRole('button', { name: 'Retry backend connection check' }));
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('marks the live region busy while a probe is running', () => {
    render(<BackendStatusBanner statusState={stateWith({ isProbing: true })} />);

    expect(screen.getByRole('status', { name: 'Backend coordinator status' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Retry backend connection check' })).toBeDisabled();
  });

  it('formats observation ages for the status line', () => {
    expect(formatObservationAge(null)).toBe('not yet observed');
    expect(formatObservationAge(1_000)).toBe('just now');
    expect(formatObservationAge(12_000)).toBe('12s ago');
    expect(formatObservationAge(3_600_000)).toBe('1h ago');
  });
});
