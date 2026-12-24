import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Copy, RefreshCw } from 'lucide-react';
import type { BackendHealthStatus } from '../lib/backendHealth';
import type { BackendStatusState } from '../lib/useBackendStatus';
import { MAX_CHECK_HISTORY, REASON_LABELS, buildPublicSummary } from '../lib/backendDiagnostics';
import { copyTextToClipboard } from './CopyableIdentifier';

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

const OUTCOME_LABELS = {
  reachable: 'Reachable',
  degraded: 'Degraded',
  unavailable: 'Unavailable',
} as const;

type CopyState = 'idle' | 'copied' | 'failed';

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
    network,
    history,
  } = statusState;
  const cfg = STATUS_CONFIG[status];
  const cooldownSeconds = Math.ceil(probeCooldownRemainingMs / 1_000);
  const probeDisabled = isProbing || cooldownSeconds > 0;
  const probeLabel = isProbing
    ? 'Checking…'
    : cooldownSeconds > 0
      ? `Retry in ${cooldownSeconds}s`
      : 'Retry';
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  // The text shown for manual copying is fixed when the copy fails, so a later
  // re-render does not change it under the user's selection.
  const [fallbackText, setFallbackText] = useState('');
  const summaryRef = useRef<HTMLTextAreaElement | null>(null);

  // A copy result describes the summary that was copied. Once the network
  // changes it no longer does, so clear it.
  useEffect(() => {
    setCopyState('idle');
  }, [network]);

  // When the clipboard is refused, put the text in front of the user selected.
  useEffect(() => {
    if (copyState === 'failed') {
      summaryRef.current?.focus();
      summaryRef.current?.select();
    }
  }, [copyState]);

  const buildSummary = () =>
    buildPublicSummary({ network, status, history, now: Date.now() });

  const handleCopy = async () => {
    const summary = buildSummary();
    try {
      await copyTextToClipboard(summary);
      setCopyState('copied');
    } catch {
      setFallbackText(summary);
      setCopyState('failed');
    }
  };

  const toggle = () => {
    setExpanded((open) => !open);
    setCopyState('idle');
  };

  return (
    <div>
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

        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="inline-flex items-center gap-1 rounded px-2 py-1 opacity-70 transition-opacity hover:opacity-100"
        >
          Details
          <ChevronDown
            className={`h-3 w-3 transition-transform ${expanded ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </button>

        {probeFeedback && (
          <span id="backend-probe-feedback" className="basis-full text-[11px] opacity-70">
            {probeFeedback}
          </span>
        )}
      </div>

      <section
        id={panelId}
        hidden={!expanded}
        aria-label="Backend diagnostics"
        className="border-b border-white/5 bg-white/[0.02] px-6 py-3 text-xs text-slate-300"
      >
        {expanded && (
          <>
            <p>
              Active network: <span className="font-semibold">{network}</span>
            </p>

            <h3 className="mt-2 font-semibold">
              Recent checks (newest first, last {MAX_CHECK_HISTORY} kept)
            </h3>
            {history.length === 0 ? (
              <p className="mt-1 opacity-70">No checks recorded yet for this network.</p>
            ) : (
              <ol className="mt-1 space-y-1">
                {history.map((entry) => (
                  <li key={`${entry.observedAt}-${entry.outcome}-${entry.reason}`} className="tabular-nums">
                    {formatTime(new Date(entry.observedAt))} · {OUTCOME_LABELS[entry.outcome]} ·{' '}
                    {REASON_LABELS[entry.reason]}
                  </li>
                ))}
              </ol>
            )}

            <div className="mt-3 flex items-center gap-3">
              <button
                type="button"
                onClick={handleCopy}
                aria-label="Copy diagnostic summary for support"
                className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 hover:bg-white/5"
              >
                <Copy className="h-3 w-3" aria-hidden="true" />
                Copy summary
              </button>
              <span role="status" aria-live="polite">
                {copyState === 'copied' && 'Summary copied. It lists the network and check outcomes only.'}
                {copyState === 'failed' &&
                  'Could not copy automatically. The summary is selected below, copy it manually.'}
              </span>
            </div>

            {copyState === 'failed' && (
              <textarea
                ref={summaryRef}
                readOnly
                rows={Math.min(10, fallbackText.split('\n').length)}
                aria-label="Diagnostic summary"
                value={fallbackText}
                className="mt-2 w-full rounded border border-white/10 bg-black/30 p-2 font-mono text-[11px] text-slate-200"
              />
            )}
          </>
        )}
      </section>
    </div>
  );
}
