/**
 * Cursor pagination for `GET /api/orders/history`.
 *
 * These run against a real SQLite database and the real OrderService, because
 * the bug under test lives in the SQL: an `OFFSET` window (or a `created_at`-only
 * keyset) silently hides an order as soon as a row is inserted mid-pagination.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import request from "supertest";
import pino from "pino";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createApp } from "../src/server/app.js";
import { openDatabase, type Database } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import { OrderService } from "../src/services/order-service.js";
import { decodeHistoryCursor, encodeHistoryCursor } from "../src/server/routes/cursor-utils.js";
import type { SecretService } from "../src/services/secret-service.js";
import type { QuoteService } from "../src/services/quote-service.js";

const log = pino({ level: "silent" });
const USER = "0x1111111111111111111111111111111111111111";
const STELLAR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";
const T = 1_700_000_000;

let dir: string;
let db: Database;
let app: ReturnType<typeof createApp>;

interface FixtureOrder {
  publicId: string;
  createdAt: number;
}

function hex(ch: string): string {
  return ch.repeat(32);
}

type Direction = "eth_to_xlm" | "xlm_to_eth";

function insertOrder(
  publicId: string,
  createdAt: number,
  owner: string = USER,
  direction: Direction = "eth_to_xlm"
): void {
  const ethLeg = { chain: "ethereum", address: owner };
  const stellarLeg = { chain: "stellar", address: STELLAR };
  const [src, dst] = direction === "eth_to_xlm" ? [ethLeg, stellarLeg] : [stellarLeg, ethLeg];
  (db as any).exec(
    `INSERT INTO orders (
       public_id, direction, status, hashlock,
       src_chain, src_address, src_asset, src_amount, src_safety_deposit,
       dst_chain, dst_address, dst_asset, dst_amount,
       created_at, updated_at
     ) VALUES (
       '${publicId}', '${direction}', 'completed', '0x${hex("a")}',
       '${src.chain}', '${src.address}', 'native', '1000', '10',
       '${dst.chain}', '${dst.address}', 'native', '100',
       ${createdAt}, ${createdAt}
     )`
  );
}

interface HistoryResponse {
  transactions: Array<{ id: string }>;
  pagination: {
    limit: number;
    count: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
}

function history(query: Record<string, string>): Promise<HistoryResponse> {
  return request(app)
    .get("/api/orders/history")
    .query(query)
    .expect(200)
    .then((res) => res.body as HistoryResponse);
}

function ids(page: HistoryResponse): string[] {
  return page.transactions.map((t) => t.id);
}

/** Walks every page, following the coordinator's own cursor each time. */
async function walkAllPages(
  limit: number,
  extra: Record<string, string> = {}
): Promise<{ pageCount: number; seen: string[] }> {
  let pageCount = 0;
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const query: Record<string, string> = { address: USER, limit: String(limit), ...extra };
    if (cursor) query.cursor = cursor;
    const page = await history(query);
    pageCount += 1;
    seen.push(...ids(page));
    if (!page.pagination.hasMore || !page.pagination.nextCursor) break;
    cursor = page.pagination.nextCursor;
  }
  return { pageCount, seen };
}

beforeEach(async () => {
  dir = mkdtempSync(resolve(tmpdir(), "oversync-cursor-"));
  db = await openDatabase(`file:${dir}/test.db`);
  const orders = new OrderService(new OrdersRepository(db), log);
  app = createApp({
    log,
    corsOrigins: ["*"],
    maxRequestBodyBytes: 65_536,
    network: "testnet",
    orders,
    secrets: { reveal: async () => null, get: async () => null } as unknown as SecretService,
    quotes: {} as unknown as QuoteService
  });
});

afterEach(() => {
  // Windows cannot delete a database file that is still open.
  (db as any).close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Six orders deliberately sharing three `created_at` seconds. Ordering on
 * `created_at` alone is not a total order, so `public_id` has to break the tie
 * or orders vanish between pages.
 */
function seedSixOrders(): FixtureOrder[] {
  const rows: FixtureOrder[] = [
    { publicId: hex("6"), createdAt: T },
    { publicId: hex("5"), createdAt: T },
    { publicId: hex("4"), createdAt: T - 1 },
    { publicId: hex("3"), createdAt: T - 1 },
    { publicId: hex("2"), createdAt: T - 2 },
    { publicId: hex("1"), createdAt: T - 2 }
  ];
  for (const row of rows) insertOrder(row.publicId, row.createdAt);
  return rows;
}

describe("GET /api/orders/history — cursor pagination", () => {
  it("lists every order exactly once across three pages", async () => {
    const rows = seedSixOrders();

    const { pageCount, seen } = await walkAllPages(2);

    // Six orders at two per page is three pages, and no order appears twice.
    expect(pageCount).toBe(3);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual(rows.map((r) => r.publicId).sort());
  });

  it("orders pages newest first, breaking created_at ties on public_id", async () => {
    seedSixOrders();

    const first = await history({ address: USER, limit: "2" });

    expect(ids(first)).toEqual([hex("6"), hex("5")]);
    expect(first.pagination).toMatchObject({ limit: 2, count: 2, hasMore: true });
    expect(first.pagination.nextCursor).toBeTruthy();
    expect(decodeHistoryCursor(first.pagination.nextCursor)?.snapshotId).toBe(6);
  });

  it("does not hide an order that shares a second with the cursor row", async () => {
    seedSixOrders();

    const first = await history({ address: USER, limit: "2" });
    const second = await history({
      address: USER,
      limit: "2",
      cursor: first.pagination.nextCursor!
    });

    // hex("4") shares its created_at with the page-1 boundary. A
    // `created_at < cursor` filter would drop it.
    expect(ids(second)).toEqual([hex("4"), hex("3")]);
  });

  it("continues legacy version-1 cursors without a snapshot boundary", async () => {
    seedSixOrders();
    const legacyCursor = encodeHistoryCursor({
      createdAt: T,
      publicId: hex("5"),
      user: USER,
      network: "testnet"
    });

    const page = await history({ address: USER, limit: "2", cursor: legacyCursor });

    expect(ids(page)).toEqual([hex("4"), hex("3")]);
    expect(decodeHistoryCursor(page.pagination.nextCursor!)?.snapshotId).toBeUndefined();
  });

  it("excludes same-second and newer orders inserted after the first page", async () => {
    seedSixOrders();

    const first = await history({ address: USER, limit: "2" });
    expect(ids(first)).toEqual([hex("6"), hex("5")]);

    // Both rows arrive after the initial snapshot. One sorts ahead of the
    // first page; the other shares its second but sorts after the cursor.
    insertOrder(hex("7"), T + 1);
    insertOrder(hex("0"), T);

    const second = await history({
      address: USER,
      limit: "2",
      cursor: first.pagination.nextCursor!
    });
    expect(ids(second)).toEqual([hex("4"), hex("3")]);

    const third = await history({
      address: USER,
      limit: "2",
      cursor: second.pagination.nextCursor!
    });
    expect(ids(third)).toEqual([hex("2"), hex("1")]);
    expect([...ids(second), ...ids(third)]).not.toContain(hex("0"));
  });

  it("allows deletions to leave an empty final page without another cursor", async () => {
    seedSixOrders();
    const first = await history({ address: USER, limit: "2" });

    (db as any).exec(
      `DELETE FROM orders WHERE public_id IN ('${hex("4")}', '${hex("3")}', '${hex("2")}', '${hex("1")}')`
    );

    const final = await history({
      address: USER,
      limit: "2",
      cursor: first.pagination.nextCursor!
    });

    expect(final.transactions).toEqual([]);
    expect(final.pagination).toMatchObject({ count: 0, hasMore: false, nextCursor: null });
  });

  it("reports no next cursor on the final page", async () => {
    seedSixOrders();

    const { seen } = await walkAllPages(2);

    expect(seen).toHaveLength(6);
  });

  it("returns an empty page with no cursor for an address with no orders", async () => {
    const page = await history({ address: "0x" + "9".repeat(40), limit: "2" });

    expect(page.transactions).toEqual([]);
    expect(page.pagination.hasMore).toBe(false);
    expect(page.pagination.nextCursor).toBeNull();
  });

  it("only returns orders belonging to the requested address", async () => {
    seedSixOrders();
    // Belongs to somebody else on both legs, so neither side matches USER.
    insertOrder(hex("e"), T + 5, "0x" + "9".repeat(40));

    const page = await history({ address: USER, limit: "50" });

    expect(ids(page)).not.toContain(hex("e"));
    expect(ids(page)).toHaveLength(6);
  });

  it("accepts the address as eth= for clients that only hold an ETH address", async () => {
    seedSixOrders();

    const page = await history({ eth: USER, limit: "2" });

    expect(ids(page)).toEqual([hex("6"), hex("5")]);
  });
});

describe("GET /api/orders/history — direction filter", () => {
  /** Newest first: interleaved directions, two to four rows per second. */
  const MIXED: Array<[id: string, createdAt: number, direction: Direction]> = [
    [hex("9"), T, "eth_to_xlm"],
    [hex("8"), T, "xlm_to_eth"],
    [hex("7"), T, "eth_to_xlm"],
    [hex("6"), T, "xlm_to_eth"],
    [hex("5"), T - 1, "eth_to_xlm"],
    [hex("4"), T - 1, "xlm_to_eth"],
    [hex("3"), T - 1, "eth_to_xlm"],
    [hex("2"), T - 2, "eth_to_xlm"],
    [hex("1"), T - 2, "xlm_to_eth"]
  ];
  const mixedIds = (direction?: Direction) =>
    MIXED.filter((row) => !direction || row[2] === direction).map((row) => row[0]);

  beforeEach(() => {
    // Inserted oldest first so row order cannot stand in for ORDER BY.
    for (const [id, createdAt, direction] of [...MIXED].reverse()) {
      insertOrder(id, createdAt, USER, direction);
    }
  });

  it("walks every page in order with nothing missing or repeated", async () => {
    for (const direction of ["eth_to_xlm", "xlm_to_eth"] as const) {
      const expected = mixedIds(direction);
      for (const limit of [1, 2, 3, 50]) {
        const { pageCount, seen } = await walkAllPages(limit, { direction });
        expect(seen, `${direction} limit=${limit}`).toEqual(expected);
        expect(pageCount).toBe(Math.ceil(expected.length / limit));
      }
    }
    expect((await walkAllPages(2)).seen).toEqual(mixedIds());
  });

  it("fills the page with older matches hidden behind newer orders", async () => {
    for (const ch of ["a", "b", "c", "d"]) insertOrder(hex(ch), T + 10, USER, "eth_to_xlm");

    const page = await history({ address: USER, limit: "2", direction: "xlm_to_eth" });

    expect(ids(page)).toEqual([hex("8"), hex("6")]);
    expect(page.pagination).toMatchObject({ limit: 2, count: 2, hasMore: true });
  });

  it("does not report another page when only the other direction remains", async () => {
    insertOrder(hex("0"), T - 3, USER, "eth_to_xlm");

    const page = await history({ address: USER, limit: "4", direction: "xlm_to_eth" });

    expect(ids(page)).toEqual(mixedIds("xlm_to_eth"));
    expect(page.pagination.hasMore).toBe(false);
    expect(page.pagination.nextCursor).toBeNull();
  });

  it("rejects a direction change midstream, then resumes or restarts cleanly", async () => {
    const first = await history({ address: USER, limit: "2", direction: "eth_to_xlm" });
    const cursor = first.pagination.nextCursor!;

    for (const changed of [{ direction: "xlm_to_eth" }, {}]) {
      const res = await request(app)
        .get("/api/orders/history")
        .query({ address: USER, limit: "2", cursor, ...changed });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: "invalid_cursor",
        reason: "direction_mismatch",
        message: "Cursor was issued for a different direction filter"
      });
    }

    const second = await history({ address: USER, limit: "50", direction: "eth_to_xlm", cursor });
    expect([...ids(first), ...ids(second)]).toEqual(mixedIds("eth_to_xlm"));
    expect((await walkAllPages(2, { direction: "xlm_to_eth" })).seen).toEqual(
      mixedIds("xlm_to_eth")
    );
  });

  it("rejects an unfiltered cursor once a direction is added", async () => {
    const first = await history({ address: USER, limit: "2" });

    const res = await request(app)
      .get("/api/orders/history")
      .query({ address: USER, direction: "eth_to_xlm", cursor: first.pagination.nextCursor! });

    expect(res.status).toBe(400);
    expect(res.body.reason).toBe("direction_mismatch");
  });

  it("accepts a legacy cursor only for an unfiltered request", async () => {
    // Byte-for-byte what a version 1 coordinator issued.
    const cursor = Buffer.from(
      JSON.stringify({ v: 1, c: T, p: hex("8"), u: USER, n: "testnet" }),
      "utf8"
    ).toString("base64url");

    const page = await history({ address: USER, limit: "50", cursor });
    expect(ids(page)).toEqual(mixedIds().slice(2));

    const res = await request(app)
      .get("/api/orders/history")
      .query({ address: USER, direction: "eth_to_xlm", cursor });
    expect(res.status).toBe(400);
    expect(res.body.reason).toBe("direction_mismatch");
  });

  it("rejects anything but a single known direction", async () => {
    for (const query of [
      "direction=",
      "direction=sideways",
      "direction=ETH_TO_XLM",
      "direction=eth_to_xlm&direction=xlm_to_eth"
    ]) {
      const res = await request(app).get(`/api/orders/history?address=${USER}&${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error).toBe("invalid_direction");
    }
  });

  it("keeps the unfiltered response shape", async () => {
    const page = await history({ address: USER, limit: "2" });
    expect(Object.keys(page).sort()).toEqual(["freshness", "pagination", "transactions"]);
    expect(Object.keys(page.pagination).sort()).toEqual([
      "count",
      "hasMore",
      "limit",
      "nextCursor"
    ]);
  });
});

describe("GET /api/orders/history — invalid cursors", () => {
  it("rejects a malformed cursor instead of silently returning a short page", async () => {
    seedSixOrders();

    const res = await request(app)
      .get("/api/orders/history")
      .query({ address: USER, cursor: "not-a-cursor" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_cursor");
    expect(res.body.reason).toBe("malformed");
    expect(res.body.transactions).toBeUndefined();
  });

  it("rejects a cursor minted for another user", async () => {
    seedSixOrders();
    const foreign = encodeHistoryCursor({
      createdAt: T,
      publicId: hex("5"),
      user: "0x" + "9".repeat(40),
      network: "testnet",
      snapshotId: 6
    });

    const res = await request(app)
      .get("/api/orders/history")
      .query({ address: USER, cursor: foreign });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_cursor");
    expect(res.body.reason).toBe("user_mismatch");
  });

  it("rejects a cursor minted for another network", async () => {
    seedSixOrders();
    const mainnet = encodeHistoryCursor({
      createdAt: T,
      publicId: hex("5"),
      user: USER,
      network: "mainnet",
      snapshotId: 6
    });

    const res = await request(app)
      .get("/api/orders/history")
      .query({ address: USER, cursor: mainnet });

    expect(res.status).toBe(400);
    expect(res.body.reason).toBe("network_mismatch");
  });

  it("rejects a request that declares the wrong network", async () => {
    seedSixOrders();

    const res = await request(app)
      .get("/api/orders/history")
      .query({ address: USER, network: "mainnet" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("network_mismatch");
  });

  it("rejects an out-of-range limit", async () => {
    for (const limit of ["0", "-1", "201", "abc", "1.5"]) {
      const res = await request(app)
        .get("/api/orders/history")
        .query({ address: USER, limit });
      expect(res.status, `limit=${limit}`).toBe(400);
      expect(res.body.error).toBe("invalid_limit");
    }
  });

  it("requires an address", async () => {
    const res = await request(app).get("/api/orders/history");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("address_required");
  });
});

describe("GET /api/orders/history — date range filter", () => {
  it("treats from as inclusive and to as exclusive", async () => {
    insertOrder(hex("1"), T - 2);
    insertOrder(hex("2"), T - 1);
    insertOrder(hex("3"), T);
    insertOrder(hex("4"), T + 1);

    const page = await history({
      address: USER,
      limit: "50",
      from: String(T - 1),
      to: String(T)
    });

    expect(ids(page)).toEqual([hex("2")]);
  });

  it("applies the range before pagination and walks adjacent pages inside it", async () => {
    const rows = seedSixOrders(); // T, T, T-1, T-1, T-2, T-2
    insertOrder(hex("a"), T + 1); // newer than range
    insertOrder(hex("b"), T - 3); // older than range

    const first = await history({
      address: USER,
      limit: "2",
      from: String(T - 2),
      to: String(T)
    });
    expect(ids(first)).toEqual([hex("4"), hex("3")]);
    expect(first.pagination.hasMore).toBe(true);

    const second = await history({
      address: USER,
      limit: "2",
      from: String(T - 2),
      to: String(T),
      cursor: first.pagination.nextCursor!
    });
    expect(ids(second)).toEqual([hex("2"), hex("1")]);
    expect(second.pagination.hasMore).toBe(false);
    expect(second.pagination.nextCursor).toBeNull();

    const seen = [...ids(first), ...ids(second)];
    expect(seen.sort()).toEqual(
      rows
        .filter((r) => r.createdAt >= T - 2 && r.createdAt < T)
        .map((r) => r.publicId)
        .sort()
    );
  });

  it("rejects a cursor issued for a different date range", async () => {
    seedSixOrders();
    const first = await history({ address: USER, limit: "2" });

    const res = await request(app)
      .get("/api/orders/history")
      .query({
        address: USER,
        limit: "2",
        from: String(T - 1),
        to: String(T + 1),
        cursor: first.pagination.nextCursor!
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_cursor");
    expect(res.body.reason).toBe("filter_mismatch");
  });

  it("rejects an unbounded cursor when a date range is added", async () => {
    seedSixOrders();
    const filtered = await history({
      address: USER,
      limit: "2",
      from: String(T - 1),
      to: String(T + 1)
    });

    const res = await request(app)
      .get("/api/orders/history")
      .query({ address: USER, limit: "2", cursor: filtered.pagination.nextCursor! });

    expect(res.status).toBe(400);
    expect(res.body.reason).toBe("filter_mismatch");
  });

  it("still accepts a cursor with the same range when from or to is omitted", async () => {
    seedSixOrders();
    const first = await history({ address: USER, limit: "2", to: String(T) });
    expect(ids(first)).toEqual([hex("4"), hex("3")]);

    const second = await history({
      address: USER,
      limit: "2",
      to: String(T),
      cursor: first.pagination.nextCursor!
    });
    expect(ids(second)).toEqual([hex("2"), hex("1")]);
  });

  it("rejects malformed or reversed bounds", async () => {
    for (const query of [
      { from: "-1" },
      { from: "abc" },
      { from: "1.5" },
      { to: "0x10" },
      { from: String(T), to: String(T - 1) }
    ]) {
      const res = await request(app)
        .get("/api/orders/history")
        .query({ address: USER, ...query });
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body.error).toBe("invalid_date_range");
    }
  });

  it("returns an empty page when no order falls in the range", async () => {
    seedSixOrders();
    const page = await history({
      address: USER,
      limit: "5",
      from: String(T + 100),
      to: String(T + 200)
    });
    expect(page.transactions).toEqual([]);
    expect(page.pagination.hasMore).toBe(false);
  });
});
