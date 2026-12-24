import { readFileSync } from "node:fs";
import {
  runPlannerFixture,
  type PlannerFixtureRunResult
} from "../planner/fixtures.js";

export interface PlannerFixtureCommandIO {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export function formatPlannerFixtureResult(result: PlannerFixtureRunResult): string {
  const lines: string[] = [];
  for (const failure of result.fixtureFailures) {
    lines.push(`FIXTURE ${failure.path}: ${failure.message}`);
  }
  for (const item of result.cases) {
    lines.push(`${item.ok ? "PASS" : "FAIL"} cases[${item.index}] ${item.id}`);
    for (const failure of item.failures) {
      let line = `  ${failure.path}: ${failure.message}`;
      if (failure.expected !== undefined || failure.actual !== undefined) {
        line += ` (expected ${failure.expected ?? "<none>"}, got ${failure.actual ?? "<none>"})`;
      }
      lines.push(line);
    }
  }
  lines.push(
    `Summary: ${result.summary.passed} passed, ${result.summary.failed} failed, ${result.summary.total} total`
  );
  return lines.join("\n");
}

/**
 * Offline fixture runner command. Returns 0 only when every case matches.
 * It uses the dry-run planner and never signs or submits transactions.
 */
export function planFixturesCommand(
  filePath: string,
  io: PlannerFixtureCommandIO = {}
): number {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    stderr(`Could not read planner fixture file ${filePath}: ${reason}`);
    return 1;
  }

  const result = runPlannerFixture(parsed);
  const output = formatPlannerFixtureResult(result);
  if (result.ok) {
    stdout(output);
    return 0;
  }
  stderr(output);
  return 1;
}
