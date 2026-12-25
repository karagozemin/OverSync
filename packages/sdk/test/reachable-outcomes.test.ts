import { describe, it, expect } from "vitest";
import {
  canTransition,
  isTerminal,
  traceReachableOutcomes
} from "../src/state-machine/index.js";

function expectAllowedPaths(status: Parameters<typeof traceReachableOutcomes>[0]): void {
  const result = traceReachableOutcomes(status);

  for (const outcome of result.outcomes) {
    expect(isTerminal(outcome.outcome)).toBe(true);
    expect(outcome.paths.length).toBeGreaterThan(0);
    for (const path of outcome.paths) {
      expect(path[0]).toBe(status);
      expect(path[path.length - 1]).toBe(outcome.outcome);
      for (let i = 0; i < path.length - 1; i++) {
        expect(canTransition(path[i], path[i + 1])).toBe(true);
      }
    }
  }
}

describe("traceReachableOutcomes", () => {
  it("returns a deterministic branching explanation for src_locked", () => {
    const first = traceReachableOutcomes("src_locked");
    const second = traceReachableOutcomes("src_locked");

    expect(first).toEqual(second);
    expect(first.terminal).toBe(false);
    expect(first.outcomes.map((entry) => entry.outcome)).toEqual([
      "completed",
      "refunded",
      "failed"
    ]);
    // Shortest deterministic route first; the longer dst_locked route is
    // still present and valid.
    expect(first.outcomes[0].paths[0]).toEqual([
      "src_locked",
      "secret_revealed",
      "completed"
    ]);
    expect(first.outcomes[0].paths).toContainEqual([
      "src_locked",
      "dst_locked",
      "secret_revealed",
      "completed"
    ]);
    expect(first.outcomes[1].paths[0]).toEqual(["src_locked", "refunded"]);
    expect(first.outcomes[2].paths[0]).toEqual(["src_locked", "failed"]);
    expectAllowedPaths("src_locked");
  });

  it("traces an expired order to refunded or failed only", () => {
    const result = traceReachableOutcomes("expired");

    expect(result.terminal).toBe(false);
    expect(result.outcomes.map((entry) => entry.outcome)).toEqual([
      "refunded",
      "failed"
    ]);
    expect(result.paths).toEqual([
      ["expired", "refunded"],
      ["expired", "failed"]
    ]);
    expectAllowedPaths("expired");
  });

  it("handles completed as a terminal state", () => {
    const result = traceReachableOutcomes("completed");

    expect(result.terminal).toBe(true);
    expect(result.outcomes).toEqual([
      { outcome: "completed", paths: [["completed"]] }
    ]);
    expectAllowedPaths("completed");
  });

  it("handles refunded as a terminal state", () => {
    const result = traceReachableOutcomes("refunded");

    expect(result.terminal).toBe(true);
    expect(result.outcomes).toEqual([
      { outcome: "refunded", paths: [["refunded"]] }
    ]);
    expectAllowedPaths("refunded");
  });

  it("only emits edges allowed by the state machine for every state", () => {
    const statuses = [
      "announced",
      "src_locked",
      "dst_locked",
      "secret_revealed",
      "completed",
      "refunded",
      "failed",
      "expired"
    ] as const;

    for (const status of statuses) {
      expectAllowedPaths(status);
    }
  });
});
