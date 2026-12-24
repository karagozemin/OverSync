import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi, afterEach } from "vitest";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import {
  compareCheckpoints,
  formatCheckpointComparisonJson,
  formatCheckpointComparisonText,
  readCheckpointsReadOnly,
  runCheckpointCompareCli
} from "../src/checkpoint-compare.js";

const OPAQUE_SOROBAN_CURSOR = "0001234567-opaque-secret-cursor-xyz999";

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function createTempDb(rows: {
  ethereum?: { networkId: string; position: number };
  soroban?: { networkId: string; position: number; cursor?: string | null };
}) {
  const dir = mkdtempSync(join(tmpdir(), "oversync-checkpoint-compare-"));
  const dbPath = join(dir, "coordinator.db");
  const db = await openDatabase(`file:${dbPath}`);
  const repo = new OrdersRepository(db);

  if (rows.ethereum) {
    await repo.saveChainCursor({
      chain: "ethereum",
      networkId: rows.ethereum.networkId,
      position: rows.ethereum.position,
      cursor: null
    });
  }
  if (rows.soroban) {
    await repo.saveChainCursor({
      chain: "soroban",
      networkId: rows.soroban.networkId,
      position: rows.soroban.position,
      cursor: rows.soroban.cursor ?? null
    });
  }
  // Close handle so WAL/main file are stable for checksum check.
  if ("close" in db && typeof db.close === "function") {
    db.close();
  }
  return { dir, dbPath };
}

describe("coordinator read-only checkpoint comparison (#555)", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanupDirs.length > 0) {
      rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("reports unchanged positions and never leaks opaque Soroban cursors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { dir, dbPath } = await createTempDb({
      ethereum: { networkId: "ethereum:11155111", position: 1000 },
      soroban: {
        networkId: "Test SDF Network ; September 2015",
        position: 5000,
        cursor: OPAQUE_SOROBAN_CURSOR
      }
    });
    cleanupDirs.push(dir);

    const hashBefore = sha256File(dbPath);
    const current = readCheckpointsReadOnly(`file:${dbPath}`);
    const report = compareCheckpoints(current, {
      ethereum: { networkId: "ethereum:11155111", position: 1000 },
      soroban: { networkId: "Test SDF Network ; September 2015", position: 5000 }
    });
    const hashAfter = sha256File(dbPath);

    expect(hashAfter).toBe(hashBefore);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(report.ok).toBe(true);
    expect(report.counts).toEqual({
      unchanged: 2,
      advanced: 0,
      behind: 0,
      missing: 0,
      networkMismatch: 0
    });

    const json = formatCheckpointComparisonJson(report);
    const text = formatCheckpointComparisonText(report);
    expect(json).not.toContain(OPAQUE_SOROBAN_CURSOR);
    expect(text).not.toContain(OPAQUE_SOROBAN_CURSOR);
    expect(json).not.toContain('"cursor"');
  });

  it("reports different progress per chain (advanced vs behind) and missing chain", async () => {
    const { dir, dbPath } = await createTempDb({
      ethereum: { networkId: "ethereum:11155111", position: 1200 }
    });
    cleanupDirs.push(dir);

    const refFile = join(dir, "ref.json");
    writeFileSync(
      refFile,
      JSON.stringify({
        ethereum: { networkId: "ethereum:11155111", position: 1000 },
        soroban: { networkId: "Test SDF Network ; September 2015", position: 4200 }
      })
    );

    let out = "";
    let err = "";
    const exitCode = runCheckpointCompareCli(
      ["--db", dbPath, "--reference", refFile, "--json"],
      {
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; }
      }
    );

    expect(exitCode).toBe(0);
    expect(err).toBe("");
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.chains).toMatchObject([
      { chain: "ethereum", status: "advanced", delta: 200 },
      { chain: "soroban", status: "missing_current", delta: null }
    ]);

    // Also cover behind on soroban and advanced on ethereum together
    const behindReport = compareCheckpoints(
      {
        ethereum: { chain: "ethereum", networkId: "ethereum:11155111", position: 1250 },
        soroban: { chain: "soroban", networkId: "Test SDF Network ; September 2015", position: 4000 }
      },
      {
        ethereum: { networkId: "ethereum:11155111", position: 1200 },
        soroban: { networkId: "Test SDF Network ; September 2015", position: 4200 }
      }
    );
    expect(behindReport.counts).toEqual({
      unchanged: 0,
      advanced: 1,
      behind: 1,
      missing: 0,
      networkMismatch: 0
    });
  });

  it("rejects network mismatches with non-zero exit status and leaves DB unchanged", async () => {
    const { dir, dbPath } = await createTempDb({
      ethereum: { networkId: "ethereum:1", position: 2000 },
      soroban: {
        networkId: "Public Global Stellar Network ; September 2015",
        position: 9000,
        cursor: OPAQUE_SOROBAN_CURSOR
      }
    });
    cleanupDirs.push(dir);

    const refFile = join(dir, "ref-mismatch.json");
    writeFileSync(
      refFile,
      JSON.stringify({
        ethereum: { networkId: "ethereum:11155111", position: 2000 },
        soroban: { networkId: "Test SDF Network ; September 2015", position: 9000 }
      })
    );

    const hashBefore = sha256File(dbPath);
    const spawned = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/checkpoint-compare.ts",
        "--db",
        dbPath,
        "--reference",
        refFile,
        "--format",
        "text"
      ],
      {
        cwd: new URL("..", import.meta.url),
        encoding: "utf8"
      }
    );
    const hashAfter = sha256File(dbPath);

    expect(spawned.status).toBe(1);
    expect(hashAfter).toBe(hashBefore);
    expect(spawned.stdout).toContain("network_mismatch");
    expect(spawned.stdout).not.toContain(OPAQUE_SOROBAN_CURSOR);
  });
});
