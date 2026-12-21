/**
 * Refund window classification for pending cross-chain transfers.
 *
 * The refund window opens once the source-chain timelock expires: after that
 * point the user can request a refund of their original deposit from the
 * source HTLC contract. This applies to both directions (ETH→XLM and
 * XLM→ETH); only the chain names differ.
 *
 * Every classification is read-only and driven by an explicit clock so the
 * groups can be recomputed as deadlines pass.
 */

export type RefundWindow = "upcoming" | "currently-eligible" | "unknown";

/** Minimal shape of a history row needed to classify its refund window. */
export interface RefundWindowTx {
  id: string;
  status: string;
  direction: string;
  /**
   * Source-chain timelock in unix seconds. Null/undefined when the row does
   * not carry a timelock (incomplete data → unknown window).
   */
  timelockUnixSeconds: number | null | undefined;
}

/** One history row placed into a refund window. */
export interface RefundWindowItem {
  /** Links back to the existing history row (Transaction.id). */
  txId: string;
  window: RefundWindow;
  direction: string;
  timelockUnixSeconds: number | null;
}

/**
 * Classify a single pending transaction into a refund window.
 *
 * - **unknown**: the row carries no source timelock (incomplete data).
 * - **currently-eligible**: the source timelock has expired — the refund
 *   window is open now.
 * - **upcoming**: the source timelock is still in the future.
 */
export function classifyRefundWindowTx(
  tx: RefundWindowTx,
  nowMs: number
): RefundWindow {
  const timelock = tx.timelockUnixSeconds;
  if (timelock === null || timelock === undefined) {
    return "unknown";
  }
  return nowMs > timelock * 1_000 ? "currently-eligible" : "upcoming";
}

/**
 * Group pending transactions by refund window. Only `pending` rows are
 * considered; terminal rows (completed / cancelled / failed) are excluded.
 *
 * Returns a fresh object on every call so callers can recompute as `nowMs`
 * advances and watch orders move from `upcoming` to `currently-eligible`.
 */
export function groupPendingRefunds(
  transactions: RefundWindowTx[],
  nowMs: number
): Record<RefundWindow, RefundWindowItem[]> {
  const groups: Record<RefundWindow, RefundWindowItem[]> = {
    upcoming: [],
    "currently-eligible": [],
    unknown: []
  };

  for (const tx of transactions) {
    if (tx.status !== "pending") continue;
    const window = classifyRefundWindowTx(tx, nowMs);
    groups[window].push({
      txId: tx.id,
      window,
      direction: tx.direction,
      timelockUnixSeconds: tx.timelockUnixSeconds ?? null
    });
  }

  return groups;
}
