import { useCallback, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { AlertTriangle, ArrowRight, Clock, ExternalLink, FileText, Printer, ShieldCheck } from 'lucide-react';
import type { HtlcReceiptData } from '../lib/parseHtlcReceipt';
import { compareReceiptAmounts } from '../lib/receiptAmountComparison';
import type { PublicReceiptStatus } from '@oversync/sdk/receipts';
import SafeExternalLink from './SafeExternalLink';

interface Props {
  receipt: HtlcReceiptData;
}

const STATUS_CLASSES: Record<PublicReceiptStatus, string> = {
  pending: 'text-amber-300 bg-amber-500/20',
  completed: 'text-green-400 bg-green-500/20',
  refunded: 'text-emerald-400 bg-emerald-500/20',
  failed: 'text-red-400 bg-red-500/20',
};

const COMPARISON_LABELS = {
  matched: 'Matches estimate',
  above_estimate: 'Above estimate',
  below_estimate: 'Below estimate',
  unavailable: 'Comparison unavailable',
} as const;

const PRINT_BODY_CLASS = 'receipt-print-mode';

export default function HtlcReceiptCard({ receipt }: Props) {
  const publicReceipt = receipt.publicReceipt;
  const [printing, setPrinting] = useState(false);

  const stopPrinting = useCallback(() => {
    setPrinting(false);
    document.body.classList.remove(PRINT_BODY_CLASS);
  }, []);

  useEffect(() => {
    window.addEventListener('afterprint', stopPrinting);
    return () => {
      window.removeEventListener('afterprint', stopPrinting);
      document.body.classList.remove(PRINT_BODY_CLASS);
    };
  }, [stopPrinting]);

  const handlePrint = () => {
    document.body.classList.add(PRINT_BODY_CLASS);
    // The print CSS keys off the active class, so make sure React has written
    // it before the browser snapshots the page.
    flushSync(() => setPrinting(true));
    try {
      window.print();
    } catch {
      stopPrinting();
    }
  };

  const statusClass = STATUS_CLASSES[publicReceipt.status];
  const hasIncomplete = publicReceipt.incomplete.length > 0;
  const shouldCompare =
    receipt.savedEstimate !== undefined || receipt.recordedAmount !== undefined;
  const comparison = shouldCompare
    ? compareReceiptAmounts({
        direction: receipt.direction,
        orderId: receipt.orderId,
        asset: receipt.toToken,
        network: receipt.destinationNetwork ?? receipt.destinationChain,
        expected: receipt.savedEstimate,
        recorded: receipt.recordedAmount,
      })
    : null;

  return (
    <section
      key={receipt.orderId}
      data-order-id={receipt.orderId}
      aria-label="Public transfer receipt"
      data-testid="htlc-receipt"
      className={`receipt-print-root mt-3 rounded-xl border border-cyan-200/15 bg-cyan-500/[0.04] p-4 text-sm ${
        printing ? 'receipt-print-active' : ''
      }`}
    >
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-white/10 pb-3">
        <div className="flex items-start gap-2">
          <FileText className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" aria-hidden="true" />
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-cyan-300/80">
              Public Transfer Receipt
            </h2>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Public settlement record — no secrets or private order data
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${statusClass}`}
            data-testid="receipt-status"
          >
            {publicReceipt.statusLabel}
          </span>
          <button
            type="button"
            onClick={handlePrint}
            aria-label="Print receipt"
            className="receipt-print-hide inline-flex items-center gap-1 rounded-full border border-cyan-200/25 bg-cyan-200/10 px-2.5 py-1 text-[11px] font-semibold text-cyan-100 transition hover:bg-cyan-200/20"
          >
            <Printer className="h-3 w-3" aria-hidden="true" />
            Print
          </button>
        </div>
      </header>

      <div className="receipt-print-break mb-3 grid grid-cols-[1fr_auto_1fr] items-center gap-2 rounded-lg border border-white/10 bg-black/20 px-3 py-2">
        <div className="min-w-0">
          <p className="text-[11px] uppercase tracking-wide text-slate-500">From</p>
          <p className="truncate font-medium text-white">{publicReceipt.source.chainLabel}</p>
          <p className="font-mono text-[12px] text-white">
            {publicReceipt.source.amount.value} {publicReceipt.source.token}
          </p>
        </div>
        <ArrowRight className="h-4 w-4 text-slate-500" aria-hidden="true" />
        <div className="min-w-0 text-right">
          <p className="text-[11px] uppercase tracking-wide text-slate-500">To</p>
          <p className="truncate font-medium text-white">{publicReceipt.destination.chainLabel}</p>
          <p className="font-mono text-[12px] text-white">
            {publicReceipt.destination.amount.value} {publicReceipt.destination.token}
          </p>
        </div>
      </div>

      <dl className="receipt-print-break mb-3 grid grid-cols-1 gap-2 rounded-lg border border-white/10 bg-black/20 px-3 py-2 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-[11px] uppercase tracking-wide text-slate-500">Order reference</dt>
          <dd className="break-all font-mono text-[11px] text-slate-200">
            {publicReceipt.orderId ?? 'Unavailable on this public receipt'}
          </dd>
        </div>
        <div className="min-w-0 sm:text-right">
          <dt className="text-[11px] uppercase tracking-wide text-slate-500">Network</dt>
          <dd className="text-[11px] text-slate-200">
            {publicReceipt.network.mode === 'mainnet' ? 'Mainnet' : 'Testnet'}
            <span className="text-slate-500"> · </span>
            {publicReceipt.network.ethereumLabel}
            <span className="text-slate-500"> / </span>
            {publicReceipt.network.stellarLabel}
          </dd>
        </div>
      </dl>

      {comparison && (
        <section
          key={`comparison-${receipt.orderId}`}
          aria-label={`Destination amount comparison for order ${receipt.orderId}`}
          className="receipt-print-break mb-3 rounded-lg border border-white/10 bg-black/20 px-3 py-2"
        >
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-slate-400">Expected vs recorded</span>
            <span className="font-semibold text-white">
              {COMPARISON_LABELS[comparison.status]}
            </span>
          </div>
          {comparison.status === 'unavailable' ? (
            <p className="mt-1 text-[11px] text-slate-400" role="status">
              {comparison.detail}
            </p>
          ) : (
            <dl className="mt-1.5 space-y-1 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500">Expected</dt>
                <dd className="font-mono text-slate-200">
                  {comparison.expectedFormatted} {comparison.asset}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500">Recorded</dt>
                <dd className="font-mono text-slate-200">
                  {comparison.recordedFormatted} {comparison.asset}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500">Difference</dt>
                <dd className="font-mono text-white">
                  {comparison.signedDifferenceFormatted} {comparison.asset}
                </dd>
              </div>
            </dl>
          )}
        </section>
      )}

      <div className="mb-3 space-y-1.5" role="list" aria-label="Chain references">
        {publicReceipt.references.map((reference) => (
          <div
            key={reference.kind}
            role="listitem"
            className="receipt-print-break flex flex-col gap-1 rounded-md bg-black/20 px-3 py-1.5 sm:flex-row sm:items-start sm:justify-between"
          >
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-300">
                {reference.label}
              </span>
              <span className="text-[11px] text-slate-500">{reference.chainLabel}</span>
            </div>
            <div className="min-w-0 sm:max-w-[65%] sm:text-right">
              {reference.status === 'confirmed' && reference.hash ? (
                <>
                  <p className="break-all font-mono text-[11px] text-slate-200" data-testid={`receipt-${reference.kind}-hash`}>
                    {reference.hash}
                  </p>
                  {reference.explorerUrl && (
                    <SafeExternalLink
                      href={reference.explorerUrl}
                      className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.045] px-2 py-0.5 text-[11px] font-semibold text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
                    >
                      <span>{reference.explorerLabel}</span>
                      <ExternalLink className="h-3 w-3 opacity-70" aria-hidden="true" />
                    </SafeExternalLink>
                  )}
                </>
              ) : (
                <p className="inline-flex items-center gap-1 text-[11px] text-amber-300/90" data-testid={`receipt-${reference.kind}-missing`}>
                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  Reference not available
                </p>
              )}
            </div>
          </div>
        ))}
      </div>

      {hasIncomplete && (
        <div
          className="receipt-print-break mb-3 rounded-md border border-amber-400/25 bg-amber-500/10 px-3 py-2"
          aria-label="Incomplete receipt details"
        >
          <p className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold text-amber-200">
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
            Incomplete details
          </p>
          <ul className="list-disc space-y-0.5 pl-5 text-[11px] leading-snug text-amber-100/90">
            {publicReceipt.incomplete.map((entry, index) => (
              <li key={`${entry.field}-${index}`}>{entry.message}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="receipt-print-break mb-3 flex items-start gap-2 rounded-md bg-black/20 px-3 py-2">
        <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
        <p className="text-[11px] leading-snug text-slate-400">{publicReceipt.timelockSummary}</p>
      </div>

      <div className="receipt-print-break flex items-start gap-2 rounded-md border border-cyan-400/15 bg-cyan-400/[0.06] px-3 py-2">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-300" aria-hidden="true" />
        <p className="text-[11px] leading-snug text-cyan-200/90">
          {publicReceipt.nonCustodialExplanation}
        </p>
      </div>

      <footer className="mt-3 border-t border-white/10 pt-2 text-[10px] text-slate-500">
        <p>
          Public receipt only. Secrets, preimages, wallet addresses, private order data and unrelated
          application content are intentionally excluded.
        </p>
        {publicReceipt.generatedAt && <p className="mt-0.5">Generated {publicReceipt.generatedAt}</p>}
      </footer>
    </section>
  );
}
