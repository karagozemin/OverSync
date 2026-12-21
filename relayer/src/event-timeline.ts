/**
 * @fileoverview Offline order event timeline builder (issue #558)
 * @description Pure, dependency-free helper that turns a raw slice of
 * delivered events into a compact chronological report for ONE order.
 *
 * It never reads event payloads (`data`), resolver/chain metadata, or any
 * other field beyond `eventId`, `eventType`, `timestamp`, and
 * `metadata.orderHash`, so neither the report object nor its rendered form
 * can leak raw payloads or secrets (e.g. `secret_shared` preimages or order
 * signatures). The input array and its events are not mutated or sorted in
 * place.
 *
 * This module intentionally has no imports: `event-handlers.ts` transitively
 * pulls in the orders service and the relayer entrypoint, which an offline
 * diagnostic tool must not do. The input type below is structurally
 * compatible with `EventMessage` from `event-handlers.ts`, and the known
 * event-type literals mirror its `EventType` enum values.
 */

/** Event-type literals mirroring `EventType` in `event-handlers.ts`. */
export type OrderTimelineKnownEventType =
  | 'order_created'
  | 'order_invalid'
  | 'order_balance_change'
  | 'order_allowance_change'
  | 'order_filled'
  | 'order_filled_partially'
  | 'order_cancelled'
  | 'secret_shared'
  | 'progress_update'
  | 'recommendation_generated'
  | 'fragment_ready'
  | 'recovery';

/**
 * Minimal structural view of an `EventMessage`. `data` is deliberately not
 * part of this type: payloads are never inspected. `timestamp`/`metadata`
 * are optional because offline slices may carry missing or invalid values
 * even though the live type requires them.
 */
export interface OrderTimelineEventInput {
  readonly eventId: string;
  readonly eventType: OrderTimelineKnownEventType | (string & {});
  readonly timestamp?: number | null;
  readonly metadata?: {
    readonly orderHash?: string;
  } | null;
}

/** Stable diagnostic codes emitted by {@link buildOrderEventTimeline}. */
export type OrderTimelineDiagnosticCode =
  | 'DUPLICATE_DELIVERY'
  | 'MISSING_TIMESTAMP'
  | 'INCOMPLETE_CHAIN'
  | 'OUT_OF_ORDER';

export interface OrderTimelineEntry {
  eventId: string;
  type: string;
  /** ISO-8601 timestamp, or `null` when missing/invalid. */
  timestamp: string | null;
  /** Per-entry diagnostic codes, in the order they were detected. */
  diagnostics: OrderTimelineDiagnosticCode[];
}

export interface OrderTimelineDiagnostic {
  code: OrderTimelineDiagnosticCode;
  /** Event the diagnostic is anchored to, when applicable. */
  eventId?: string;
  /** Event type the diagnostic is about, when applicable. */
  type?: string;
  /** For `INCOMPLETE_CHAIN`: the required predecessor type that is absent. */
  missingType?: string;
  /** For `DUPLICATE_DELIVERY`: total deliveries seen for the event ID. */
  count?: number;
}

export interface OrderTimelineCounts {
  /** Events for the selected order (all deliveries, duplicates included). */
  totalEvents: number;
  uniqueEventIds: number;
  /** Extra deliveries beyond the first for each repeated event ID. */
  duplicateDeliveries: number;
  /** Input events belonging to other orders (or to no order). */
  excludedEvents: number;
  missingTimestamps: number;
  incompleteChains: number;
  outOfOrder: number;
  diagnostics: number;
}

export interface OrderEventTimelineReport {
  orderHash: string | null;
  entries: OrderTimelineEntry[];
  diagnostics: OrderTimelineDiagnostic[];
  counts: OrderTimelineCounts;
}

/**
 * Required direct predecessors, derived conservatively from the lifecycle
 * actually emitted/documented in `event-handlers.ts`:
 *
 * - Partial fills, fills, cancellations, secret shares, and fragment-ready
 *   notifications all presuppose a created order (the handlers emit
 *   `order_created` before `order_filled_partially`/`order_filled`, and the
 *   secret/fragment payloads reference fragments of a created order).
 *   A single (non-partial) fill is valid, so `order_filled` does NOT
 *   require `order_filled_partially`.
 * - `progress_update` is only emitted immediately after a partial fill, so
 *   it requires `order_filled_partially` (which itself requires creation).
 * - `order_invalid`, balance/allowance changes, recommendations, and
 *   recovery events have no documented required predecessor here (an order
 *   can be observed invalid or changed without this relayer having seen its
 *   creation), so they are never flagged as incomplete chains.
 */
export const ORDER_EVENT_PREDECESSORS: Readonly<
  Partial<Record<OrderTimelineKnownEventType, readonly OrderTimelineKnownEventType[]>>
> = {
  order_filled_partially: ['order_created'],
  progress_update: ['order_filled_partially'],
  order_filled: ['order_created'],
  order_cancelled: ['order_created'],
  secret_shared: ['order_created'],
  fragment_ready: ['order_created'],
};

/** A timestamp is usable only as a finite, positive epoch-millisecond value. */
function validTimestamp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : value;
}

interface IndexedEvent {
  eventId: string;
  type: string;
  timestampMs: number | null;
  /** Position in the original input, for stable tie-breaking. */
  index: number;
  codes: OrderTimelineDiagnosticCode[];
}

/**
 * Build a chronological timeline report for one order.
 *
 * Ordering: valid timestamp ascending (missing/invalid last), then event ID
 * lexicographically (code-unit order), then original input position.
 *
 * Diagnostics:
 * - `DUPLICATE_DELIVERY`: the same event ID delivered more than once (one
 *   diagnostic per repeated ID, `count` = total deliveries; all deliveries
 *   stay in the timeline). Distinct IDs of the same type/timestamp are not
 *   duplicates.
 * - `MISSING_TIMESTAMP`: timestamp absent or not a finite positive number.
 * - `INCOMPLETE_CHAIN`: an event type is present but a required predecessor
 *   type (see {@link ORDER_EVENT_PREDECESSORS}) is absent for this order
 *   (one diagnostic per present-type/missing-predecessor pair).
 * - `OUT_OF_ORDER`: in the original delivery order, a valid timestamp is
 *   earlier than the latest valid timestamp already seen for this order.
 *
 * @param events Raw delivered events; may interleave other orders. Not mutated.
 * @param orderHash Order to report on. When omitted, the first defined
 *   `metadata.orderHash` in the input is used; if no event carries one, all
 *   events are treated as the (unidentified) order's slice.
 */
export function buildOrderEventTimeline(
  events: readonly OrderTimelineEventInput[],
  orderHash?: string,
): OrderEventTimelineReport {
  const selectedOrderHash: string | null =
    orderHash ??
    events.find((event) => typeof event.metadata?.orderHash === 'string')
      ?.metadata?.orderHash ??
    null;

  const selected: IndexedEvent[] = [];
  let excludedEvents = 0;
  events.forEach((event, index) => {
    const eventOrderHash = event.metadata?.orderHash;
    const belongs =
      selectedOrderHash === null
        ? true
        : eventOrderHash === selectedOrderHash;
    if (!belongs) {
      excludedEvents += 1;
      return;
    }
    selected.push({
      eventId: event.eventId,
      type: event.eventType,
      timestampMs: validTimestamp(event.timestamp),
      index,
      codes: [],
    });
  });

  // Delivery-order diagnostics, evaluated before sorting.
  const deliveriesById = new Map<string, IndexedEvent[]>();
  let latestSeenMs: number | null = null;
  for (const item of selected) {
    const group = deliveriesById.get(item.eventId);
    if (group) {
      group.push(item);
    } else {
      deliveriesById.set(item.eventId, [item]);
    }
    if (item.timestampMs === null) {
      item.codes.push('MISSING_TIMESTAMP');
    } else {
      if (latestSeenMs !== null && item.timestampMs < latestSeenMs) {
        item.codes.push('OUT_OF_ORDER');
      }
      if (latestSeenMs === null || item.timestampMs > latestSeenMs) {
        latestSeenMs = item.timestampMs;
      }
    }
  }

  const duplicateGroups = [...deliveriesById.values()].filter(
    (group) => group.length > 1,
  );
  for (const group of duplicateGroups) {
    for (const item of group) {
      item.codes.push('DUPLICATE_DELIVERY');
    }
  }

  // Chronological order on a copy; the caller's array is untouched.
  const sorted = [...selected].sort((a, b) => {
    if (a.timestampMs === null || b.timestampMs === null) {
      if (a.timestampMs !== b.timestampMs) {
        return a.timestampMs === null ? 1 : -1;
      }
    } else if (a.timestampMs !== b.timestampMs) {
      return a.timestampMs - b.timestampMs;
    }
    if (a.eventId !== b.eventId) {
      return a.eventId < b.eventId ? -1 : 1;
    }
    return a.index - b.index;
  });

  const entries: OrderTimelineEntry[] = sorted.map((item) => ({
    eventId: item.eventId,
    type: item.type,
    timestamp:
      item.timestampMs === null
        ? null
        : new Date(item.timestampMs).toISOString(),
    diagnostics: [...item.codes],
  }));

  // Diagnostics in a stable order: duplicates by event ID, missing
  // timestamps in timeline order, incomplete chains in predecessor-map
  // order, out-of-order in delivery order.
  const diagnostics: OrderTimelineDiagnostic[] = [];

  const duplicateDiagnostics = duplicateGroups
    .map((group) => {
      const firstInTimeline = sorted.find((item) => item.eventId === group[0].eventId);
      return {
        code: 'DUPLICATE_DELIVERY' as const,
        eventId: group[0].eventId,
        type: firstInTimeline?.type ?? group[0].type,
        count: group.length,
      };
    })
    .sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
  diagnostics.push(...duplicateDiagnostics);

  for (const item of sorted) {
    if (item.timestampMs === null) {
      diagnostics.push({
        code: 'MISSING_TIMESTAMP',
        eventId: item.eventId,
        type: item.type,
      });
    }
  }

  const presentTypes = new Set(selected.map((item) => item.type));
  let incompleteChains = 0;
  for (const [type, predecessors] of Object.entries(ORDER_EVENT_PREDECESSORS)) {
    if (!presentTypes.has(type) || !predecessors) {
      continue;
    }
    for (const missingType of predecessors) {
      if (presentTypes.has(missingType)) {
        continue;
      }
      incompleteChains += 1;
      const anchor = sorted.find((item) => item.type === type);
      diagnostics.push({
        code: 'INCOMPLETE_CHAIN',
        eventId: anchor?.eventId,
        type,
        missingType,
      });
    }
  }

  let outOfOrder = 0;
  for (const item of selected) {
    if (item.codes.includes('OUT_OF_ORDER')) {
      outOfOrder += 1;
      diagnostics.push({
        code: 'OUT_OF_ORDER',
        eventId: item.eventId,
        type: item.type,
      });
    }
  }

  const missingTimestamps = selected.filter(
    (item) => item.timestampMs === null,
  ).length;
  const duplicateDeliveries = duplicateGroups.reduce(
    (sum, group) => sum + (group.length - 1),
    0,
  );

  return {
    orderHash: selectedOrderHash,
    entries,
    diagnostics,
    counts: {
      totalEvents: selected.length,
      uniqueEventIds: deliveriesById.size,
      duplicateDeliveries,
      excludedEvents,
      missingTimestamps,
      incompleteChains,
      outOfOrder,
      diagnostics: diagnostics.length,
    },
  };
}

/** Print identifiers raw when safe, JSON-escaped otherwise (one line each). */
function formatToken(value: string): string {
  return /^[A-Za-z0-9._:\/-]+$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Render a report as compact plain text: one line per event in chronological
 * order, then one line per diagnostic. Contains only order hash, event IDs,
 * types, timestamps, counts, and diagnostic codes — never payload data.
 */
export function renderOrderEventTimeline(
  report: OrderEventTimelineReport,
): string {
  const { counts } = report;
  const lines: string[] = [
    `order ${report.orderHash === null ? '(unknown)' : formatToken(report.orderHash)}` +
      ` events=${counts.totalEvents} unique=${counts.uniqueEventIds}` +
      ` duplicates=${counts.duplicateDeliveries} excluded=${counts.excludedEvents}` +
      ` diagnostics=${counts.diagnostics}`,
  ];

  if (report.entries.length === 0) {
    lines.push('(no events)');
  }
  for (const entry of report.entries) {
    const when = entry.timestamp ?? 'timestamp=missing';
    const codes =
      entry.diagnostics.length > 0 ? ` [${entry.diagnostics.join(',')}]` : '';
    lines.push(
      `${when} ${formatToken(entry.type)} ${formatToken(entry.eventId)}${codes}`,
    );
  }

  if (report.diagnostics.length === 0) {
    lines.push('diagnostics: none');
  } else {
    lines.push('diagnostics:');
    for (const diagnostic of report.diagnostics) {
      const parts = [`- ${diagnostic.code}`];
      if (diagnostic.eventId !== undefined) {
        parts.push(`eventId=${formatToken(diagnostic.eventId)}`);
      }
      if (diagnostic.type !== undefined) {
        parts.push(`type=${formatToken(diagnostic.type)}`);
      }
      if (diagnostic.missingType !== undefined) {
        parts.push(`missing=${formatToken(diagnostic.missingType)}`);
      }
      if (diagnostic.count !== undefined) {
        parts.push(`count=${diagnostic.count}`);
      }
      lines.push(parts.join(' '));
    }
  }

  return lines.join('\n');
}
