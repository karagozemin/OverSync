import { describe, it, expect, beforeEach, afterEach } from "vitest";
import request from "supertest";
import express from "express";
import pino from "pino";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase, type Database } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import { OrderService } from "../src/services/order-service.js";
import { ordersRoutes } from "../src/server/routes/orders.js";

const log = pino({ level: "silent" });
const USER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const STELLAR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";
const T = 1_700_000_000;

let dir: string;
let db: Database;
let app: ReturnType<typeof express>;
let nowSeconds = T;

function buildApp(staleAfterSeconds = 300) {
  const orders = new OrderService(new OrdersRepository(db), log);
  const instance = express();
  instance.use(express.json());
  instance.use(
    "/api",
    ordersRoutes(orders, {
      network: "testnet",
      now: () => nowSeconds,
      historyStaleAfterSeconds: staleAfterSeconds
    })
  );
  return instance;
}

function hash(seed: string): string {
  return "0x" + seed.repeat(64).slice(0, 64);
}

function insertOrder(
  publicId: string,
  createdAt: number,
  updatedAt: number,
  owner: string = USER
): void {
  (db as any).exec(
    `INSERT INTO orders (
       public_id, direction, status, hashlock,
       src_chain, src_address, src_asset, src_amount, src_safety_deposit,
       dst_chain, dst_address, dst_asset, dst_amount,
       created_at, updated_at
     ) VALUES (
       '${publicId}', 'eth_to_xlm', 'completed', '${hash(publicId.slice(0, 1) || "a")}',
       'ethereum', '${owner}', 'native', '1000', '10',
       'stellar', '${STELLAR}', 'native', '100',
       ${createdAt}, ${updatedAt}
     )`
  );
}

interface HistoryBody {
  transactions: Array<{ id: string }>;
  pagination: { hasMore: boolean; nextCursor: string | null };
  freshness: {
    state: "fresh" | "stale" | "unknown";
    observedAt: number | null;
    referenceTime: number;
    ageSeconds: number | null;
    staleAfterSeconds: number;
  };
}

async function fetchHistory(query: Record<string, string>): Promise<HistoryBody> {
  const res = await request(app).get("/api/orders/history").query(query).expect(200);
  return res.body as HistoryBody;
}

beforeEach(async () => {
  dir = mkdtempSync(resolve(tmpdir(), "oversync-freshness-test-"));
  db = await openDatabase(`file:${dir}/test.db`);
  nowSeconds = T;
  app = buildApp();
});

afterEach(() => {
  (db as any).close?.();
  rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/orders/history freshness metadata", () => {
  it("reports an explicit unknown state for an empty scope", async () => {
    const body = await fetchHistory({ address: USER });

    expect(body.transactions).toEqual([]);
    expect(body.freshness).toEqual({
      state: "unknown",
      observedAt: null,
      referenceTime: T,
      ageSeconds: null,
      staleAfterSeconds: 300
    });
  });

  it("reports fresh and stale observations against the reference time", async () => {
    insertOrder("freshorder00000000000000000000001", T - 10, T - 10);
    let body = await fetchHistory({ address: USER });
    expect(body.freshness).toEqual({
      state: "fresh",
      observedAt: T - 10,
      referenceTime: T,
      ageSeconds: 10,
      staleAfterSeconds: 300
    });

    (db as any).exec(
      `UPDATE orders SET updated_at = ${T - 1000} WHERE public_id = 'freshorder00000000000000000000001'`
    );
    body = await fetchHistory({ address: USER });
    expect(body.freshness).toMatchObject({
      state: "stale",
      observedAt: T - 1000,
      referenceTime: T,
      ageSeconds: 1000
    });
  });

  it("treats a future observation timestamp as fresh with zero age", async () => {
    insertOrder("futureorder0000000000000000000001", T - 5, T + 60);

    const body = await fetchHistory({ address: USER });

    expect(body.freshness).toEqual({
      state: "fresh",
      observedAt: T + 60,
      referenceTime: T,
      ageSeconds: 0,
      staleAfterSeconds: 300
    });
  });

  it("keeps freshness scope-wide across paginated and filtered pages", async () => {
    const olderId = "a".repeat(32);
    const newerId = "b".repeat(32);
    const otherId = "c".repeat(32);
    insertOrder(olderId, T - 100, T - 100);
    insertOrder(newerId, T - 20, T - 20);
    // Another address must never influence this scope's freshness.
    insertOrder(otherId, T - 1, T - 1, OTHER);

    const first = await fetchHistory({ address: USER, limit: "1" });
    expect(first.transactions.map((tx) => tx.id)).toEqual([newerId]);
    expect(first.freshness.observedAt).toBe(T - 20);
    expect(first.pagination.hasMore).toBe(true);

    const second = await fetchHistory({
      address: USER,
      limit: "1",
      cursor: first.pagination.nextCursor!
    });
    expect(second.transactions.map((tx) => tx.id)).toEqual([olderId]);
    expect(second.freshness.observedAt).toBe(T - 20);

    const ethAlias = await fetchHistory({ eth: USER, limit: "1" });
    expect(ethAlias.freshness.observedAt).toBe(T - 20);
  });

  it("includes destination-side observations for the same address", async () => {
    insertOrder("dstowner000000000000000000000001", T - 50, T - 5, OTHER);
    (db as any).exec(
      `UPDATE orders SET dst_address = '${USER}' WHERE public_id = 'dstowner000000000000000000000001'`
    );

    const body = await fetchHistory({ address: USER });

    expect(body.freshness.observedAt).toBe(T - 5);
    expect(body.freshness.state).toBe("fresh");
  });
});
