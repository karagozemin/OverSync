import { describe, it, expect } from "vitest";
import {
  classifyRefundWindow,
  type RefundWindowInput
} from "../src/state-machine/refund-timeline.js";

const NOW = 1_700_000_000;

function make(overrides: Partial<RefundWindowInput>): RefundWindowInput {
  return {
    direction: "eth_to_xlm",
    sourceTimelockUnixSeconds: NOW + 3600,
    destinationTimelockUnixSeconds: NOW + 1800,
    sourceLockObserved: true,
    destinationLockObserved: true,
    nowUnixSeconds: NOW,
    ...overrides
  };
}

describe("classifyRefundWindow", () => {
  describe("both directions", () => {
    it("classifies an eth_to_xlm order with expired timelocks as currently-eligible", () => {
      const result = classifyRefundWindow(
        make({
          sourceTimelockUnixSeconds: NOW - 1,
          destinationTimelockUnixSeconds: NOW - 1
        })
      );
      expect(result.window).toBe("currently-eligible");
      expect(result.timeline.state).toBe("refundable");
      expect(result.timeline.isReadonly).toBe(true);
    });

    it("classifies an xlm_to_eth order with expired timelocks as currently-eligible", () => {
      const result = classifyRefundWindow(
        make({
          direction: "xlm_to_eth",
          sourceTimelockUnixSeconds: NOW - 1,
          destinationTimelockUnixSeconds: NOW - 1
        })
      );
      expect(result.window).toBe("currently-eligible");
      expect(result.timeline.state).toBe("refundable");
    });

    it("classifies an order whose timelocks are still open as upcoming", () => {
      const result = classifyRefundWindow(make());
      expect(result.window).toBe("upcoming");
      expect(result.timeline.state).toBe("claimable");
    });
  });

  describe("exact boundaries", () => {
    it("is not refundable at the exact source timelock second", () => {
      const result = classifyRefundWindow(
        make({
          sourceTimelockUnixSeconds: NOW,
          destinationTimelockUnixSeconds: NOW - 1
        })
      );
      // `now > timelock` is strict, so at the exact second the source lock is
      // not yet expired → not refundable → upcoming.
      expect(result.window).toBe("upcoming");
      expect(result.timeline.state).toBe("waiting");
    });

    it("is not refundable at the exact destination timelock second", () => {
      const result = classifyRefundWindow(
        make({
          sourceTimelockUnixSeconds: NOW - 1,
          destinationTimelockUnixSeconds: NOW
        })
      );
      expect(result.window).toBe("upcoming");
    });

    it("becomes currently-eligible one second after the source timelock expires", () => {
      const result = classifyRefundWindow(
        make({
          sourceTimelockUnixSeconds: NOW - 1,
          destinationTimelockUnixSeconds: NOW - 1
        })
      );
      expect(result.window).toBe("currently-eligible");
    });

    it("moves from upcoming to currently-eligible as the fake clock passes both deadlines", () => {
      const base = make({
        sourceTimelockUnixSeconds: NOW + 100,
        destinationTimelockUnixSeconds: NOW + 50
      });
      // Before either deadline: upcoming.
      expect(classifyRefundWindow({ ...base, nowUnixSeconds: NOW }).window).toBe(
        "upcoming"
      );
      // After the destination deadline but before the source deadline: still
      // not refundable (both must expire).
      expect(
        classifyRefundWindow({ ...base, nowUnixSeconds: NOW + 75 }).window
      ).toBe("upcoming");
      // After both deadlines: currently-eligible.
      expect(
        classifyRefundWindow({ ...base, nowUnixSeconds: NOW + 200 }).window
      ).toBe("currently-eligible");
    });
  });

  describe("incomplete timestamps", () => {
    it("returns unknown when the source timelock is missing", () => {
      const result = classifyRefundWindow(
        make({ sourceTimelockUnixSeconds: undefined })
      );
      expect(result.window).toBe("unknown");
    });

    it("returns unknown when the destination timelock is missing", () => {
      const result = classifyRefundWindow(
        make({ destinationTimelockUnixSeconds: undefined })
      );
      expect(result.window).toBe("unknown");
    });

    it("returns unknown when a chain lock has not been observed", () => {
      const result = classifyRefundWindow(
        make({ destinationLockObserved: false })
      );
      expect(result.window).toBe("unknown");
    });

    it("still reports unknown even when both timelocks are long expired", () => {
      const result = classifyRefundWindow(
        make({
          sourceTimelockUnixSeconds: NOW - 1,
          destinationTimelockUnixSeconds: NOW - 1,
          sourceLockObserved: false
        })
      );
      expect(result.window).toBe("unknown");
    });
  });
});
