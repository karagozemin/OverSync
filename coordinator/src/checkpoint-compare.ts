import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ChainName } from "./persistence/orders-repo.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

const CHAINS: readonly ChainName[] = ["ethereum", "soroban"];

export const ReferenceChainCheckpointSchema = z.object({
  networkId: z.string().trim().min(1),
  position: z.number().int().nonnegative()
});

export const CheckpointReferenceSchema = z
  .object({
    ethereum: ReferenceChainCheckpointSchema.optional(),
    soroban: ReferenceChainCheckpointSchema.optional()
  })
  .strict();

export type ReferenceChainCheckpoint = z.infer<typeof ReferenceChainCheckpointSchema>;
export type CheckpointReference = z.infer<typeof CheckpointReferenceSchema>;

export interface PersistedCheckpointPosition {
  chain: ChainName;
  networkId: string;
  position: number;
}

export type PersistedCheckpointsMap = Partial<Record<ChainName, PersistedCheckpointPosition>>;

export type CheckpointComparisonStatus =
  | "unchanged"
  | "advanced"
  | "behind"
  | "missing_current"
  | "missing_reference"
  | "missing_both"
  | "network_mismatch";

export interface ChainCheckpointComparison {
  chain: ChainName;
  status: CheckpointComparisonStatus;
  currentNetworkId: string | null;
  referenceNetworkId: string | null;
  currentPosition: number | null;
  referencePosition: number | null;
  /** `currentPosition - referencePosition` when both exist on the same network. */
  delta: number | null;
  detail: string;
}

export interface CheckpointComparisonReport {
  ok: boolean;
  hasNetworkMismatch: boolean;
  chains: ChainCheckpointComparison[];
  counts: {
    unchanged: number;
    advanced: number;
    behind: number;
    missing: number;
    networkMismatch: number;
  };
}

/**
 * Pure comparison of persisted Ethereum and Soroban checkpoint positions
 * against a validated reference snapshot. Never includes opaque RPC cursors.
 */
export function compareCheckpoints(
  current: PersistedCheckpointsMap,
  reference: CheckpointReference
): CheckpointComparisonReport {
  const chains: ChainCheckpointComparison[] = [];
  const counts = {
    unchanged: 0,
    advanced: 0,
    behind: 0,
    missing: 0,
    networkMismatch: 0
  };

  for (const chain of CHAINS) {
    const cur = current[chain];
    const ref = reference[chain];

    if (!cur && !ref) {
      counts.missing += 1;
      chains.push({
        chain,
        status: "missing_both",
        currentNetworkId: null,
        referenceNetworkId: null,
        currentPosition: null,
        referencePosition: null,
        delta: null,
        detail: "missing from both coordinator database and reference file"
      });
      continue;
    }

    if (!cur && ref) {
      counts.missing += 1;
      chains.push({
        chain,
        status: "missing_current",
        currentNetworkId: null,
        referenceNetworkId: ref.networkId,
        currentPosition: null,
        referencePosition: ref.position,
        delta: null,
        detail: `missing from coordinator database (reference position ${ref.position} on ${ref.networkId})`
      });
      continue;
    }

    if (cur && !ref) {
      counts.missing += 1;
      chains.push({
        chain,
        status: "missing_reference",
        currentNetworkId: cur.networkId,
        referenceNetworkId: null,
        currentPosition: cur.position,
        referencePosition: null,
        delta: null,
        detail: `missing from reference file (current position ${cur.position} on ${cur.networkId})`
      });
      continue;
    }

    // Both cur and ref exist.
    if (cur!.networkId !== ref!.networkId) {
      counts.networkMismatch += 1;
      chains.push({
        chain,
        status: "network_mismatch",
        currentNetworkId: cur!.networkId,
        referenceNetworkId: ref!.networkId,
        currentPosition: cur!.position,
        referencePosition: ref!.position,
        delta: null,
        detail: `network mismatch: database has "${cur!.networkId}", reference has "${ref!.networkId}"`
      });
      continue;
    }

    const delta = cur!.position - ref!.position;
    if (delta === 0) {
      counts.unchanged += 1;
      chains.push({
        chain,
        status: "unchanged",
        currentNetworkId: cur!.networkId,
        referenceNetworkId: ref!.networkId,
        currentPosition: cur!.position,
        referencePosition: ref!.position,
        delta: 0,
        detail: `unchanged at position ${cur!.position}`
      });
    } else if (delta > 0) {
      counts.advanced += 1;
      chains.push({
        chain,
        status: "advanced",
        currentNetworkId: cur!.networkId,
        referenceNetworkId: ref!.networkId,
        currentPosition: cur!.position,
        referencePosition: ref!.position,
        delta,
        detail: `advanced from ${ref!.position} to ${cur!.position} (+${delta})`
      });
    } else {
      counts.behind += 1;
      chains.push({
        chain,
        status: "behind",
        currentNetworkId: cur!.networkId,
        referenceNetworkId: ref!.networkId,
        currentPosition: cur!.position,
        referencePosition: ref!.position,
        delta,
        detail: `behind reference: current ${cur!.position}, reference ${ref!.position} (${delta})`
      });
    }
  }

  const hasNetworkMismatch = counts.networkMismatch > 0;
  return {
    ok: !hasNetworkMismatch,
    hasNetworkMismatch,
    chains,
    counts
  };
}

function normalizeSqlitePath(databaseUrl: string): string {
  const filename = databaseUrl.startsWith("file:")
    ? databaseUrl.slice("file:".length)
    : databaseUrl;
  if (!filename || filename === ":memory:") {
    throw new Error("A file-backed SQLite database path is required for read-only comparison");
  }
  return filename;
}

/**
 * Open a SQLite coordinator database strictly read-only and read only the
 * numeric checkpoint position and network identity for Ethereum and Soroban.
 *
 * The opaque `cursor` column is intentionally never selected.
 */
export function readCheckpointsReadOnly(databaseUrl: string): PersistedCheckpointsMap {
  if (databaseUrl.startsWith("postgres://") || databaseUrl.startsWith("postgresql://")) {
    throw new Error("Offline read-only checkpoint comparison supports SQLite databases only");
  }
  const filename = normalizeSqlitePath(databaseUrl);
  if (!existsSync(filename)) {
    throw new Error(`Coordinator database does not exist: ${filename}`);
  }

  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const stmt = db.prepare(`
      SELECT chain, network_id, position
      FROM chain_cursors
      WHERE chain IN ('ethereum', 'soroban')
      ORDER BY chain ASC
    `);
    const rows = stmt.all() as {
      chain: ChainName;
      network_id: string;
      position: number | string;
    }[];

    const out: PersistedCheckpointsMap = {};
    for (const row of rows) {
      if (row.chain !== "ethereum" && row.chain !== "soroban") continue;
      out[row.chain] = {
        chain: row.chain,
        networkId: row.network_id,
        position: Number(row.position)
      };
    }
    return out;
  } finally {
    db.close();
  }
}

export function formatCheckpointComparisonJson(report: CheckpointComparisonReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatCheckpointComparisonText(report: CheckpointComparisonReport): string {
  const lines: string[] = [];
  lines.push(
    `Coordinator checkpoint comparison: ${report.ok ? "ok" : "rejected (network mismatch)"}`
  );
  lines.push(
    `Summary: unchanged=${report.counts.unchanged} advanced=${report.counts.advanced} behind=${report.counts.behind} missing=${report.counts.missing} networkMismatch=${report.counts.networkMismatch}`
  );
  for (const entry of report.chains) {
    lines.push(`- ${entry.chain}: ${entry.status} — ${entry.detail}`);
  }
  return lines.join("\n");
}

export interface CheckpointCompareCliOptions {
  dbPath: string;
  referencePath: string;
  format: "text" | "json";
  failOnBehind: boolean;
}

export function parseCheckpointCompareArgs(
  argv: readonly string[]
): { ok: true; options: CheckpointCompareCliOptions } | { ok: false; error: string } {
  let dbPath: string | null = null;
  let referencePath: string | null = null;
  let format: "text" | "json" = "text";
  let failOnBehind = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      format = "json";
    } else if (arg === "--fail-on-behind") {
      failOnBehind = true;
    } else if (arg === "--db") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return { ok: false, error: "--db requires a path" };
      dbPath = next;
      i += 1;
    } else if (arg.startsWith("--db=")) {
      dbPath = arg.slice("--db=".length) || null;
    } else if (arg === "--reference") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) return { ok: false, error: "--reference requires a path" };
      referencePath = next;
      i += 1;
    } else if (arg.startsWith("--reference=")) {
      referencePath = arg.slice("--reference=".length) || null;
    } else if (arg === "--format") {
      const next = argv[i + 1];
      if (next !== "text" && next !== "json") {
        return { ok: false, error: "--format must be 'text' or 'json'" };
      }
      format = next;
      i += 1;
    } else if (arg.startsWith("--format=")) {
      const value = arg.slice("--format=".length);
      if (value !== "text" && value !== "json") {
        return { ok: false, error: "--format must be 'text' or 'json'" };
      }
      format = value;
    } else if (arg === "-h" || arg === "--help") {
      return {
        ok: false,
        error:
          "Usage: checkpoint-compare --db <sqlite-path> --reference <ref.json> [--format text|json] [--json] [--fail-on-behind]"
      };
    } else {
      return { ok: false, error: `Unknown argument: ${arg}` };
    }
  }

  if (!dbPath || !referencePath) {
    return {
      ok: false,
      error:
        "Usage: checkpoint-compare --db <sqlite-path> --reference <ref.json> [--format text|json] [--json] [--fail-on-behind]"
    };
  }

  return { ok: true, options: { dbPath, referencePath, format, failOnBehind } };
}

export function runCheckpointCompareCli(
  argv: readonly string[],
  io: {
    stdout: (chunk: string) => void;
    stderr: (chunk: string) => void;
  } = {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk)
  }
): number {
  const parsed = parseCheckpointCompareArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }

  const { dbPath, referencePath, format, failOnBehind } = parsed.options;

  let referenceRaw: string;
  try {
    referenceRaw = readFileSync(referencePath, "utf8");
  } catch (err) {
    io.stderr(`Failed to read reference file "${referencePath}": ${(err as Error).message}\n`);
    return 1;
  }

  let reference: CheckpointReference;
  try {
    const json = JSON.parse(referenceRaw) as unknown;
    reference = CheckpointReferenceSchema.parse(json);
  } catch (err) {
    io.stderr(`Invalid reference file "${referencePath}": ${(err as Error).message}\n`);
    return 1;
  }

  let current: PersistedCheckpointsMap;
  try {
    current = readCheckpointsReadOnly(dbPath);
  } catch (err) {
    io.stderr(`Failed to read coordinator database: ${(err as Error).message}\n`);
    return 1;
  }

  const report = compareCheckpoints(current, reference);
  if (format === "json") {
    io.stdout(`${formatCheckpointComparisonJson(report)}\n`);
  } else {
    io.stdout(`${formatCheckpointComparisonText(report)}\n`);
  }

  if (report.hasNetworkMismatch) return 1;
  if (failOnBehind && report.counts.behind > 0) return 1;
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(runCheckpointCompareCli(process.argv.slice(2)));
}
