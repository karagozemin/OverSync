/**
 * Offline comparison of two saved resolver readiness reports.
 *
 * Reads two JSON files (the `ReadinessResult` shape produced by the readiness
 * command), matches checks by stable ID and reports which checks improved,
 * regressed, were added or went missing.
 *
 * SECURITY / PRIVACY CONTRACT:
 *   - No environment access, no network, no RPC probes, no dotenv.
 *   - Output contains only check IDs, statuses, the network name and counts.
 *     `label`, `detail`, addresses and anything else in the files are never
 *     echoed. Check IDs are restricted to a strict slug pattern so a crafted
 *     file cannot smuggle connection details into the output through an ID.
 *   - Error messages name the problem and the report role ("baseline" or
 *     "candidate"), never file contents.
 */
import { readFileSync, statSync } from "node:fs";
import type { ReadinessStatus } from "./readiness.js";

export type ReadinessNetwork = "testnet" | "mainnet";

export interface ComparableReport {
  network: ReadinessNetwork;
  ready: boolean;
  checks: Map<string, ReadinessStatus>;
}

export interface StatusChange {
  id: string;
  from: ReadinessStatus;
  to: ReadinessStatus;
}

export interface CheckPresence {
  id: string;
  status: ReadinessStatus;
}

export interface ReadinessComparison {
  network: ReadinessNetwork;
  baselineReady: boolean;
  candidateReady: boolean;
  regressions: StatusChange[];
  improvements: StatusChange[];
  added: CheckPresence[];
  missing: CheckPresence[];
  unchanged: number;
  hasRegression: boolean;
}

/** Raised for unreadable or malformed reports. Messages never include file contents. */
export class ReadinessReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadinessReportError";
  }
}

const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_CHECKS = 500;
const CHECK_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CHECK_ID_LENGTH = 64;
const RANK: Record<ReadinessStatus, number> = { fail: 0, warn: 1, ok: 2 };

function isStatus(value: unknown): value is ReadinessStatus {
  return value === "ok" || value === "warn" || value === "fail";
}

/** Validate parsed JSON and reduce it to the fields the comparison needs. */
export function parseReadinessReport(raw: unknown, role: string): ComparableReport {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ReadinessReportError(`${role}: report must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.network !== "testnet" && obj.network !== "mainnet") {
    throw new ReadinessReportError(`${role}: "network" must be 'testnet' or 'mainnet'`);
  }
  if (typeof obj.ready !== "boolean") {
    throw new ReadinessReportError(`${role}: "ready" must be a boolean`);
  }
  if (!Array.isArray(obj.checks)) {
    throw new ReadinessReportError(`${role}: "checks" must be an array`);
  }
  if (obj.checks.length > MAX_CHECKS) {
    throw new ReadinessReportError(`${role}: too many checks (max ${MAX_CHECKS})`);
  }

  const checks = new Map<string, ReadinessStatus>();
  obj.checks.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ReadinessReportError(`${role}: checks[${index}] must be an object`);
    }
    const { id, status } = entry as Record<string, unknown>;
    if (typeof id !== "string" || id.length > MAX_CHECK_ID_LENGTH || !CHECK_ID_RE.test(id)) {
      throw new ReadinessReportError(
        `${role}: checks[${index}].id must be a lowercase slug of at most ${MAX_CHECK_ID_LENGTH} characters`
      );
    }
    if (!isStatus(status)) {
      throw new ReadinessReportError(`${role}: checks[${index}].status must be 'ok', 'warn' or 'fail'`);
    }
    if (checks.has(id)) {
      throw new ReadinessReportError(`${role}: duplicate check id '${id}'`);
    }
    checks.set(id, status);
  });

  return { network: obj.network, ready: obj.ready, checks };
}

export function readReadinessReportFile(path: string, role: string): ComparableReport {
  let text: string;
  try {
    if (statSync(path).size > MAX_REPORT_BYTES) {
      throw new ReadinessReportError(`${role}: report file is larger than ${MAX_REPORT_BYTES} bytes`);
    }
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof ReadinessReportError) throw err;
    throw new ReadinessReportError(`${role}: cannot read report file (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ReadinessReportError(`${role}: report file is not valid JSON`);
  }
  return parseReadinessReport(parsed, role);
}

/** Pure comparison. Both reports must already be validated and share a network. */
export function compareReadinessReports(
  baseline: ComparableReport,
  candidate: ComparableReport
): ReadinessComparison {
  if (baseline.network !== candidate.network) {
    throw new ReadinessReportError(
      `network mismatch: baseline is ${baseline.network}, candidate is ${candidate.network}`
    );
  }

  const regressions: StatusChange[] = [];
  const improvements: StatusChange[] = [];
  const added: CheckPresence[] = [];
  const missing: CheckPresence[] = [];
  let unchanged = 0;

  for (const [id, from] of baseline.checks) {
    const to = candidate.checks.get(id);
    if (to === undefined) {
      missing.push({ id, status: from });
    } else if (RANK[to] < RANK[from]) {
      regressions.push({ id, from, to });
    } else if (RANK[to] > RANK[from]) {
      improvements.push({ id, from, to });
    } else {
      unchanged++;
    }
  }
  for (const [id, status] of candidate.checks) {
    if (!baseline.checks.has(id)) added.push({ id, status });
  }

  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  regressions.sort(byId);
  improvements.sort(byId);
  added.sort(byId);
  missing.sort(byId);

  return {
    network: baseline.network,
    baselineReady: baseline.ready,
    candidateReady: candidate.ready,
    regressions,
    improvements,
    added,
    missing,
    unchanged,
    hasRegression: regressions.length > 0
  };
}

export function formatComparisonText(c: ReadinessComparison): string {
  const lines: string[] = [];
  lines.push("=== OverSync Resolver Readiness Comparison ===");
  lines.push(`Network   : ${c.network}`);
  lines.push(`Ready     : baseline=${c.baselineReady} candidate=${c.candidateReady}`);
  lines.push(
    `Summary   : ${c.regressions.length} regressed, ${c.improvements.length} improved, ` +
      `${c.added.length} added, ${c.missing.length} missing, ${c.unchanged} unchanged`
  );
  const section = (title: string, rows: string[]) => {
    if (rows.length === 0) return;
    lines.push("", `${title}:`, ...rows.map((r) => `  ${r}`));
  };
  section("Regressions", c.regressions.map((r) => `${r.id}: ${r.from} -> ${r.to}`));
  section("Improvements", c.improvements.map((r) => `${r.id}: ${r.from} -> ${r.to}`));
  section("Added checks", c.added.map((r) => `${r.id}: ${r.status}`));
  section("Missing checks", c.missing.map((r) => `${r.id}: was ${r.status}`));
  return lines.join("\n");
}

export interface CompareReadinessOptions {
  json?: boolean;
  failOnRegression?: boolean;
}

export interface CompareIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * Exit codes: 0 = compared (no regression, or `failOnRegression` not set),
 * 1 = regression found with `failOnRegression`, 2 = invalid input.
 */
export function compareReadinessCommand(
  baselinePath: string,
  candidatePath: string,
  options: CompareReadinessOptions = {},
  io: CompareIo = { out: (l) => console.log(l), err: (l) => console.error(l) }
): number {
  let comparison: ReadinessComparison;
  try {
    const baseline = readReadinessReportFile(baselinePath, "baseline");
    const candidate = readReadinessReportFile(candidatePath, "candidate");
    comparison = compareReadinessReports(baseline, candidate);
  } catch (err) {
    if (err instanceof ReadinessReportError) {
      io.err(`error: ${err.message}`);
      return 2;
    }
    throw err;
  }
  io.out(options.json ? JSON.stringify(comparison, null, 2) : formatComparisonText(comparison));
  return options.failOnRegression && comparison.hasRegression ? 1 : 0;
}
