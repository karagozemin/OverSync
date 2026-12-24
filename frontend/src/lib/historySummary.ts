/**
 * Exact transfer-history summary (issue #557).
 *
 * Aggregates the orders that are currently loaded, grouped by asset,
 * direction and outcome. Amounts of different assets are never added
 * together, every sum is integer arithmetic on bigint atomic units, and an
 * amount that cannot be read exactly is kept out of the totals and counted.
 */
import { formatAtomicToDecimal, parseDecimalToAtomic } from '@oversync/sdk';

export type SummaryDirection = 'eth-to-xlm' | 'xlm-to-eth';
export type SummaryOutcome = 'completed' | 'pending' | 'refunded' | 'failed';

/** The subset of a history row the summary reads. */
export interface SummaryOrder {
  id: string;
  direction: SummaryDirection;
  /** Symbol of the asset that was sent, e.g. `ETH`. */
  fromToken: string;
  /** Decimal string in whole units, e.g. `"1.5"`. */
  amount: string;
  status: 'pending' | 'completed' | 'cancelled' | 'failed';
}

/** Decimal places per asset symbol. An unlisted symbol cannot be summed exactly. */
export const ASSET_DECIMALS: Readonly<Record<string, number>> = {
  ETH: 18,
  USDC: 6,
  WBTC: 8,
  XLM: 7,
  yXLM: 7,
};

export interface SummaryGroup {
  asset: string;
  direction: SummaryDirection;
  outcome: SummaryOutcome;
  count: number;
  /** Exact total in atomic units. */
  atomic: bigint;
  /** The same total as a decimal string in whole units. */
  total: string;
}

export interface HistorySummary {
  groups: SummaryGroup[];
  /** Unique orders read into the totals. */
  counted: number;
  /** Orders left out because their amount or asset could not be read exactly. */
  malformed: number;
  /** Rows ignored because an order with the same id was already counted. */
  duplicates: number;
  /** True when another page exists, so the totals do not cover all history. */
  incomplete: boolean;
}

export function outcomeOf(status: SummaryOrder['status']): SummaryOutcome {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'refunded';
    case 'failed':
      return 'failed';
    default:
      return 'pending';
  }
}

const OUTCOME_ORDER: SummaryOutcome[] = ['completed', 'pending', 'refunded', 'failed'];

/**
 * Summarise `orders`. `hasMore` is whether the coordinator still has pages
 * that are not loaded. Output order is deterministic.
 */
export function summarizeHistory(orders: readonly SummaryOrder[], hasMore: boolean): HistorySummary {
  const seen = new Set<string>();
  const buckets = new Map<string, SummaryGroup>();
  let counted = 0;
  let malformed = 0;
  let duplicates = 0;

  for (const order of orders) {
    if (seen.has(order.id)) {
      duplicates += 1;
      continue;
    }
    seen.add(order.id);

    const decimals = Object.prototype.hasOwnProperty.call(ASSET_DECIMALS, order.fromToken)
      ? ASSET_DECIMALS[order.fromToken]
      : undefined;
    const parsed =
      decimals === undefined || typeof order.amount !== 'string'
        ? null
        : parseDecimalToAtomic(order.amount, decimals);
    if (!parsed || !parsed.ok) {
      malformed += 1;
      continue;
    }

    const outcome = outcomeOf(order.status);
    const key = `${order.fromToken}|${order.direction}|${outcome}`;
    const group = buckets.get(key) ?? {
      asset: order.fromToken,
      direction: order.direction,
      outcome,
      count: 0,
      atomic: 0n,
      total: '',
    };
    group.count += 1;
    group.atomic += parsed.value;
    buckets.set(key, group);
    counted += 1;
  }

  const groups = [...buckets.values()].map((g) => ({
    ...g,
    total: formatAtomicToDecimal(g.atomic, ASSET_DECIMALS[g.asset]),
  }));
  groups.sort(
    (a, b) =>
      a.asset.localeCompare(b.asset) ||
      a.direction.localeCompare(b.direction) ||
      OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome)
  );

  return { groups, counted, malformed, duplicates, incomplete: hasMore };
}

/**
 * Scope a loaded history belongs to. The summary is cleared whenever this
 * changes, and a page that resolves for an older scope is discarded.
 */
export function historyScopeKey(input: {
  ethAddress?: string;
  stellarAddress?: string;
  network: 'testnet' | 'mainnet';
}): string {
  return [input.ethAddress?.toLowerCase() ?? '', input.stellarAddress ?? '', input.network].join('|');
}

/** Orders loaded from the coordinator for exactly one scope. */
export interface LoadedHistory {
  scope: string;
  orders: SummaryOrder[];
  hasMore: boolean;
}

/** Start an empty history for `scope`. Used when the wallet or network changes. */
export function resetHistory(scope: string): LoadedHistory {
  return { scope, orders: [], hasMore: false };
}

/**
 * Fold a page into the loaded history. A page requested for another scope —
 * the wallet or network changed while it was in flight — is dropped, so one
 * wallet's orders can never reach another wallet's summary. A page for the
 * first request of a scope (`replace`) replaces what was loaded, so a refresh
 * cannot double count; a later page is appended, de-duplicated by id.
 */
export function acceptHistoryPage(
  current: LoadedHistory,
  page: { scope: string; orders: SummaryOrder[]; hasMore: boolean; replace: boolean }
): LoadedHistory {
  if (page.scope !== current.scope) return current;
  const base = page.replace ? [] : current.orders;
  const known = new Set(base.map((o) => o.id));
  const added = page.orders.filter((o) => !known.has(o.id));
  return { scope: current.scope, orders: [...base, ...added], hasMore: page.hasMore };
}
