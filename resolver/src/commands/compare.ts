import { readFileSync } from "node:fs";
import { comparePlans, renderPlanComparison, type PlanComparison } from "../planner/index.js";

/**
 * Compare two validated fill plans read from JSON files. This is a purely
 * local comparison: no RPC, no keys, no network. Useful for reviewing two
 * dry-run plans for the same source order before submitting either.
 */
export async function compareCommand(options: {
  planA: string;
  planB: string;
  json?: boolean;
}): Promise<void> {
  let planA: unknown;
  let planB: unknown;
  try {
    planA = JSON.parse(readFileSync(options.planA, "utf8"));
  } catch (err) {
    throw new Error(`Could not read plan A from ${options.planA}: ${err}`);
  }
  try {
    planB = JSON.parse(readFileSync(options.planB, "utf8"));
  } catch (err) {
    throw new Error(`Could not read plan B from ${options.planB}: ${err}`);
  }

  const result = comparePlans(planA, planB);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderPlanComparison(result));
  }

  // A plan comparison that found changes is still a successful comparison;
  // only invalid input errors out.
  if (result.ok === false) {
    process.exit(1);
  }
}
