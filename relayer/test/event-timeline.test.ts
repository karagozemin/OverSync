import { describe, it, expect } from "vitest";
import {
  buildOrderEventTimeline,
  renderOrderEventTimeline,
  type OrderTimelineEventInput,
} from "../src/event-timeline.js";
import type { EventMessage } from "../src/event-handlers.js";

const ORDER = "0xorder";
const OTHER = "0xother";
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

/** Build an EventMessage-shaped event, payload included on purpose. */
function ev(
  eventId: string,
  eventType: string,
  timestamp: number,
  orderHash: string = ORDER,
  data: unknown = {},
): EventMessage {
  return {
    eventId,
    eventType: eventType as EventMessage["eventType"],
    timestamp,
    data,
    metadata: { orderHash, resolver: "0xresolver" },
  };
}

describe("buildOrderEventTimeline", () => {
  it("filters interleaved orders and sorts chronologically", () => {
    const report = buildOrderEventTimeline(
      [
        ev("evt-3", "order_filled", T0 + 3000),
        ev("evt-x", "order_created", T0 + 500, OTHER),
        ev("evt-1", "order_created", T0 + 1000),
        ev("evt-y", "order_filled", T0 + 2000, OTHER),
        ev("evt-2", "order_filled_partially", T0 + 2000),
      ],
      ORDER,
    );

    expect(report.orderHash).toBe(ORDER);
    expect(report.entries.map((e) => e.eventId)).toEqual(["evt-1", "evt-2", "evt-3"]);
    expect(report.entries.map((e) => e.timestamp)).toEqual([
      new Date(T0 + 1000).toISOString(),
      new Date(T0 + 2000).toISOString(),
      new Date(T0 + 3000).toISOString(),
    ]);
    expect(report.counts).toMatchObject({
      totalEvents: 3,
      uniqueEventIds: 3,
      duplicateDeliveries: 0,
      excludedEvents: 2,
      diagnostics: 2,
    });
    // Delivery order was 3000, 1000, 2000 for this order: two out-of-order.
    expect(report.diagnostics.map((d) => d.code)).toEqual([
      "OUT_OF_ORDER",
      "OUT_OF_ORDER",
    ]);
  });

  it("infers the order from the first event carrying an orderHash", () => {
    const report = buildOrderEventTimeline([
      ev("evt-a", "order_created", T0, OTHER),
      ev("evt-b", "order_created", T0, ORDER),
    ]);
    expect(report.orderHash).toBe(OTHER);
    expect(report.entries.map((e) => e.eventId)).toEqual(["evt-a"]);
    expect(report.counts.excludedEvents).toBe(1);
  });

  it("breaks equal timestamps by event ID, then original position", () => {
    const report = buildOrderEventTimeline(
      [
        ev("evt-b", "order_filled_partially", T0),
        ev("evt-a", "order_created", T0),
        // Same ID and timestamp as evt-b: original relative order is kept.
        ev("evt-b", "progress_update", T0),
      ],
      ORDER,
    );
    expect(report.entries.map((e) => `${e.eventId}:${e.type}`)).toEqual([
      "evt-a:order_created",
      "evt-b:order_filled_partially",
      "evt-b:progress_update",
    ]);
  });

  it("flags a missing intermediate event as an incomplete chain", () => {
    // progress_update is only emitted after a partial fill.
    const report = buildOrderEventTimeline(
      [
        ev("evt-1", "order_created", T0),
        ev("evt-2", "progress_update", T0 + 1000),
      ],
      ORDER,
    );
    expect(report.diagnostics).toEqual([
      {
        code: "INCOMPLETE_CHAIN",
        eventId: "evt-2",
        type: "progress_update",
        missingType: "order_filled_partially",
      },
    ]);
    expect(report.counts.incompleteChains).toBe(1);
  });

  it("flags a fill with no creation, but not a single fill without partials", () => {
    const orphan = buildOrderEventTimeline(
      [ev("evt-1", "order_filled", T0)],
      ORDER,
    );
    expect(orphan.diagnostics).toEqual([
      {
        code: "INCOMPLETE_CHAIN",
        eventId: "evt-1",
        type: "order_filled",
        missingType: "order_created",
      },
    ]);

    const singleFill = buildOrderEventTimeline(
      [
        ev("evt-1", "order_created", T0),
        ev("evt-2", "order_filled", T0 + 1000),
      ],
      ORDER,
    );
    expect(singleFill.diagnostics).toEqual([]);
  });

  it("does not invent predecessors for types without a documented chain", () => {
    const report = buildOrderEventTimeline(
      [
        ev("evt-1", "order_invalid", T0),
        ev("evt-2", "order_balance_change", T0 + 1000),
        ev("evt-3", "recovery", T0 + 2000),
      ],
      ORDER,
    );
    expect(report.diagnostics).toEqual([]);
  });

  it("identifies repeated deliveries by event ID and keeps every delivery", () => {
    const report = buildOrderEventTimeline(
      [
        ev("evt-1", "order_created", T0),
        ev("evt-2", "order_filled_partially", T0 + 1000),
        ev("evt-2", "order_filled_partially", T0 + 1000),
        // Same type and timestamp but a distinct ID is not a duplicate.
        ev("evt-3", "order_filled_partially", T0 + 1000),
        ev("evt-2", "order_filled_partially", T0 + 2000),
      ],
      ORDER,
    );

    expect(report.entries).toHaveLength(5);
    expect(report.counts).toMatchObject({
      totalEvents: 5,
      uniqueEventIds: 3,
      duplicateDeliveries: 2,
    });
    expect(report.diagnostics).toEqual([
      {
        code: "DUPLICATE_DELIVERY",
        eventId: "evt-2",
        type: "order_filled_partially",
        count: 3,
      },
    ]);
    expect(
      report.entries
        .filter((e) => e.eventId === "evt-2")
        .every((e) => e.diagnostics.includes("DUPLICATE_DELIVERY")),
    ).toBe(true);
  });

  it("puts missing/invalid timestamps last and flags each one", () => {
    const events: OrderTimelineEventInput[] = [
      { eventId: "evt-z", eventType: "order_filled", metadata: { orderHash: ORDER } },
      ev("evt-1", "order_created", T0),
      {
        eventId: "evt-a",
        eventType: "order_cancelled",
        timestamp: Number.NaN,
        metadata: { orderHash: ORDER },
      },
      {
        eventId: "evt-m",
        eventType: "secret_shared",
        timestamp: 0,
        metadata: { orderHash: ORDER },
      },
    ];
    const report = buildOrderEventTimeline(events, ORDER);

    // Valid first; the rest by event ID.
    expect(report.entries.map((e) => e.eventId)).toEqual([
      "evt-1",
      "evt-a",
      "evt-m",
      "evt-z",
    ]);
    expect(report.entries.slice(1).map((e) => e.timestamp)).toEqual([
      null,
      null,
      null,
    ]);
    expect(report.counts.missingTimestamps).toBe(3);
    expect(
      report.diagnostics
        .filter((d) => d.code === "MISSING_TIMESTAMP")
        .map((d) => d.eventId),
    ).toEqual(["evt-a", "evt-m", "evt-z"]);
  });

  it("does not mutate or reorder the original input", () => {
    const events = [
      ev("evt-2", "order_filled", T0 + 2000),
      ev("evt-1", "order_created", T0 + 1000),
    ];
    const snapshot = JSON.stringify(events);
    for (const event of events) {
      Object.freeze(event.metadata);
      Object.freeze(event);
    }
    Object.freeze(events);

    const report = buildOrderEventTimeline(events, ORDER);
    expect(report.entries.map((e) => e.eventId)).toEqual(["evt-1", "evt-2"]);
    expect(JSON.stringify(events)).toBe(snapshot);
    expect(events.map((e) => e.eventId)).toEqual(["evt-2", "evt-1"]);
  });

  it("never leaks payloads, secrets, or resolver metadata", () => {
    const secret = "super-secret-preimage";
    const report = buildOrderEventTimeline(
      [
        ev("evt-1", "order_created", T0, ORDER, {
          signature: "0xsignature",
          order: { maker: "0xmaker" },
        }),
        ev("evt-2", "secret_shared", T0 + 1000, ORDER, {
          secret,
          unlockAmount: "123",
        }),
      ],
      ORDER,
    );

    const rendered = renderOrderEventTimeline(report);
    const json = JSON.stringify(report);
    for (const text of [rendered, json]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain("0xsignature");
      expect(text).not.toContain("0xmaker");
      expect(text).not.toContain("0xresolver");
      expect(text).not.toContain("unlockAmount");
    }
    expect(Object.keys(report.entries[0]).sort()).toEqual([
      "diagnostics",
      "eventId",
      "timestamp",
      "type",
    ]);
  });

  it("handles an empty slice", () => {
    const report = buildOrderEventTimeline([], ORDER);
    expect(report.entries).toEqual([]);
    expect(report.diagnostics).toEqual([]);
    expect(report.counts.totalEvents).toBe(0);
    expect(renderOrderEventTimeline(report)).toContain("(no events)");
    expect(renderOrderEventTimeline(report)).toContain("diagnostics: none");
  });
});

describe("renderOrderEventTimeline", () => {
  it("renders compact chronological lines plus diagnostics", () => {
    const events: OrderTimelineEventInput[] = [
      ev("evt-2", "progress_update", T0 + 1000),
      ev("evt-2", "progress_update", T0 + 1000),
      { eventId: "evt-3", eventType: "order_filled", metadata: { orderHash: ORDER } },
    ];
    const rendered = renderOrderEventTimeline(
      buildOrderEventTimeline(events, ORDER),
    );

    expect(rendered.split("\n")).toEqual([
      `order ${ORDER} events=3 unique=2 duplicates=1 excluded=0 diagnostics=4`,
      `${new Date(T0 + 1000).toISOString()} progress_update evt-2 [DUPLICATE_DELIVERY]`,
      `${new Date(T0 + 1000).toISOString()} progress_update evt-2 [DUPLICATE_DELIVERY]`,
      "timestamp=missing order_filled evt-3 [MISSING_TIMESTAMP]",
      "diagnostics:",
      "- DUPLICATE_DELIVERY eventId=evt-2 type=progress_update count=2",
      "- MISSING_TIMESTAMP eventId=evt-3 type=order_filled",
      "- INCOMPLETE_CHAIN eventId=evt-2 type=progress_update missing=order_filled_partially",
      "- INCOMPLETE_CHAIN eventId=evt-3 type=order_filled missing=order_created",
    ]);
  });

  it("renders a clean chain with no diagnostics", () => {
    const rendered = renderOrderEventTimeline(
      buildOrderEventTimeline(
        [
          ev("evt-1", "order_created", T0),
          ev("evt-2", "order_filled_partially", T0 + 1000),
          ev("evt-3", "progress_update", T0 + 1000),
          ev("evt-4", "order_filled", T0 + 2000),
        ],
        ORDER,
      ),
    );
    expect(rendered).toContain("diagnostics=0");
    expect(rendered.endsWith("diagnostics: none")).toBe(true);
  });
});
