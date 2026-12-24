import { summarizeHistory, type HistorySummary, type SummaryOrder } from '../lib/historySummary';

interface HistorySummaryPanelProps {
  orders: readonly SummaryOrder[];
  hasMore: boolean;
}

const OUTCOME_LABEL = {
  completed: 'Completed',
  pending: 'Pending',
  refunded: 'Refunded',
  failed: 'Failed',
} as const;

const DIRECTION_LABEL = { 'eth-to-xlm': 'ETH → XLM', 'xlm-to-eth': 'XLM → ETH' } as const;

/**
 * Per-asset, per-direction totals for the orders currently loaded. Completed
 * volume is its own column so pending and refunded amounts never inflate it.
 */
export default function HistorySummaryPanel({ orders, hasMore }: HistorySummaryPanelProps) {
  const summary: HistorySummary = summarizeHistory(orders, hasMore);
  if (summary.counted === 0 && summary.malformed === 0) return null;

  return (
    <section
      aria-label="Transfer summary"
      className="mb-4 shrink-0 rounded-2xl border border-white/10 bg-white/[0.035] p-4 text-sm text-slate-300"
    >
      <h3 className="font-semibold text-white">Summary of loaded transfers</h3>
      {summary.incomplete && (
        <p role="status" className="mt-1 text-amber-200">
          Incomplete: more history is available. Load more to include it in these totals.
        </p>
      )}
      <table className="mt-2 w-full text-left">
        <thead className="text-xs uppercase text-slate-400">
          <tr>
            <th scope="col">Asset</th>
            <th scope="col">Direction</th>
            <th scope="col">Outcome</th>
            <th scope="col">Orders</th>
            <th scope="col">Amount</th>
          </tr>
        </thead>
        <tbody>
          {summary.groups.map((g) => (
            <tr key={`${g.asset}|${g.direction}|${g.outcome}`}>
              <td>{g.asset}</td>
              <td>{DIRECTION_LABEL[g.direction]}</td>
              <td>{OUTCOME_LABEL[g.outcome]}</td>
              <td>{g.count}</td>
              <td className="font-mono">{g.total}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {summary.malformed > 0 && (
        <p role="status" className="mt-2 text-red-200">
          {summary.malformed} {summary.malformed === 1 ? 'order has' : 'orders have'} an unreadable amount and{' '}
          {summary.malformed === 1 ? 'is' : 'are'} excluded from these totals.
        </p>
      )}
    </section>
  );
}
