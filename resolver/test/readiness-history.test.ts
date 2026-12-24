import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readReadinessHistory,
  type ReadinessHistorySummary,
} from "../src/commands/readiness-history.js";

let directory: string | undefined;

async function makeDirectory(): Promise<string> {
  directory = await mkdtemp(join(tmpdir(), "oversync-readiness-"));
  return directory;
}

async function writeReport(
  dir: string,
  name: string,
  observedAt: string,
  network: "testnet" | "mainnet",
  checks: Array<{
    id: string;
    status: "ok" | "warn" | "fail";
    detail?: string;
  }>,
): Promise<void> {
  await writeFile(
    join(dir, name),
    JSON.stringify({ observedAt, network, checks }),
  );
}

function findNetwork(
  summary: ReadinessHistorySummary,
  network: "testnet" | "mainnet",
) {
  const result = summary.networks.find((item) => item.network === network);
  if (!result) throw new Error(`missing ${network}`);
  return result;
}

function findCheck(
  summary: ReadinessHistorySummary,
  network: "testnet" | "mainnet",
  check: string,
) {
  const result = findNetwork(summary, network).checks.find(
    (item) => item.check === check,
  );
  if (!result) throw new Error(`missing ${check}`);
  return result;
}

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("readiness history", () => {
  it("orders out-of-order files by observation time", async () => {
    const dir = await makeDirectory();
    await writeReport(dir, "late.json", "2026-01-03T00:00:00Z", "testnet", [
      { id: "evm-rpc", status: "fail" },
    ]);
    await writeReport(dir, "early.json", "2026-01-01T00:00:00Z", "testnet", [
      { id: "evm-rpc", status: "fail" },
    ]);
    await writeReport(dir, "middle.json", "2026-01-02T00:00:00Z", "testnet", [
      { id: "evm-rpc", status: "ok" },
    ]);

    const summary = await readReadinessHistory(dir);
    const network = findNetwork(summary, "testnet");
    expect(network.firstObservedAt).toBe("2026-01-01T00:00:00Z");
    expect(network.lastObservedAt).toBe("2026-01-03T00:00:00Z");
    expect(findCheck(summary, "testnet", "evm-rpc")).toMatchObject({
      observations: 3,
      failures: 2,
      consecutiveFailures: 1,
      recoveries: 1,
    });
  });

  it("keeps mixed networks in separate streaks", async () => {
    const dir = await makeDirectory();
    await writeReport(
      dir,
      "testnet-fail.json",
      "2026-01-01T00:00:00Z",
      "testnet",
      [{ id: "evm-rpc", status: "fail" }],
    );
    await writeReport(
      dir,
      "mainnet-fail.json",
      "2026-01-02T00:00:00Z",
      "mainnet",
      [{ id: "evm-rpc", status: "fail" }],
    );
    await writeReport(
      dir,
      "testnet-ok.json",
      "2026-01-03T00:00:00Z",
      "testnet",
      [{ id: "evm-rpc", status: "ok" }],
    );

    const summary = await readReadinessHistory(dir);
    expect(findCheck(summary, "testnet", "evm-rpc")).toMatchObject({
      consecutiveFailures: 1,
      recoveries: 1,
    });
    expect(findCheck(summary, "mainnet", "evm-rpc")).toMatchObject({
      consecutiveFailures: 1,
      recoveries: 0,
    });
  });

  it("counts missing checks as gaps", async () => {
    const dir = await makeDirectory();
    await writeReport(dir, "one.json", "2026-01-01T00:00:00Z", "testnet", [
      { id: "network-mode", status: "ok" },
    ]);
    await writeReport(dir, "two.json", "2026-01-02T00:00:00Z", "testnet", [
      { id: "network-mode", status: "ok" },
      { id: "evm-rpc", status: "ok" },
    ]);

    const summary = await readReadinessHistory(dir);
    expect(findCheck(summary, "testnet", "evm-rpc")).toMatchObject({
      observations: 1,
      gaps: 1,
      consecutiveGaps: 1,
    });
  });

  it("counts alternating failures and recoveries", async () => {
    const dir = await makeDirectory();
    for (const [index, status] of ["fail", "ok", "fail", "ok"].entries()) {
      await writeReport(
        dir,
        `${index}.json`,
        `2026-01-0${index + 1}T00:00:00Z`,
        "testnet",
        [{ id: "evm-rpc", status: status as "ok" | "fail" }],
      );
    }

    const summary = await readReadinessHistory(dir);
    expect(findCheck(summary, "testnet", "evm-rpc")).toMatchObject({
      failures: 2,
      consecutiveFailures: 1,
      recoveries: 2,
    });
  });
});
