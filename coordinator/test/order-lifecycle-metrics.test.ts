import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase, type Database } from "../src/persistence/db.js";
import {
  OrdersRepository,
  type Direction,
  type OrderStatus
} from "../src/persistence/orders-repo.js";
import { OrderService } from "../src/services/order-service.js";
import { metricsRoutes } from "../src/server/routes/metrics.js";
import {
  ordersByStatusAndDirection,
  refreshOrderMetricsGauges,
  registry
} from "../src/metrics.js";
import request from "supertest";
import express from "express";
import pino from "pino";

const log = pino({ level: "silent" });

const ETH_ADDR = "0x1111111111111111111111111111111111111111";
const XLM_ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";

function makeDbDir(): string {
  return mkdtempSync(resolve(tmpdir(), "oversync-lifecycle-metrics-"));
}

function closeDb(dir: string, db: Database): void {
  if ("close" in db) {
    db.close();
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; Windows may hold the file briefly.
  }
}

function seedRepo(repo: OrdersRepository): void {
  void repo.insertOrder({
    publicId: "order-announced-eth",
    direction: "eth_to_xlm",
    status: "announced",
    hashlock: "0x" + "1".repeat(64),
    srcChain: "ethereum", srcAddress: ETH_ADDR, srcAsset: "ETH", srcAmount: "1000000000000000000", srcSafetyDeposit: "0",
    srcOrderId: null, srcLockTx: null, srcLockBlock: null, srcTimelock: null,
    dstChain: "stellar", dstAddress: XLM_ADDR, dstAsset: "XLM", dstAmount: "10000000",
    dstOrderId: null, dstLockTx: null, dstLockBlock: null, dstTimelock: null,
    preimage: null, secretRevealedTx: null, resolverAddress: null, fixture: false
  });
  void repo.insertOrder({
    publicId: "order-announced-xlm",
    direction: "xlm_to_eth",
    status: "announced",
    hashlock: "0x" + "2".repeat(64),
    srcChain: "stellar", srcAddress: XLM_ADDR, srcAsset: "XLM", srcAmount: "10000000", srcSafetyDeposit: "0",
    srcOrderId: null, srcLockTx: null, srcLockBlock: null, srcTimelock: null,
    dstChain: "ethereum", dstAddress: ETH_ADDR, dstAsset: "ETH", dstAmount: "1000000000000000000",
    dstOrderId: null, dstLockTx: null, dstLockBlock: null, dstTimelock: null,
    preimage: null, secretRevealedTx: null, resolverAddress: null, fixture: false
  });
  void repo.insertOrder({
    publicId: "order-src-locked-eth",
    direction: "eth_to_xlm",
    status: "src_locked",
    hashlock: "0x" + "3".repeat(64),
    srcChain: "ethereum", srcAddress: ETH_ADDR, srcAsset: "ETH", srcAmount: "2000000000000000000", srcSafetyDeposit: "0",
    srcOrderId: "src-1", srcLockTx: "0xlock1", srcLockBlock: 1, srcTimelock: 2_000_000_000,
    dstChain: "stellar", dstAddress: XLM_ADDR, dstAsset: "XLM", dstAmount: "20000000",
    dstOrderId: null, dstLockTx: null, dstLockBlock: null, dstTimelock: null,
    preimage: null, secretRevealedTx: null, resolverAddress: null, fixture: false
  });
  void repo.insertOrder({
    publicId: "order-dst-locked-xlm",
    direction: "xlm_to_eth",
    status: "dst_locked",
    hashlock: "0x" + "4".repeat(64),
    srcChain: "stellar", srcAddress: XLM_ADDR, srcAsset: "XLM", srcAmount: "30000000", srcSafetyDeposit: "0",
    srcOrderId: "src-2", srcLockTx: "0xlock2", srcLockBlock: 2, srcTimelock: 2_000_000_100,
    dstChain: "ethereum", dstAddress: ETH_ADDR, dstAsset: "ETH", dstAmount: "3000000000000000000",
    dstOrderId: "dst-1", dstLockTx: "0xlock3", dstLockBlock: 3, dstTimelock: 2_000_000_050,
    preimage: null, secretRevealedTx: null, resolverAddress: ETH_ADDR, fixture: false
  });
}

async function snapshotCounts(orders: OrderService): Promise<string> {
  await refreshOrderMetricsGauges(orders);
  return await registry.metrics();
}

function expectGauge(text: string, status: OrderStatus | string, direction: Direction, count: number): void {
  // prom-client emits labels in the order declared in labelNames: status, direction.
  const escapedStatus = String(status).replace(/([.+*?^${}()|[\]\\])/g, "\\$1");
  const escapedDirection = String(direction).replace(/([.+*?^${}()|[\]\\])/g, "\\$1");
  const re = new RegExp(
    `coordinator_orders_by_status_and_direction\\{status="${escapedStatus}",direction="${escapedDirection}"\\} ${count}(\\n|$)`
  );
  expect(text).toMatch(re);
}

describe("order lifecycle metrics (status × direction gauges)", () => {
  it("counts orders by status and direction for both directions", async () => {
    const dir = makeDbDir();
    const db = await openDatabase(`file:${dir}/test.db`);
    const repo = new OrdersRepository(db);
    seedRepo(repo);
    const orders = new OrderService(repo, log);

    const text = await snapshotCounts(orders);

    expectGauge(text, "announced", "eth_to_xlm", 1);
    expectGauge(text, "announced", "xlm_to_eth", 1);
    expectGauge(text, "src_locked", "eth_to_xlm", 1);
    expectGauge(text, "dst_locked", "xlm_to_eth", 1);
    expectGauge(text, "completed", "eth_to_xlm", 0);
    expectGauge(text, "failed", "eth_to_xlm", 0);

    closeDb(dir, db);
  });

  it("moves counts between buckets on a status transition", async () => {
    const dir = makeDbDir();
    const db = await openDatabase(`file:${dir}/test.db`);
    const repo = new OrdersRepository(db);
    seedRepo(repo);
    const orders = new OrderService(repo, log);

    let text = await snapshotCounts(orders);
    expectGauge(text, "announced", "eth_to_xlm", 1);
    expectGauge(text, "src_locked", "eth_to_xlm", 1);

    await repo.setStatus("order-announced-eth", "src_locked");

    text = await snapshotCounts(orders);
    expectGauge(text, "announced", "eth_to_xlm", 0);
    expectGauge(text, "src_locked", "eth_to_xlm", 2);

    closeDb(dir, db);
  });

  it("reports zero for every known bucket on an empty database", async () => {
    const dir = makeDbDir();
    const db = await openDatabase(`file:${dir}/test.db`);
    const repo = new OrdersRepository(db);
    const orders = new OrderService(repo, log);

    const text = await snapshotCounts(orders);

    expectGauge(text, "announced", "eth_to_xlm", 0);
    expectGauge(text, "announced", "xlm_to_eth", 0);
    expectGauge(text, "completed", "xlm_to_eth", 0);
    expectGauge(text, "expired", "eth_to_xlm", 0);

    closeDb(dir, db);
  });

  it("resets absent buckets across two consecutive scrapes", async () => {
    const dir = makeDbDir();
    const db = await openDatabase(`file:${dir}/test.db`);
    const repo = new OrdersRepository(db);
    seedRepo(repo);
    const orders = new OrderService(repo, log);

    const first = await snapshotCounts(orders);
    expectGauge(first, "dst_locked", "xlm_to_eth", 1);

    // Wipe the store and scrape again: the previously populated bucket must
    // be reset to 0, not linger at its old value.
    await db.prepare("DELETE FROM orders").run();
    const second = await snapshotCounts(orders);
    expectGauge(second, "dst_locked", "xlm_to_eth", 0);
    expectGauge(second, "announced", "eth_to_xlm", 0);

    closeDb(dir, db);
  });

  it("keeps addresses, order ids, and amounts out of metric labels", async () => {
    const dir = makeDbDir();
    const db = await openDatabase(`file:${dir}/test.db`);
    const repo = new OrdersRepository(db);
    seedRepo(repo);
    const orders = new OrderService(repo, log);

    const text = await snapshotCounts(orders);

    expect(text).not.toContain(ETH_ADDR);
    expect(text).not.toContain(XLM_ADDR);
    expect(text).not.toContain("order-announced-eth");
    expect(text).not.toContain("1000000000000000000");
    expect(text).not.toContain("0xlock1");

    closeDb(dir, db);
  });

  it("exposes the gauges through the /metrics route", async () => {
    const dir = makeDbDir();
    const db = await openDatabase(`file:${dir}/test.db`);
    const repo = new OrdersRepository(db);
    seedRepo(repo);
    const orders = new OrderService(repo, log);

    const app = express();
    app.use(metricsRoutes(orders));
    const res = await request(app).get("/metrics").expect(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    const body = res.text;
    expect(body).toContain("coordinator_orders_by_status_and_direction");
    expectGauge(body, "announced", "eth_to_xlm", 1);
    expect(body).not.toContain(ETH_ADDR);

    closeDb(dir, db);
  });

  it("registers the gauge in the default metrics registry", () => {
    expect(ordersByStatusAndDirection).toBeDefined();
  });
});
