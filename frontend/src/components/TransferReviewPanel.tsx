import type { TransferReviewState } from '../lib/transferReview';

interface TransferReviewPanelProps {
  state: TransferReviewState;
  onConfirm: () => void;
  onBack: () => void;
  onAcceptQuote: () => void;
  /** Closes a review whose transaction is still unconfirmed. */
  onDismiss?: () => void;
  /** Explorer link for the pending transaction. */
  pendingTxUrl?: string;
}

const ROUTE_LABEL = { eth_to_xlm: 'ETH → XLM', xlm_to_eth: 'XLM → ETH' } as const;
const SEND_ASSET = { eth_to_xlm: 'ETH', xlm_to_eth: 'XLM' } as const;
const RECEIVE_ASSET = { eth_to_xlm: 'XLM', xlm_to_eth: 'ETH' } as const;

/** Explicit review of the transfer before any wallet is asked to sign. */
export default function TransferReviewPanel({ state, onConfirm, onBack, onAcceptQuote, onDismiss, pendingTxUrl }: TransferReviewPanelProps) {
  const { snapshot, quote, phase, pendingTx } = state;
  if (!snapshot || phase === 'editing') return null;
  const submitting = phase === 'submitting';

  return (
    <section aria-label="Review transfer" className="space-y-3 rounded-2xl border border-cyan-200/20 bg-white/[0.045] p-4">
      <h3 className="text-lg font-semibold text-white">Review transfer</h3>
      <dl className="space-y-1 text-sm text-slate-300">
        <div className="flex justify-between gap-4">
          <dt>Route</dt>
          <dd>{ROUTE_LABEL[snapshot.route]}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt>You send</dt>
          <dd>
            {snapshot.amount} {SEND_ASSET[snapshot.route]}
          </dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt>You receive (estimate)</dt>
          <dd>
            {quote?.estimatedAmount ?? '—'} {RECEIVE_ASSET[snapshot.route]}
          </dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt>Ethereum account</dt>
          <dd className="break-all font-mono">{snapshot.ethAddress ?? '—'}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt>Stellar account</dt>
          <dd className="break-all font-mono">{snapshot.stellarAddress ?? '—'}</dd>
        </div>
      </dl>

      {state.quoteChanged && (
        <p role="alert" className="text-sm text-amber-200">
          The estimate changed while you were reviewing. Accept the new amount to continue.
        </p>
      )}
      {state.error && (
        <p role="alert" className="text-sm text-red-200">
          {state.error}
        </p>
      )}

      {phase === 'unconfirmed' && pendingTx ? (
        <div role="alert" className="space-y-2 text-sm text-amber-200">
          <p>
            Your transaction was sent, but confirmation is still pending. It may still complete, so do not send it
            again until you have checked it.
          </p>
          <p className="break-all font-mono">
            {pendingTxUrl ? (
              <a href={pendingTxUrl} target="_blank" rel="noopener noreferrer" className="underline">
                {pendingTx.hash}
              </a>
            ) : (
              pendingTx.hash
            )}
          </p>
          <button
            type="button"
            onClick={onDismiss}
            className="rounded-full border border-white/10 px-4 py-2 text-sm font-semibold text-slate-200"
          >
            I have checked it, close
          </button>
        </div>
      ) : (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onBack}
            disabled={submitting}
            className="rounded-full border border-white/10 px-4 py-2 text-sm font-semibold text-slate-200 disabled:opacity-60"
          >
            Back
          </button>
          {state.quoteChanged ? (
            <button type="button" onClick={onAcceptQuote} className="brand-cta rounded-full px-4 py-2 text-sm font-semibold">
              Accept new estimate
            </button>
          ) : (
            <button
              type="button"
              onClick={onConfirm}
              disabled={submitting}
              className="brand-cta rounded-full px-4 py-2 text-sm font-semibold disabled:opacity-60"
            >
              {submitting ? 'Waiting for wallet…' : 'Confirm and sign'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
