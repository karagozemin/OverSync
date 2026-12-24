import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  LOCAL_PLANNER_CONFIG,
  PLANNER_FIXTURE_LIMITS,
  runPlannerFixture,
  type PlannerFixtureRunResult
} from "../src/planner/fixtures.js";
import {
  formatPlannerFixtureResult,
  planFixturesCommand
} from "../src/commands/plan-fixtures.js";

function loadExampleFixture(): {
  version: number;
  cases: Array<Record<string, any>>;
} {
  const path = resolve(process.cwd(), "fixtures/fill-plan.example.json");
  return JSON.parse(readFileSync(path, "utf8"));
}

function cloneFixture<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function captureCommand(path: string): {
  code: number;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = planFixturesCommand(path, {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line)
  });
  return { code, stdout, stderr };
}

describe("planner fixture runner", () => {
  it("passes matching plans in both directions with exact expected units", () => {
    const result = runPlannerFixture(loadExampleFixture());

    expect(result.ok).toBe(true);
    expect(result.fixtureFailures).toEqual([]);
    expect(result.cases).toHaveLength(2);
    expect(result.cases.map((item) => item.id)).toEqual([
      "eth-to-xlm-default-fee",
      "xlm-to-eth-custom-fee"
    ]);
    expect(result.cases.every((item) => item.ok)).toBe(true);
    expect(result.summary).toEqual({ total: 2, passed: 2, failed: 0 });
    expect(result.cases.every((item) => item.failures.length === 0)).toBe(true);

    // The local adapter never needs signing credentials.
    expect(LOCAL_PLANNER_CONFIG.ethereum.resolverPrivateKey).toBeNull();
    expect(LOCAL_PLANNER_CONFIG.soroban.resolverSecret).toBeNull();
  });

  it("reports changed fees at a stable expected path and exits nonzero", () => {
    const fixture = cloneFixture(loadExampleFixture());
    fixture.cases[0]!.pricing.feeBasisPoints = 50;

    const result = runPlannerFixture(fixture);

    expect(result.ok).toBe(false);
    expect(result.cases[0]!.ok).toBe(false);
    expect(result.cases[0]!.failures).toEqual([
      {
        path: "cases[0].expected.destination.amount",
        message: "Expected field mismatch",
        expected: "999000000000000000",
        actual: "995000000000000000"
      }
    ]);
    expect(result.cases[1]!.ok).toBe(true);
    expect(result.summary).toEqual({ total: 2, passed: 1, failed: 1 });

    const dir = mkdtempSync(resolve(tmpdir(), "oversync-planner-fixture-"));
    const file = resolve(dir, "changed-fee.json");
    writeFileSync(file, JSON.stringify(fixture), "utf8");

    const command = captureCommand(file);
    expect(command.code).toBe(1);
    expect(command.stdout).toEqual([]);
    expect(command.stderr.join("\n")).toContain(
      "cases[0].expected.destination.amount: Expected field mismatch"
    );
    expect(command.stderr.join("\n")).toContain(
      "Summary: 1 passed, 1 failed, 2 total"
    );
  });

  it("prints matching fixtures and returns exit code 0", () => {
    const path = resolve(process.cwd(), "fixtures/fill-plan.example.json");
    const command = captureCommand(path);

    expect(command.code).toBe(0);
    expect(command.stderr).toEqual([]);
    expect(command.stdout.join("\n")).toBe(
      [
        "PASS cases[0] eth-to-xlm-default-fee",
        "PASS cases[1] xlm-to-eth-custom-fee",
        "Summary: 2 passed, 0 failed, 2 total"
      ].join("\n")
    );
  });

  it("reports missing timing and pricing inputs with stable paths", () => {
    const fixture = cloneFixture(loadExampleFixture());
    delete fixture.cases[0]!.timing.nowSeconds;
    delete fixture.cases[0]!.pricing.feeBasisPoints;
    delete fixture.cases[0]!.order.amount;

    const result = runPlannerFixture(fixture);

    expect(result.ok).toBe(false);
    const paths = result.cases[0]!.failures.map((failure) => failure.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "cases[0].order.amount",
        "cases[0].timing.nowSeconds",
        "cases[0].pricing.feeBasisPoints"
      ])
    );
    expect(result.cases[0]!.failures.every((failure) => failure.message.length > 0)).toBe(true);
    expect(result.cases[1]!.ok).toBe(true);
  });

  it("is deterministic across repeated runs", () => {
    const fixture = loadExampleFixture();
    const first: PlannerFixtureRunResult = runPlannerFixture(fixture);
    const second: PlannerFixtureRunResult = runPlannerFixture(fixture);

    expect(first).toEqual(second);
    expect(formatPlannerFixtureResult(first)).toBe(formatPlannerFixtureResult(second));
    expect(first.ok).toBe(true);
  });

  it("compares expected planner errors exactly when ok is false", () => {
    const fixture = cloneFixture(loadExampleFixture());
    fixture.cases[0]!.order.amount = "0";
    fixture.cases[0]!.expected = {
      ok: false,
      errors: ["Destination amount must be > 0"]
    };

    const result = runPlannerFixture(fixture);

    expect(result.cases[0]!.ok).toBe(true);
    expect(result.ok).toBe(true);
  });

  it("enforces the bounded fixture format", () => {
    const fixture = cloneFixture(loadExampleFixture());
    fixture.cases = Array.from(
      { length: PLANNER_FIXTURE_LIMITS.maxCases + 1 },
      (_, index) => ({ ...fixture.cases[0]!, id: `case-${index}` })
    );

    const result = runPlannerFixture(fixture);

    expect(result.ok).toBe(false);
    expect(result.fixtureFailures).toEqual([
      {
        path: "$.cases",
        message: `Must contain between 1 and ${PLANNER_FIXTURE_LIMITS.maxCases} cases`
      }
    ]);
  });
});
