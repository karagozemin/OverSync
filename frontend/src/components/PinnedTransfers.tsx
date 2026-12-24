import { ArrowRight, PinOff } from 'lucide-react';
import type { ResolvedBookmark } from '../lib/transferBookmarks';

/** The fields a pinned row shows; `Transaction` rows satisfy this structurally. */
export interface PinnedTransferRow {
  id: string;
  status: string;
  timestamp: number;
  amount: string;
  fromToken: string;
  estimatedAmount: string;
  toToken: string;
}

export interface PinnedTransfersProps {
  pinned: ResolvedBookmark<PinnedTransferRow>[];
  onUnpin: (id: string) => void;
  /** False when pins cannot be saved in this browser. */
  persistent: boolean;
  /** A refused pin: the list is full, or the id is not a valid reference. */
  notice: 'full' | 'invalid_id' | 'no_account' | 'already_pinned' | 'pinned' | null;
  /** Injected so tests do not depend on the clock. */
  formatAge?: (timestamp: number) => string;
}

const NOTICE_TEXT: Record<string, string> = {
  full: 'You can pin up to 25 transfers. Unpin one to add another.',
  invalid_id: 'This transfer has no reference that can be pinned.',
};

/** Pinned transfers, resolved from the loaded history and shown whatever filter is active. */
export default function PinnedTransfers({ pinned, onUnpin, persistent, notice, formatAge }: PinnedTransfersProps) {
  const noticeText = notice ? NOTICE_TEXT[notice] : undefined;
  if (pinned.length === 0 && !noticeText && persistent) return null;

  return (
    <section aria-label="Pinned transfers" className="mb-4 shrink-0 rounded-2xl border border-amber-300/20 bg-amber-400/[0.06] p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-200">
        Pinned ({pinned.length})
      </h3>
      {!persistent && (
        <p role="status" className="mb-2 text-xs text-amber-100/80" data-testid="pins-not-saved">
          Pins cannot be saved in this browser and will be lost when you reload.
        </p>
      )}
      {noticeText && (
        <p role="alert" className="mb-2 text-xs text-red-100" data-testid="pins-notice">
          {noticeText}
        </p>
      )}
      <ul className="space-y-2">
        {pinned.map(({ id, row }) => (
          <li
            key={id}
            data-testid={`pinned-${id}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-black/10 px-3 py-2 text-sm"
          >
            {row ? (
              <div className="flex flex-wrap items-center gap-2 text-slate-200">
                <span className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-semibold capitalize">{row.status}</span>
                <span>
                  {row.amount} {row.fromToken}
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                <span>
                  {row.estimatedAmount} {row.toToken}
                </span>
                {formatAge && <span className="text-xs text-slate-400">{formatAge(row.timestamp)}</span>}
              </div>
            ) : (
              <p className="text-slate-300" data-testid={`pinned-missing-${id}`}>
                This transfer is not in the loaded history. It may be on an older page or no longer exist.
              </p>
            )}
            <button
              type="button"
              onClick={() => onUnpin(id)}
              aria-label={`Unpin transfer ${id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id}`}
              className="flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.045] px-3 py-1.5 text-xs font-semibold text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              <PinOff className="h-3.5 w-3.5" />
              Unpin
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
