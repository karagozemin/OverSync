import { Pin, PinOff } from 'lucide-react';

export interface PinToggleProps {
  orderId: string;
  pinned: boolean;
  onToggle: (orderId: string, pinned: boolean) => void;
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

/** A native button, so Enter and Space work and it sits in the normal tab order. */
export default function PinToggle({ orderId, pinned, onToggle }: PinToggleProps) {
  const label = `${pinned ? 'Unpin' : 'Pin'} transfer ${shortId(orderId)}`;
  return (
    <button
      type="button"
      aria-pressed={pinned}
      aria-label={label}
      title={pinned ? 'Unpin this transfer' : 'Pin this transfer'}
      onClick={() => onToggle(orderId, pinned)}
      className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${
        pinned
          ? 'border-amber-300/40 bg-amber-400/15 text-amber-200'
          : 'border-white/10 bg-white/[0.045] text-slate-300 hover:bg-white/[0.08] hover:text-white'
      }`}
    >
      {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
      <span>{pinned ? 'Unpin' : 'Pin'}</span>
    </button>
  );
}
