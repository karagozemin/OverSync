import { AlertTriangle, RefreshCw } from 'lucide-react';
import type { FreshnessResult } from '../lib/orderFreshness';
import type { RecoveredOrder } from '../lib/orderRecovery';

export interface OrderStaleBannerProps {
  /** Lifecycle freshness from classifyOrderFreshness (history list). */
  freshness?: FreshnessResult;
  /** Restored-order freshness props used by BridgeForm. */
  order?: RecoveredOrder | null;
  isStale?: boolean;
  freshnessError?: string | null;
  onRetry?: () => void;
  isRetrying?: boolean;
}

/**
 * OrderStaleBanner
 *
 * Renders a small, non-blocking status hint beneath a transaction row when an
 * order is taking longer than expected, or a recovery freshness error with an
 * explicit retry control when a restored order could not be verified.
 */
export default function OrderStaleBanner({
  freshness,
  order: _order,
  isStale = false,
  freshnessError = null,
  onRetry,
  isRetrying = false,
}: OrderStaleBannerProps) {
  if (freshness) {
    if (freshness.label === 'fresh') return null;
    const config = BANNER_CONFIG[freshness.label];
    return (
      <div
        className={`mt-3 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${config.classes}`}
        role="status"
        aria-live="polite"
      >
        <span className="mt-px shrink-0 text-base leading-none" aria-hidden="true">
          {config.icon}
        </span>
        <p className="leading-snug">{freshness.hint}</p>
      </div>
    );
  }

  if (!isStale && !freshnessError) {
    return null;
  }

  if (freshnessError) {
    return (
      <div
        role="alert"
        aria-live="polite"
        className="mb-4 flex w-full flex-col items-start justify-between gap-3 rounded-xl border border-rose-400/40 bg-rose-500/15 p-3 text-rose-100 sm:flex-row sm:items-center"
      >
        <div className="flex items-start gap-2.5 text-sm">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-300" />
          <div>
            <div className="font-semibold text-rose-200">
              Could not verify order freshness
            </div>
            <div className="text-xs text-rose-300/90">
              {freshnessError}. The restored order is still displayed.
            </div>
          </div>
        </div>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            disabled={isRetrying}
            className="flex shrink-0 items-center gap-1.5 rounded-lg border border-rose-300/30 bg-rose-400/20 px-3 py-1.5 text-xs font-semibold text-rose-50 transition-colors hover:bg-rose-400/30 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
            {isRetrying ? 'Retrying...' : 'Retry freshness'}
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      role="alert"
      className="mb-4 flex w-full items-start gap-2.5 rounded-xl border border-amber-400/40 bg-amber-500/15 p-3 text-sm text-amber-100"
    >
      <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-300" />
      <div>
        <div className="font-semibold text-amber-200">Order is stale or expired</div>
        <div className="text-xs text-amber-200/90">
          This order has expired on the coordinator or its timelock has passed. Claim and refund actions are disabled.
        </div>
      </div>
    </div>
  );
}

// ─── Per-label visual config ──────────────────────────────────────────────────

interface BannerConfig {
  icon: string;
  classes: string;
}

const BANNER_CONFIG: Record<Exclude<FreshnessResult['label'], 'fresh'>, BannerConfig> = {
  pending: {
    icon: '⏳',
    classes: 'border-slate-400/20 bg-slate-500/10 text-slate-300',
  },
  stale: {
    icon: '🕐',
    classes: 'border-amber-400/25 bg-amber-500/10 text-amber-200',
  },
  'refund-soon': {
    icon: '⏱',
    classes: 'border-orange-400/30 bg-orange-500/10 text-orange-200',
  },
  'refund-eligible': {
    icon: '↩',
    classes: 'border-indigo-400/30 bg-indigo-500/10 text-indigo-200',
  },
};
