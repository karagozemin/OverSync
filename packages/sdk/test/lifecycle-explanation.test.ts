import { describe, it, expect } from "vitest";
import {
  explainOrderLifecycle,
  nextStatesOf,
  type OrderStatus,
  type OrderTransitionSummary
} from "../src/state-machine/index.js";

function step(
  from: OrderStatus | null,
  to: OrderStatus,
  timestamp: number
): OrderTransitionSummary {
  return { from, to, timestamp, txHash: null, category: to };
}

const T = 1_700_000_000;

describe("explainOrderLifecycle", () => {
  it("accepts a complete happy-path transfer", () => {
    const steps = [
      step(null, "announced", T),
      step("announced", "src_locked", T + 1),
      step("src_locked", "dst_locked", T + 2),
      step("dst_locked", "secret_revealed", T + 3),
      step("secret_revealed", "completed", T + 4)
    ];

    const result = explainOrderLifecycle(steps);

    expect(result.valid).toBe(true);
    expect(result.failure).toBeNull();
    expect(result.acceptedPrefix).toHaveLength(5);
    expect(result.lastValidStatus).toBe("completed");
    expect(result.stepCount).toBe(5);
  });

  it("handles an empty sequence explicitly", () => {
    const result = explainOrderLifecycle([]);

    expect(result).toEqual({
      valid: true,
      acceptedPrefix: [],
      lastValidStatus: null,
      failure: null,
      stepCount: 0
    });
  });

  it("handles the initial null source explicitly", () => {
    const skippedCreation = explainOrderLifecycle([
      step(null, "src_locked", T)
    ]);

    expect(skippedCreation.valid).toBe(false);
    expect(skippedCreation.lastValidStatus).toBeNull();
    expect(skippedCreation.acceptedPrefix).toEqual([]);
    expect(skippedCreation.failure).toMatchObject({
      index: 0,
      reason: "invalid_transition",
      lastValidStatus: null,
      permittedNextStates: ["announced"]
    });

    const missingNullSource = explainOrderLifecycle([
      step("announced", "src_locked", T)
    ]);

    expect(missingNullSource.valid).toBe(false);
    expect(missingNullSource.failure).toMatchObject({
      index: 0,
      reason: "disconnected_step",
      lastValidStatus: null,
      permittedNextStates: ["announced"]
    });
  });

  const cases: Array<{
    name: string;
    steps: OrderTransitionSummary[];
    index: number;
    reason: string;
    lastValidStatus: OrderStatus;
    permittedNextStates: OrderStatus[];
  }> = [
    {
      name: "expiry followed by refund",
      steps: [
        step(null, "announced", T),
        step("announced", "expired", T + 1),
        step("expired", "refunded", T + 2)
      ],
      index: -1,
      reason: "valid",
      lastValidStatus: "refunded",
      permittedNextStates: []
    },
    {
      name: "disconnected step",
      steps: [
        step(null, "announced", T),
        step("announced", "src_locked", T + 1),
        step("announced", "dst_locked", T + 2)
      ],
      index: 2,
      reason: "disconnected_step",
      lastValidStatus: "src_locked",
      permittedNextStates: nextStatesOf("src_locked")
    },
    {
      name: "terminal-state extension",
      steps: [
        step(null, "announced", T),
        step("announced", "src_locked", T + 1),
        step("src_locked", "dst_locked", T + 2),
        step("dst_locked", "secret_revealed", T + 3),
        step("secret_revealed", "completed", T + 4),
        step("completed", "refunded", T + 5)
      ],
      index: 5,
      reason: "terminal_extension",
      lastValidStatus: "completed",
      permittedNextStates: []
    },
    {
      name: "time reversal",
      steps: [
        step(null, "announced", T + 10),
        step("announced", "src_locked", T + 20),
        step("src_locked", "dst_locked", T + 15)
      ],
      index: 2,
      reason: "timestamp_reversal",
      lastValidStatus: "src_locked",
      permittedNextStates: nextStatesOf("src_locked")
    }
  ];

  it.each(cases)("handles $name", (testCase) => {
    const result = explainOrderLifecycle(testCase.steps);

    if (testCase.index === -1) {
      expect(result.valid).toBe(true);
      expect(result.failure).toBeNull();
      expect(result.acceptedPrefix).toHaveLength(testCase.steps.length);
      expect(result.lastValidStatus).toBe(testCase.lastValidStatus);
      return;
    }

    expect(result.valid).toBe(false);
    expect(result.acceptedPrefix).toEqual(testCase.steps.slice(0, testCase.index));
    expect(result.lastValidStatus).toBe(testCase.lastValidStatus);
    expect(result.failure).toMatchObject({
      index: testCase.index,
      reason: testCase.reason,
      step: testCase.steps[testCase.index],
      lastValidStatus: testCase.lastValidStatus,
      permittedNextStates: testCase.permittedNextStates
    });
    expect(result.failure?.message).toBeTruthy();
  });

  it("allows tied timestamps", () => {
    const steps = [
      step(null, "announced", T),
      step("announced", "src_locked", T),
      step("src_locked", "refunded", T)
    ];

    const result = explainOrderLifecycle(steps);

    expect(result.valid).toBe(true);
    expect(result.failure).toBeNull();
    expect(result.lastValidStatus).toBe("refunded");
  });

  it("does not mutate the input sequence", () => {
    const steps = [step(null, "announced", T), step("announced", "failed", T + 1)];
    const snapshot = JSON.parse(JSON.stringify(steps));

    const result = explainOrderLifecycle(steps);
    result.acceptedPrefix.push(step("failed", "refunded", T + 2));

    expect(steps).toEqual(snapshot);
  });
});
