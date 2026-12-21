import { RefreshCw } from 'lucide-react';
import type { BackendHealthStatus } from '../lib/backendHealth';
import type { BackendStatusState } from '../lib/useBackendStatus';

interface Props {
  statusState: BackendStatusState;
}

const STATUS_CONFIG: Record<
  BackendHealthStatus,
  { dot: string; label: string; strip: string }
> = {
  checking: {
    dot: 'bg-amber-400 animate-pulse',
    label: 'Checking coordinator…',
    strip: 'border-white/5 bg-white/[0.03] text-slate-400',
  },
  reachable: {
    dot: 'bg-green-400 shadow-[0_0_8px_rgba(74,222,128,0.55)]',
    label: 'Coordinator reachable',
    strip: 'border-white/5 bg-white/[0.03] text-slate-400',
  },
  slow: {
    dot: 'bg-amber-300',
    label: 'Coordinator responding slowly',
    strip: 'border-amber-400/30 bg-amber-500/10 text-amber-200',
  },
  degraded: {
    dot: 'bg-amber-400',
    label: 'Coordinator degraded',
    strip: 'border-amber-400/30 bg-amber-500/10 text-amber-200',
  },
  unavailable: {
    dot: 'bg-red-400',
    label: 'Coordinator unavailable',
    strip: 'border-red-400/30 bg-red-500/10 text-red-200',
  },
};

function formatTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatObservationAge(ageMs: number | null): string {
  if (ageMs === null) return 'not yet observed';
  if (ageMs < 5_000) return 'just now';
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1_000)}s ago`;
  if (ageMs < 3_600_000) return `${Math.floor(ageMs / 60_000)}m ago`;
  return `${Math.floor(ageMs / 3_600_000)}h ago`;
}

export default function BackendStatusBanner({ statusState }: Props) {
  const {
    status,
    lastChecked,
    observationAgeMs,
    errorMessage,
    message,
    isProbing,
    probeCooldownRemainingMs,
    probeFeedback,
    probe,
  } = statusState;
  const cfg = STATUS_CONFIG[status];
  const cooldownSeconds = Math.ceil(probeCooldownRemainingMs / 1_000);
  const probeDisabled = isProbing || cooldownSeconds > 0;
  const probeLabel = isProbing
    ? 'Checking…'
    : cooldownSeconds > 0
      ? `Retry in ${cooldownSeconds}s`
      : 'Retry';

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy={isProbing}
      aria-label="Backend coordinator status"
      className={`w-full border-b px-6 py-2 flex flex-wrap items-center gap-3 text-xs ${cfg.strip}`}
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${cfg.dot}`} aria-hidden="true" />
      <span className="font-medium">{cfg.label}</span>

      {(message ?? errorMessage) && status !== 'reachable' && (
        <span className="opacity-80">— {message ?? errorMessage}</span>
      )}

      <span
        className="ml-auto tabular-nums opacity-60"
        title={lastChecked ? formatTime(lastChecked) : undefined}
        aria-live="off"
      >
        Observed {formatObservationAge(observationAgeMs)}
      </span>

      <button
        type="button"
        onClick={() => void probe()}
        disabled={probeDisabled}
        aria-label="Retry backend connection check"
        aria-describedby={probeFeedback ? 'backend-probe-feedback' : undefined}
        aria-live="off"
        title={probeDisabled ? 'Health probe cooling down' : 'Check the coordinator health endpoint now'}
        className="ml-2 inline-flex items-center gap-1 rounded px-2 py-1 opacity-70 transition-opacity hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <RefreshCw className={`h-3 w-3 ${isProbing ? 'animate-spin' : ''}`} aria-hidden="true" />
        {probeLabel}
      </button>

      {probeFeedback && (
        <span id="backend-probe-feedback" className="basis-full text-[11px] opacity-70">
          {probeFeedback}
        </span>
      )}
    </div>
  );
}
