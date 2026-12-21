import { describe, it, expect } from "vitest";
import {
  buildExpiryCalendar,
  type ExpiryCalendarInput,
  type ExpiryCalendarOrderInput,
} from "../src/state-machine/expiry-calendar.js";
// Also verify the public re-export surface.
import { buildExpiryCalendar as buildFromStateMachineIndex } from "../src/state-machine/index.js";
import { buildExpiryCalendar as buildFromSdkIndex } from "../src/index.js";

const NOW = 1_700_000_000; // 2023-11-14T22:13:20Z

function order(overrides: Partial<ExpiryCalendarOrderInput> = {}): ExpiryCalendarOrderInput {
  return {
    orderId: "order-1",
    direction: "eth_to_xlm",
    sourceTimelockUnixSeconds: NOW + 3600,
    destinationTimelockUnixSeconds: NOW + 1800,
    sourceLockObserved: true,
    destinationLockObserved: true,
    status: "dst_locked",
    ...overrides,
  };
}

function build(overrides: Partial<ExpiryCalendarInput> = {}) {
  return buildExpiryCalendar({
    orders: [order()],
    nowUnixSeconds: NOW,
    generatedAtUnixSeconds: NOW,
    ...overrides,
  });
}

function codes(result: ReturnType<typeof build>): string[] {
  return result.diagnostics.map((d) => d.code);
}

describe("buildExpiryCalendar milestones", () => {
  it("is re-exported from the state-machine and SDK indexes", () => {
    expect(buildFromStateMachineIndex).toBe(buildExpiryCalendar);
    expect(buildFromSdkIndex).toBe(buildExpiryCalendar);
  });

  it("derives claim deadline at destination expiry and refund at the later expiry", () => {
    const result = build();
    expect(result.diagnostics).toEqual([]);
    expect(result.events.map((e) => [e.kind, e.atUnixSeconds])).toEqual([
      ["destination_claim_deadline", NOW + 1800],
      ["refund_available", NOW + 3600],
    ]);
    expect(result.events[0].atUtc).toBe("2023-11-14T22:43:20.000Z");
    expect(result.events[0].uid).toBe(
      `oversync-order-1-destination_claim_deadline-${NOW + 1800}@oversync.sdk`,
    );
    expect(result.calendar).toContain("BEGIN:VCALENDAR\r\n");
    expect(result.calendar).toContain("DTSTART:20231114T224320Z\r\n");
    expect(result.calendar).toContain("DTSTART:20231114T231320Z\r\n");
    expect(result.calendar).toContain(`DTSTAMP:20231114T221320Z\r\n`);
    expect(result.calendar.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });

  it("uses max(source, destination) for refund even when destination expires later", () => {
    const result = build({
      orders: [
        order({
          direction: "xlm_to_eth",
          sourceTimelockUnixSeconds: NOW + 600,
          destinationTimelockUnixSeconds: NOW + 7200,
        }),
      ],
    });
    const refund = result.events.find((e) => e.kind === "refund_available");
    expect(refund?.atUnixSeconds).toBe(NOW + 7200);
    expect(refund?.description).toMatch(/Refund on Stellar/);
    expect(refund?.description).toMatch(/greater than both timelocks/);
  });

  it("includes milestones at exactly now (not yet expired under existing rules)", () => {
    const result = build({
      orders: [
        order({
          sourceTimelockUnixSeconds: NOW,
          destinationTimelockUnixSeconds: NOW,
        }),
      ],
    });
    expect(result.events).toHaveLength(2);
    expect(codes(result)).not.toContain("milestone_expired");
  });

  it("sorts events across orders by time then orderId", () => {
    const result = build({
      orders: [
        order({ orderId: "b-order" }),
        order({
          orderId: "a-order",
          sourceTimelockUnixSeconds: NOW + 900,
          destinationTimelockUnixSeconds: NOW + 300,
        }),
      ],
    });
    expect(result.events.map((e) => `${e.orderId}:${e.kind}`)).toEqual([
      "a-order:destination_claim_deadline",
      "a-order:refund_available",
      "b-order:destination_claim_deadline",
      "b-order:refund_available",
    ]);
  });
});

describe("buildExpiryCalendar expired and terminal orders", () => {
  it("excludes an expired claim deadline but keeps a future refund milestone", () => {
    const result = build({
      orders: [
        order({
          sourceTimelockUnixSeconds: NOW + 3600,
          destinationTimelockUnixSeconds: NOW - 1,
        }),
      ],
    });
    expect(result.events.map((e) => e.kind)).toEqual(["refund_available"]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "milestone_expired",
        orderId: "order-1",
        kind: "destination_claim_deadline",
      }),
    ]);
  });

  it("excludes both milestones once both timelocks have expired", () => {
    const result = build({
      orders: [
        order({
          sourceTimelockUnixSeconds: NOW - 10,
          destinationTimelockUnixSeconds: NOW - 20,
        }),
      ],
    });
    expect(result.events).toEqual([]);
    expect(result.calendar).not.toContain("BEGIN:VEVENT");
    expect(
      result.diagnostics.filter((d) => d.code === "milestone_expired").map((d) => d.kind),
    ).toEqual(["destination_claim_deadline", "refund_available"]);
  });

  it.each(["completed", "refunded", "failed"] as const)(
    "produces no events for terminal status %s",
    (status) => {
      const result = build({ orders: [order({ status })] });
      expect(result.events).toEqual([]);
      expect(codes(result)).toEqual(["terminal_order"]);
    },
  );

  it("produces no events when terminal is explicitly true", () => {
    const result = build({ orders: [order({ status: "dst_locked", terminal: true })] });
    expect(result.events).toEqual([]);
    expect(codes(result)).toEqual(["terminal_order"]);
  });

  it("does not treat expired status as terminal (it can still be refunded)", () => {
    const result = build({ orders: [order({ status: "expired" })] });
    expect(result.events).toHaveLength(2);
    expect(codes(result)).not.toContain("terminal_order");
  });
});

describe("buildExpiryCalendar missing and invalid data", () => {
  it("reports missing timelocks and derives nothing, without throwing", () => {
    const result = build({
      orders: [
        order({ sourceTimelockUnixSeconds: null, destinationTimelockUnixSeconds: undefined }),
      ],
    });
    expect(result.events).toEqual([]);
    expect(codes(result)).toEqual(
      expect.arrayContaining(["missing_source_timelock", "missing_destination_timelock"]),
    );
  });

  it("still derives the claim deadline when only the source timelock is missing", () => {
    const result = build({ orders: [order({ sourceTimelockUnixSeconds: null })] });
    expect(result.events.map((e) => e.kind)).toEqual(["destination_claim_deadline"]);
    expect(codes(result)).toEqual(["missing_source_timelock"]);
  });

  it.each([Number.NaN, -1, NOW + 0.5, "soon", Number.POSITIVE_INFINITY])(
    "reports invalid timelock %s instead of throwing",
    (bad) => {
      const result = build({
        orders: [
          order({
            destinationTimelockUnixSeconds: bad as number,
          }),
        ],
      });
      expect(result.events).toEqual([]);
      expect(codes(result)).toContain("invalid_destination_timelock");
    },
  );

  it("reports missing and unobserved locks and derives nothing", () => {
    const missing = build({
      orders: [order({ sourceLockObserved: undefined, destinationLockObserved: null })],
    });
    expect(missing.events).toEqual([]);
    expect(codes(missing)).toEqual(
      expect.arrayContaining([
        "missing_source_lock_observed",
        "missing_destination_lock_observed",
      ]),
    );

    const unobserved = build({ orders: [order({ destinationLockObserved: false })] });
    expect(unobserved.events).toEqual([]);
    expect(codes(unobserved)).toEqual(["destination_lock_not_observed"]);
  });

  it("reports missing orderId, direction, and unknown status", () => {
    const result = build({
      orders: [
        order({ orderId: "  " }),
        order({ orderId: "order-2", direction: undefined }),
        order({ orderId: "order-3", direction: "btc_to_xlm" as never }),
        order({ orderId: "order-4", status: "mystery" as never }),
      ],
    });
    expect(result.events).toEqual([]);
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        "missing_order_id",
        "missing_direction",
        "invalid_direction",
        "invalid_status",
      ]),
    );
  });

  it("reports invalid now / generatedAt without throwing", () => {
    const badNow = build({ nowUnixSeconds: Number.NaN });
    expect(badNow.events).toEqual([]);
    expect(codes(badNow)).toContain("invalid_now");
    expect(badNow.calendar).toContain("BEGIN:VCALENDAR");

    const badGenerated = build({ generatedAtUnixSeconds: -5 });
    expect(badGenerated.events).toHaveLength(2);
    expect(codes(badGenerated)).toEqual(["invalid_generated_at"]);
    // DTSTAMP falls back to now.
    expect(badGenerated.calendar).toContain("DTSTAMP:20231114T221320Z");
  });
});

describe("buildExpiryCalendar determinism and duplicates", () => {
  it("produces byte-identical output for repeated exports of the same input", () => {
    const input: ExpiryCalendarInput = {
      orders: [order(), order({ orderId: "order-2", label: "Second" })],
      nowUnixSeconds: NOW,
      generatedAtUnixSeconds: NOW + 42,
    };
    const first = buildExpiryCalendar(input);
    const second = buildExpiryCalendar(input);
    expect(second).toEqual(first);
    expect(second.calendar).toBe(first.calendar);
  });

  it("defaults DTSTAMP to nowUnixSeconds", () => {
    const result = buildExpiryCalendar({ orders: [order()], nowUnixSeconds: NOW });
    expect(result.calendar).toContain("DTSTAMP:20231114T221320Z");
  });

  it("de-duplicates duplicate orders by stable UID", () => {
    const single = build();
    const duplicated = build({ orders: [order(), order(), order()] });
    expect(duplicated.events).toEqual(single.events);
    expect(duplicated.calendar).toBe(single.calendar);
    expect(
      duplicated.diagnostics.filter((d) => d.code === "duplicate_event").map((d) => d.kind),
    ).toEqual(["destination_claim_deadline", "refund_available"]);
  });

  it("resolves conflicting duplicates independently of input order", () => {
    const a = order({ label: "Alpha" });
    const b = order({ label: "Beta" });
    const forward = build({ orders: [a, b] });
    const reversed = build({ orders: [b, a] });
    expect(forward.events).toHaveLength(2);
    expect(reversed.calendar).toBe(forward.calendar);
    expect(reversed.events).toEqual(forward.events);
  });

  it("is unaffected by process timezone changes", () => {
    const originalTz = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      const newYork = build();
      process.env.TZ = "Asia/Tokyo";
      const tokyo = build();
      process.env.TZ = "UTC";
      const utc = build();
      expect(tokyo.calendar).toBe(newYork.calendar);
      expect(utc.calendar).toBe(newYork.calendar);
      expect(newYork.calendar).toContain("DTSTART:20231114T224320Z");
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe("buildExpiryCalendar escaping and privacy", () => {
  it("escapes commas, semicolons, backslashes, and newlines in orderId and label", () => {
    const result = build({
      orders: [
        order({
          orderId: "ord,er;1\\x",
          label: "Hello, world; back\\slash\nBEGIN:VEVENT",
        }),
      ],
    });
    expect(result.events).toHaveLength(2);
    // The injected newline must not create extra calendar components:
    // exactly two physical BEGIN:VEVENT lines (the label text is escaped).
    expect(
      result.calendar.split("\r\n").filter((line) => line === "BEGIN:VEVENT"),
    ).toHaveLength(2);
    const unfolded = result.calendar.replace(/\r\n /g, "");
    expect(unfolded).toContain("Hello\\, world\\; back\\\\slash\\nBEGIN:VEVENT");
    expect(unfolded).toContain("ord\\,er\\;1\\\\x");
    // UID percent-encodes the special characters instead of emitting them raw.
    expect(result.events[0].uid).toContain("ord%2Cer%3B1%5Cx");
    expect(result.calendar).not.toContain("\nBEGIN:VEVENT\r\nUID:evil");
  });

  it("folds long lines to at most 75 octets without splitting characters", () => {
    const result = build({
      orders: [order({ label: "é🚀".repeat(60) })],
    });
    const encoder = new TextEncoder();
    for (const line of result.calendar.split("\r\n")) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
      expect(line.endsWith(" ")).toBe(false);
    }
    // Unfolding restores the summary.
    const unfolded = result.calendar.replace(/\r\n /g, "");
    expect(unfolded).toContain(`SUMMARY:OverSync claim deadline — ${"é🚀".repeat(60)}`);
  });

  it("never copies non-whitelisted (private) fields into the export", () => {
    const withSecrets = {
      ...order(),
      secret: "super-secret-preimage",
      preimage: "0xdeadbeef",
      beneficiary: "GSECRETADDRESS",
      amount: "123456789",
    } as ExpiryCalendarOrderInput;
    const result = build({ orders: [withSecrets] });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("super-secret-preimage");
    expect(serialized).not.toContain("0xdeadbeef");
    expect(serialized).not.toContain("GSECRETADDRESS");
    expect(serialized).not.toContain("123456789");
  });
});
