import { describe, it, expect } from "vitest";
import {
  comparePlans,
  renderPlanComparison,
  type FillPlan,
  type PlanComparison,
  type PlanComparisonIssue,
  type Direction
} from "../src/planner/index.js";

const SAFE_INTEGER_EXCEEDING = 2n ** 53n + 123456789012345n;

function makePlan(
  overrides: {
    direction?: Direction;
    orderId?: string;
    amount?: bigint;
    safetyDeposit?: bigint;
    token?: string;
    timelockSeconds?: bigint;
  } = {}
): FillPlan {
  return {
    source: {
      sourceChain: "ethereum",
      orderId: overrides.orderId ?? "order-001",
      sender: "0xSender",
      beneficiary: "0xBeneficiary",
      token: "0xToken",
      amount: overrides.amount ?? 1000n,
      safetyDeposit: overrides.safetyDeposit ?? 100n,
      hashlock: "0x" + "a".repeat(64),
      timelock: 2_000_000_000n
    },
    destination: {
      destinationChain: "stellar",
      beneficiary: "0xBeneficiary",
      refundAddress: "0xRefund",
      token: overrides.token ?? "0xDestToken",
      amount: overrides.amount ?? 1000n,
      safetyDeposit: overrides.safetyDeposit ?? 100n,
      hashlock: "0x" + "a".repeat(64),
      timelockSeconds: overrides.timelockSeconds ?? 3600n
    },
    direction: overrides.direction ?? "eth_to_xlm"
  };
}

describe("comparePlans", () => {
  it("reports identical plans with no differences", () => {
    const a = makePlan();
    const b = makePlan();
    const result = comparePlans(a, b);

    expect(result.ok).toBe(true);
    expect(result.identical).toBe(true);
    expect(result.differences).toEqual([]);
    expect(renderPlanComparison(result)).toBe("fill plans are identical");
  });

  it("detects a one-unit change beyond safe-integer precision exactly", () => {
    const big = SAFE_INTEGER_EXCEEDING;
    const a = makePlan({ amount: big });
    const b = makePlan({ amount: big + 1n });
    const result = comparePlans(a, b) as Extract<
      PlanComparison,
      { ok: true; identical: false }
    >;

    expect(result.ok).toBe(true);
    expect(result.identical).toBe(false);
    expect(result.differences).toEqual([
      {
        field: "destination.amount",
        planA: String(big),
        planB: String(big + 1n)
      } as PlanComparisonIssue
    ]);
    const text = renderPlanComparison(result);
    expect(text).toContain("destination.amount");
    expect(text).toContain(String(big));
    expect(text).toContain(String(big + 1n));
  });

  it("detects differences in safety deposit, asset, and relative deadline", () => {
    const a = makePlan({
      amount: 1000n,
      safetyDeposit: 100n,
      token: "0xDestToken",
      timelockSeconds: 3600n
    });
    const b = makePlan({
      amount: 1000n,
      safetyDeposit: 200n,
      token: "0xOtherToken",
      timelockSeconds: 7200n
    });
    const result = comparePlans(a, b) as Extract<
      PlanComparison,
      { ok: true; identical: false }
    >;

    expect(result.identical).toBe(false);
    expect(result.differences.map((d) => d.field)).toEqual([
      "destination.safetyDeposit",
      "destination.asset",
      "destination.relativeDeadline"
    ]);
  });

  it("distinguishes plans referring to different source orders", () => {
    const result = comparePlans(makePlan({ orderId: "order-001" }), makePlan({ orderId: "order-002" }));

    expect(result.ok).toBe(false);
    if (result.ok === false) {
      expect(result.code).toBe("PLANS_REFER_TO_DIFFERENT_ORDERS");
      expect(result.error).toContain("order-001");
      expect(result.error).toContain("order-002");
    }
  });

  it("distinguishes plans referring to different directions", () => {
    const result = comparePlans(makePlan({ direction: "eth_to_xlm" }), makePlan({ direction: "xlm_to_eth" }));

    expect(result.ok).toBe(false);
    if (result.ok === false) {
      expect(result.code).toBe("PLANS_REFER_TO_DIFFERENT_ORDERS");
    }
  });

  it("reports malformed input for a non-plan value", () => {
    for (const bad of [null, "not a plan", 42, { source: {}, destination: {} }]) {
      const result = comparePlans(bad, makePlan());
      expect(result.ok).toBe(false);
      if (result.ok === false) {
        expect(result.code).toBe("MALFORMED_INPUT");
      }
    }
  });

  it("reports a difference when the destination amount is missing", () => {
    const a = {
      ...makePlan(),
      destination: { ...makePlan().destination, amount: undefined as unknown as bigint }
    };
    const result = comparePlans(a, makePlan()) as Extract<
      PlanComparison,
      { ok: true; identical: false }
    >;

    expect(result.ok).toBe(true);
    expect(result.identical).toBe(false);
    expect(result.differences.map((d) => d.field)).toContain("destination.amount");
  });

  it("produces stable JSON output", () => {
    const a = makePlan({ amount: 1000n });
    const b = makePlan({ amount: 2000n });
    const result = comparePlans(a, b);
    const json = JSON.stringify(result);

    // Same input yields byte-identical output every time.
    expect(JSON.stringify(comparePlans(a, b))).toBe(json);
    expect(json).toContain("destination.amount");
    expect(json).toContain("1000");
    expect(json).toContain("2000");
  });
});
