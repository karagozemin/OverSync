import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

const MAX_REPORTS = 250;
const MAX_REPORT_BYTES = 1024 * 1024;

export const READINESS_CHECK_IDS = [
  "network-mode",
  "evm-rpc",
  "evm-registry",
  "evm-private-key",
  "soroban-rpc",
  "resolver-network-agreement",
  "soroban-registry",
  "stellar-secret",
  "coordinator-url",
  "coordinator-network",
  "dry-run-mode",
] as const;

type ReadinessCheckId = (typeof READINESS_CHECK_IDS)[number];
type ReadinessStatus = "ok" | "warn" | "fail";
type ReadinessNetwork = "testnet" | "mainnet";

interface ReadinessReport {
  observedAt: string;
  network: ReadinessNetwork;
  checks: Map<ReadinessCheckId, ReadinessStatus>;
}

export interface ReadinessCheckHistory {
  check: ReadinessCheckId;
  observations: number;
  failures: number;
  consecutiveFailures: number;
  recoveries: number;
  gaps: number;
  consecutiveGaps: number;
}

export interface ReadinessNetworkHistory {
  network: ReadinessNetwork;
  reports: number;
  firstObservedAt: string;
  lastObservedAt: string;
  checks: ReadinessCheckHistory[];
}

export interface ReadinessHistorySummary {
  networks: ReadinessNetworkHistory[];
}

export class ReadinessHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadinessHistoryError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReport(raw: string, fileName: string): ReadinessReport {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new ReadinessHistoryError(`${fileName}: invalid JSON`);
  }
  if (!isRecord(input)) {
    throw new ReadinessHistoryError(`${fileName}: report must be an object`);
  }
  if (
    typeof input.observedAt !== "string" ||
    Number.isNaN(Date.parse(input.observedAt))
  ) {
    throw new ReadinessHistoryError(
      `${fileName}: observedAt must be a valid date`,
    );
  }
  if (input.network !== "testnet" && input.network !== "mainnet") {
    throw new ReadinessHistoryError(`${fileName}: unsupported network`);
  }
  if (!Array.isArray(input.checks)) {
    throw new ReadinessHistoryError(`${fileName}: checks must be an array`);
  }

  const checks = new Map<ReadinessCheckId, ReadinessStatus>();
  for (const item of input.checks) {
    if (!isRecord(item) || typeof item.id !== "string") {
      throw new ReadinessHistoryError(`${fileName}: check id must be a string`);
    }
    if (!READINESS_CHECK_IDS.includes(item.id as ReadinessCheckId)) {
      throw new ReadinessHistoryError(
        `${fileName}: unknown check id ${item.id}`,
      );
    }
    if (
      item.status !== "ok" &&
      item.status !== "warn" &&
      item.status !== "fail"
    ) {
      throw new ReadinessHistoryError(
        `${fileName}: invalid status for ${item.id}`,
      );
    }
    const id = item.id as ReadinessCheckId;
    if (checks.has(id)) {
      throw new ReadinessHistoryError(
        `${fileName}: duplicate check id ${item.id}`,
      );
    }
    checks.set(id, item.status);
  }

  return {
    observedAt: input.observedAt,
    network: input.network,
    checks,
  };
}

function summarizeNetwork(
  network: ReadinessNetwork,
  reports: ReadinessReport[],
): ReadinessNetworkHistory {
  const ordered = [...reports].sort(
    (a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt),
  );
  const checks = READINESS_CHECK_IDS.map((check): ReadinessCheckHistory => {
    let observations = 0;
    let failures = 0;
    let consecutiveFailures = 0;
    let currentFailureStreak = 0;
    let recoveries = 0;
    let previousStatus: ReadinessStatus | null = null;
    let gaps = 0;
    let consecutiveGaps = 0;
    let currentGapStreak = 0;

    for (const report of ordered) {
      const status = report.checks.get(check);
      if (status === undefined) {
        gaps += 1;
        currentGapStreak += 1;
        consecutiveGaps = Math.max(consecutiveGaps, currentGapStreak);
        currentFailureStreak = 0;
        previousStatus = null;
        continue;
      }

      observations += 1;
      currentGapStreak = 0;
      if (status === "fail") {
        failures += 1;
        currentFailureStreak += 1;
        consecutiveFailures = Math.max(
          consecutiveFailures,
          currentFailureStreak,
        );
      } else {
        if (previousStatus === "fail") recoveries += 1;
        currentFailureStreak = 0;
      }
      previousStatus = status;
    }

    return {
      check,
      observations,
      failures,
      consecutiveFailures,
      recoveries,
      gaps,
      consecutiveGaps,
    };
  });

  return {
    network,
    reports: ordered.length,
    firstObservedAt: ordered[0].observedAt,
    lastObservedAt: ordered[ordered.length - 1].observedAt,
    checks,
  };
}

export async function readReadinessHistory(
  directory: string,
): Promise<ReadinessHistorySummary> {
  const entries = await readdir(resolve(directory), { withFileTypes: true });
  const jsonEntries = entries.filter((entry) => entry.name.endsWith(".json"));
  if (jsonEntries.length === 0) {
    throw new ReadinessHistoryError("Directory contains no JSON reports");
  }
  if (jsonEntries.length > MAX_REPORTS) {
    throw new ReadinessHistoryError(
      `Directory exceeds the ${MAX_REPORTS}-report limit`,
    );
  }

  const reports: ReadinessReport[] = [];
  for (const entry of jsonEntries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new ReadinessHistoryError(
        `${entry.name}: report must be a regular file`,
      );
    }
    const path = resolve(directory, entry.name);
    const fileStat = await stat(path);
    if (fileStat.size > MAX_REPORT_BYTES) {
      throw new ReadinessHistoryError(
        `${entry.name}: report exceeds the 1 MiB limit`,
      );
    }
    const raw = await readFile(path, "utf8");
    reports.push(parseReport(raw, entry.name));
  }

  const networks: ReadinessNetworkHistory[] = [];
  for (const network of ["testnet", "mainnet"] as const) {
    const networkReports = reports.filter(
      (report) => report.network === network,
    );
    if (networkReports.length > 0) {
      networks.push(summarizeNetwork(network, networkReports));
    }
  }
  return { networks };
}

export async function readinessHistoryCommand(
  directory: string,
  options: { json?: boolean } = {},
): Promise<number> {
  try {
    const summary = await readReadinessHistory(directory);
    if (options.json) {
      console.log(JSON.stringify(summary));
      return 0;
    }

    console.log("=== OverSync Resolver Readiness History ===");
    for (const network of summary.networks) {
      console.log("");
      console.log(
        `${network.network} (${network.reports} reports: ${network.firstObservedAt} -> ${network.lastObservedAt})`,
      );
      console.log(
        "Check                         Obs Fail MaxFail Recover Gap MaxGap",
      );
      for (const check of network.checks) {
        console.log(
          `${check.check.padEnd(29)} ${String(check.observations).padStart(3)} ` +
            `${String(check.failures).padStart(4)} ${String(check.consecutiveFailures).padStart(7)} ` +
            `${String(check.recoveries).padStart(7)} ${String(check.gaps).padStart(3)} ` +
            `${String(check.consecutiveGaps).padStart(6)}`,
        );
      }
    }
    return 0;
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "Failed to read readiness history",
    );
    return 1;
  }
}
