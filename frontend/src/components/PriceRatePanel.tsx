import { Loader2, RefreshCw } from 'lucide-react';
import type { EstimateFreshness, PriceSource } from '../lib/priceEstimate';

export interface PriceRatePanelProps {
  rate: number;
  ethUsd: number | null;
  xlmUsd: number | null;
  priceSource: PriceSource | null;
  freshness: EstimateFreshness;
  lastUpdated: Date | null;
  isRefreshing: boolean;
  error: string | null;
  onRefresh: () => void;
}

const BADGE: Record<EstimateFreshness, { label: string; className: string; title: string }> = {
  live: {
    label: 'live',
    className: 'text-emerald-300',
    title: 'Updated within the freshness window',
  },
  stale: {
    label: 'stale',
    className: 'text-amber-300',
    title: 'Last successful update is older than the freshness window',
  },
  fallback: {
    label: 'fallback',
    className: 'text-indigo-200',
    title: 'The relayer price feed has not answered; this is a hardcoded estimate.',
  },
};

/** The "Exchange rate" card: the rate, its freshness, the last successful update and a refresh. */
export default function PriceRatePanel({
  rate,
  ethUsd,
  xlmUsd,
  priceSource,
  freshness,
  lastUpdated,
  isRefreshing,
  error,
  onRefresh,
}: PriceRatePanelProps) {
  const badge = BADGE[freshness];
  // Before the first answer, "fallback" would only mean "not asked yet".
  const showBadge = freshness !== 'fallback' || !isRefreshing || lastUpdated !== null || error !== null;

  return (
    <div className="surface-panel rounded-2xl p-2.5" data-testid="price-rate-panel">
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-cyan-200">
          <span>Exchange rate</span>
          {showBadge && (
            <span
              className={`flex items-center gap-1 text-[10px] uppercase tracking-wide ${badge.className}`}
              title={priceSource === 'cache' && freshness === 'live' ? 'Served from the relayer cache' : badge.title}
              data-testid="price-freshness"
            >
              {freshness === 'live' && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />}
              {badge.label}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-400">
          {isRefreshing ? (
            <span className="flex items-center gap-1 text-cyan-200">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Updating...
            </span>
          ) : (
            <span data-testid="price-updated">
              {lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString()}` : 'No successful update yet'}
            </span>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            aria-label="Refresh price"
            title="Refresh price"
            className="rounded-full border border-white/10 p-1 text-slate-300 transition hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>
      <div className="text-xs text-white">
        1 ETH = {rate.toLocaleString(undefined, { maximumFractionDigits: 2 })} XLM
        <span className="ml-1.5 text-slate-500">
          · 1 XLM = {(1 / rate).toLocaleString(undefined, { maximumFractionDigits: 8 })} ETH
        </span>
      </div>
      {ethUsd !== null && xlmUsd !== null && (
        <div className="mt-1 text-[11px] text-slate-400">
          ETH ${ethUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}
          <span className="mx-1.5 text-slate-600">·</span>
          XLM ${xlmUsd.toLocaleString(undefined, { maximumFractionDigits: 4 })}
          <span className="mx-1.5 text-slate-600">·</span>
          via relayer (CoinGecko)
        </div>
      )}
      {error !== null && (
        <div role="status" className="mt-1 text-[11px] text-amber-200/90" data-testid="price-error">
          {lastUpdated
            ? 'Last refresh failed; showing the last successful rate.'
            : 'Live price feed unreachable. Final swap amount will use the relayer\'s price at execution time and may differ.'}
        </div>
      )}
    </div>
  );
}
