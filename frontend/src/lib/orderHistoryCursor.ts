/**
 * Client half of the transaction-history pagination contract.
 *
 * The cursor is minted and validated by the coordinator
 * (`coordinator/src/server/routes/cursor-utils.ts`) and is opaque here: this
 * module never decodes, rebuilds, or increments it. It only echoes back the
 * exact `nextCursor` string the coordinator returned, and only *after* that
 * page has been folded into the list.
 *
 * If this file ever grows its own idea of what "the next page" is, the two
 * halves disagree and orders start disappearing or repeating.
 */

export interface HistoryPage {
  orders: unknown[];
  nextCursor: string | null;
  hasMore: boolean;
  count: number;
}

export class HistoryRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'HistoryRequestError';
  }
}

/**
 * Build the history query string. `cursor` must be a token the coordinator
 * previously issued for this same user and network.
 */
export function buildHistoryQuery(input: {
  ethAddress?: string;
  stellarAddress?: string;
  network: 'testnet' | 'mainnet';
  limit?: number;
  cursor?: string | null;
  /** Inclusive lower bound, Unix seconds. */
  from?: number | null;
  /** Exclusive upper bound, Unix seconds. */
  to?: number | null;
}): string {
  const params = new URLSearchParams();
  if (input.ethAddress) params.set('eth', input.ethAddress);
  if (input.stellarAddress) params.set('stellar', input.stellarAddress);
  params.set('network', input.network);
  params.set('limit', String(input.limit ?? 20));
  if (input.cursor) params.set('cursor', input.cursor);
  if (typeof input.from === 'number') params.set('from', String(input.from));
  if (typeof input.to === 'number') params.set('to', String(input.to));
  return params.toString();
}

/**
 * Date-range helpers for transaction history.
 *
 * The UI lets the user pick inclusive local calendar dates (`YYYY-MM-DD`).
 * The coordinator filters on UTC Unix seconds with a half-open interval:
 * `created_at >= from` and `created_at < to`. A local day is not always 24
 * hours long (DST transitions make it 23 or 25 hours), so the upper bound is
 * computed as local midnight of the *next* calendar day, not `from + 86400`.
 */
export interface UnixDateRange {
  from?: number;
  to?: number;
}

export interface ParsedDateRange {
  /** Present only when the input is valid and at least one date is set. */
  range: UnixDateRange | null;
  /** User-facing validation message, or null when valid. */
  error: string | null;
  /** True when at least one date field has a value. */
  active: boolean;
}

const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse a strict `YYYY-MM-DD` calendar date as local midnight. */
export function parseLocalCalendarDate(value: string): Date | null {
  const match = LOCAL_DATE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

/**
 * Translate inclusive local calendar dates into a validated half-open UTC
 * interval in Unix seconds.
 */
export function localDateRangeToUnix(input: {
  fromDate?: string | null;
  toDate?: string | null;
}): ParsedDateRange {
  const fromRaw = (input.fromDate ?? '').trim();
  const toRaw = (input.toDate ?? '').trim();
  const active = fromRaw.length > 0 || toRaw.length > 0;
  if (!active) return { range: null, error: null, active: false };

  let from: Date | null = null;
  let to: Date | null = null;
  if (fromRaw) {
    from = parseLocalCalendarDate(fromRaw);
    if (!from) {
      return { range: null, error: 'From date is not a valid calendar date.', active };
    }
  }
  if (toRaw) {
    to = parseLocalCalendarDate(toRaw);
    if (!to) {
      return { range: null, error: 'To date is not a valid calendar date.', active };
    }
  }
  if (from && to && from.getTime() > to.getTime()) {
    return { range: null, error: 'From date must be on or before to date.', active };
  }

  const range: UnixDateRange = {};
  if (from) {
    const y = from.getFullYear();
    const m = from.getMonth();
    const d = from.getDate();
    range.from = Math.floor(new Date(y, m, d).getTime() / 1000);
  }
  if (to) {
    const y = to.getFullYear();
    const m = to.getMonth();
    const d = to.getDate();
    // Local midnight of the next calendar day; handles 23h/25h DST days.
    range.to = Math.floor(new Date(y, m, d + 1).getTime() / 1000);
  }
  return { range, error: null, active: true };
}

/** True when `timestampMs` falls inside the half-open Unix-second range. */
export function isWithinDateRange(
  timestampMs: number,
  range: UnixDateRange | null | undefined
): boolean {
  if (!range) return true;
  const seconds = timestampMs / 1000;
  if (typeof range.from === 'number' && seconds < range.from) return false;
  if (typeof range.to === 'number' && seconds >= range.to) return false;
  return true;
}

/** Filter transactions by their `timestamp` (milliseconds) against a range. */
export function filterTransactionsByDateRange<T extends { timestamp: number }>(
  items: T[],
  range: UnixDateRange | null | undefined
): T[] {
  if (!range) return items;
  return items.filter((item) => isWithinDateRange(item.timestamp, range));
}

/**
 * Read a history response, or throw a `HistoryRequestError` carrying the
 * coordinator's own reason so the UI can show it instead of a short list.
 */
export function readHistoryPage(body: unknown): HistoryPage {
  const orders = Array.isArray((body as any)?.transactions) ? (body as any).transactions : [];
  const pagination = (body as any)?.pagination ?? {};
  const nextCursor = typeof pagination.nextCursor === 'string' ? pagination.nextCursor : null;
  return {
    orders,
    nextCursor,
    hasMore: Boolean(pagination.hasMore) && nextCursor !== null,
    count: typeof pagination.count === 'number' ? pagination.count : orders.length,
  };
}

/** Turn a non-OK response into an error the UI can render verbatim. */
export function historyErrorFromResponse(status: number, body: unknown): HistoryRequestError {
  const payload = (body ?? {}) as { error?: string; message?: string; reason?: string };
  if (payload.error === 'invalid_cursor') {
    return new HistoryRequestError(
      payload.message ?? 'The pagination cursor was rejected by the coordinator.',
      status,
      payload.reason ?? 'invalid_cursor'
    );
  }
  return new HistoryRequestError(
    payload.message ?? `Coordinator returned ${status}`,
    status,
    payload.error
  );
}

type Identified = { id: string };

/**
 * Fold a freshly fetched page into everything already on screen.
 *
 * Keyed by order id, so a row that shifted between pages appears once. Later
 * pages win: the coordinator's copy is fresher than the local cache.
 */
export function mergeHistoryPage<T extends Identified>(...pages: T[][]): T[] {
  const byId = new Map<string, T>();
  for (const page of pages) {
    for (const order of page) {
      if (order && typeof order.id === 'string' && order.id) byId.set(order.id, order);
    }
  }
  return Array.from(byId.values());
}
