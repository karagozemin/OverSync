import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase, type Database } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import { serializeDailyOrderReportCsv, serializeDailyOrderReportJson } from "../src/services/order-service.js";
import { ORDER_FAILURE_CODES } from "../src/state-machine/order-machine.js";

let dir: string;
let db: Database;
let repo: OrdersRepository;

beforeEach(async () => {
  dir = mkdtempSync(resolve(tmpdir(), "oversync-offline-"));
  db = await openDatabase(`file:${dir}/test.db`);
  repo = new OrdersRepository(db);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("offline reporting and consistency", () => {
  it("aggregates window rejections without changing transitions", async () => {
    const order = await repo.announce({
      direction: "eth_to_xlm",
      hashlock: "0x" + "1".repeat(64),
      srcChain: "ethereum",
      srcAddress: "0x1111111111111111111111111111111111111111",
      srcAsset: "native",
      srcAmount: "100",
      srcSafetyDeposit: "10",
      dstChain: "stellar",
      dstAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422",
      dstAsset: "native",
      dstAmount: "100"
    });
    await repo.recordRejectedTransition({
      publicId: order.publicId,
      from: "announced",
      to: "secret_revealed",
      action: "secret",
      code: ORDER_FAILURE_CODES.SECRET_BEFORE_ESCROW,
      reason: "before escrow",
      txHash: "0xtx",
      writer: "test"
    });

    const now = Math.floor(Date.now() / 1000);
    const summary = await repo.getRejectedTransitionSummary(3600, now);
    expect(summary.total).toBe(1);
    expect(summary.byCategory).toEqual({ secret: 1 });
    expect(summary.byCode[ORDER_FAILURE_CODES.SECRET_BEFORE_ESCROW]).toBe(1);

    const repeated = await repo.getRejectedTransitionSummary(3600, now);
    expect(repeated.total).toBe(1);
  });

  it("builds zero-filled UTC reports and redacted consistency pages", async () => {
    const order = await repo.announce({
      direction: "xlm_to_eth",
      hashlock: "0x" + "2".repeat(64),
      srcChain: "stellar",
      srcAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422",
      srcAsset: "native",
      srcAmount: "100",
      srcSafetyDeposit: "10",
      dstChain: "ethereum",
      dstAddress: "0x1111111111111111111111111111111111111111",
      dstAsset: "native",
      dstAmount: "100"
    });
    await repo.recordOrderTransition(order.publicId, "announced", "completed", "0xtx", "completed");

    const report = await repo.getDailyOrderCompletionReport("2026-12-20", "2026-12-21");
    expect(report.days).toHaveLength(2);
    expect(report.days[0]?.created.total).toBeGreaterThanOrEqual(0);
    expect(serializeDailyOrderReportJson(report)).toContain('"days"');
    expect(serializeDailyOrderReportCsv(report).split("\n")[0]).toContain("completed_xlm_to_eth");

    const consistency = await repo.checkOrderHistoryConsistency(1);
    expect(consistency.summary.scanned).toBe(1);
    expect(consistency.issues.every(issue => !issue.orderId.includes(order.publicId))).toBe(true);
  });
});
