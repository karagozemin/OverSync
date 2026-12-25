import { randomBytes } from "node:crypto";
import { toStorageError, type Database } from "./db.js";
import type {
  OrderFailureCode,
  OrderTransitionAction
} from "../state-machine/order-machine.js";
import { ORDER_FAILURE_CODES } from "../state-machine/order-machine.js";

type DatabaseT = Database;
type Statement = ReturnType<DatabaseT["prepare"]>;
type StatementResult = { changes: number; lastInsertRowid: number };
type AsyncCapableStatement = Statement & {
  runAsync?: (...params: any[]) => Promise<StatementResult>;
  getAsync?: (...params: any[]) => Promise<unknown>;
  allAsync?: (...params: any[]) => Promise<unknown[]>;
};

export interface OrderSnapshot {
  orderId: string;
  currentState: OrderStatus;
  transitions: string[];
  publicTxHashes: string[];
  timestamps: {
    createdAt: number;
    updatedAt: number;
  };
  direction: Direction;
  outcomeSummary: string;
}

export type OrderStatus =
  | "announced"
  | "src_locked"
  | "dst_locked"
  | "secret_revealed"
  | "completed"
  | "refunded"
  | "failed"
  | "expired";

export type Chain = "ethereum" | "stellar";
/** Listener identity: the Stellar side is observed through Soroban RPC. */
export type ChainName = "ethereum" | "soroban";

export interface ChainCursor {
  chain: ChainName;
  networkId: string;
  /** Last fully processed Ethereum block / Soroban ledger. */
  position: number;
  /** Opaque RPC pagination cursor (Soroban), if any. */
  cursor: string | null;
}
export const DIRECTIONS = ["eth_to_xlm", "xlm_to_eth"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export function isDirection(value: unknown): value is Direction {
  return DIRECTIONS.some((direction) => direction === value);
}

export interface OrderRow {
  id: number;
  publicId: string;
  direction: Direction;
  status: OrderStatus;
  hashlock: string;
  srcChain: Chain;
  srcAddress: string;
  srcAsset: string;
  srcAmount: string;
  srcSafetyDeposit: string;
  srcOrderId: string | null;
  srcLockTx: string | null;
  srcLockBlock: number | null;
  srcTimelock: number | null;
  dstChain: Chain;
  dstAddress: string;
  dstAsset: string;
  dstAmount: string;
  dstOrderId: string | null;
  dstLockTx: string | null;
  dstLockBlock: number | null;
  dstTimelock: number | null;
  preimage: string | null;
  secretRevealedTx: string | null;
  resolverAddress: string | null;
  fixture: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OrderMetrics {
  totalOrders: number;
  byStatus: Record<string, number>;
  completedOrders: number;
  refundedOrders: number;
  staleExpiredOrders: number;
  lastUpdatedTimestamp: number | null;
}

/** One row of the status × direction aggregate: label values contain no addresses, order ids, or amounts. */
export interface OrderCountByStatusDirection {
  status: string;
  direction: string;
  count: number;
}

/** Lifecycle stages the coordinator persists. Kept in sync with the `orders.status` CHECK constraint. */
export const KNOWN_ORDER_STATUSES: readonly OrderStatus[] = [
  "announced",
  "src_locked",
  "dst_locked",
  "secret_revealed",
  "completed",
  "refunded",
  "failed",
  "expired"
];

/** The two fill directions the coordinator serves. */
export const KNOWN_ORDER_DIRECTIONS: readonly Direction[] = ["eth_to_xlm", "xlm_to_eth"];

/**
 * Normalize a status value read from the store into a safe metric label.
 * Anything outside the known lifecycle set is bucketed under "unknown"
 * instead of being dropped or crashing the scrape.
 */
export function normalizeStatusLabel(value: string): string {
  return KNOWN_ORDER_STATUSES.includes(value as OrderStatus) ? value : "unknown";
}

/**
 * Normalize a direction value read from the store into a safe metric label.
 */
export function normalizeDirectionLabel(value: string): string {
  return KNOWN_ORDER_DIRECTIONS.includes(value as Direction) ? value : "unknown";
}

export interface OrderTransitionSummary {
  from: OrderStatus | null;
  to: OrderStatus;
  timestamp: number;
  txHash: string | null;
  category: string;
}

/**
 * A transition the state machine refused. Persisted so an operator can audit
 * who tried to move an order illegally and why the stored status did not
 * change (issue #252).
 */
export interface OrderRejectedTransition {
  from: OrderStatus;
  /** Status the writer tried to write. */
  to: OrderStatus;
  action: OrderTransitionAction | null;
  /** Stable machine-readable code — see `docs/API_ERRORS.md`. */
  code: OrderFailureCode;
  reason: string;
  txHash: string | null;
  /** Which writer refused it: `order-service`, `ethereum-listener`, … */
  writer: string;
  timestamp: number;
}

export interface RejectedTransitionSummary {
  windowStart: number;
  windowEnd: number;
  total: number;
  byCategory: Record<string, number>;
  byCode: Record<string, number>;
  readSucceeded: true;
}

export interface DailyDirectionCounts {
  eth_to_xlm: number;
  xlm_to_eth: number;
  total: number;
}

export interface DailyOrderMilestone {
  day: string;
  created: DailyDirectionCounts;
  completed: DailyDirectionCounts;
  refunded: DailyDirectionCounts;
  failed: DailyDirectionCounts;
}

export interface DailyOrderCompletionReport {
  startDay: string;
  endDay: string;
  days: DailyOrderMilestone[];
}

export type OrderConsistencyDiagnostic =
  | "missing_history"
  | "inconsistent_final_state"
  | "chronology_error";

export interface OrderConsistencyIssue {
  orderId: string;
  diagnostics: OrderConsistencyDiagnostic[];
  rejectedTransitions: number;
}

export interface OrderConsistencyReport {
  summary: {
    scanned: number;
    missingHistory: number;
    inconsistentFinalStates: number;
    chronologyErrors: number;
    rejectedOnly: number;
  };
  issues: OrderConsistencyIssue[];
  nextCursor: { createdAt: number; publicId: string } | null;
  complete: boolean;
}

export interface RejectedTransitionInput {
  publicId: string;
  from: OrderStatus;
  to: OrderStatus;
  action: OrderTransitionAction | null;
  code: OrderFailureCode;
  reason: string;
  txHash?: string | null;
  writer?: string;
}

/** `order_events.event_type` used to persist refused transitions. */
export const TRANSITION_REJECTED_EVENT = "transition_rejected";

/** `order_events.event_type` used for applied transitions. */
export const TRANSITION_SUMMARY_EVENT = "transition_summary";

interface OrderEventDbRow {
  id: number;
  order_id: number;
  event_type: string;
  payload_json: string;
  created_at: number;
}
export interface AnnounceOrderInput {
  direction: Direction;
  hashlock: string;
  srcChain: Chain;
  srcAddress: string;
  srcAsset: string;
  srcAmount: string;
  srcSafetyDeposit: string;
  dstChain: Chain;
  dstAddress: string;
  dstAsset: string;
  dstAmount: string;
}

interface OrderDbRow {
  id: number;
  public_id: string;
  direction: Direction;
  status: OrderStatus;
  hashlock: string;
  src_chain: Chain;
  src_address: string;
  src_asset: string;
  src_amount: string;
  src_safety_deposit: string;
  src_order_id: string | null;
  src_lock_tx: string | null;
  src_lock_block: number | null;
  src_timelock: number | null;
  dst_chain: Chain;
  dst_address: string;
  dst_asset: string;
  dst_amount: string;
  dst_order_id: string | null;
  dst_lock_tx: string | null;
  dst_lock_block: number | null;
  dst_timelock: number | null;
  preimage: string | null;
  secret_revealed_tx: string | null;
  resolver_address: string | null;
  fixture: number;
  created_at: number;
  updated_at: number;
}

interface OrderHistoryDbRow extends OrderDbRow {
  history_snapshot_id: number | null;
}

export interface OrderHistoryPage {
  rows: OrderRow[];
  snapshotId: number | null;
}

function rowToOrder(r: OrderDbRow): OrderRow {
  return {
    id: Number(r.id),
    publicId: r.public_id,
    direction: r.direction,
    status: r.status,
    hashlock: r.hashlock,
    srcChain: r.src_chain,
    srcAddress: r.src_address,
    srcAsset: r.src_asset,
    srcAmount: r.src_amount,
    srcSafetyDeposit: r.src_safety_deposit,
    srcOrderId: r.src_order_id,
    srcLockTx: r.src_lock_tx,
    srcLockBlock: r.src_lock_block,
    srcTimelock: r.src_timelock,
    dstChain: r.dst_chain,
    dstAddress: r.dst_address,
    dstAsset: r.dst_asset,
    dstAmount: r.dst_amount,
    dstOrderId: r.dst_order_id,
    dstLockTx: r.dst_lock_tx,
    dstLockBlock: r.dst_lock_block,
    dstTimelock: r.dst_timelock,
    preimage: r.preimage,
    secretRevealedTx: r.secret_revealed_tx,
    resolverAddress: r.resolver_address,
    fixture: Boolean(r.fixture),
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

export class OrdersRepository {
  private readonly insertStmt: Statement;
  private readonly insertFullStmt: Statement;
  private readonly byPublicId: Statement;
  private readonly byHashlock: Statement;
  private readonly byAddress: Statement;
  private readonly latestObservation: Statement;
  private readonly bySrcOrderId: Statement;
  private readonly byDstOrderId: Statement;
  private readonly byPreimage: Statement;
  private readonly insertOrderEvent: Statement;
  private readonly transitionsByOrderId: Statement;
  private readonly updateStatus: Statement;
  private readonly updateSrcLock: Statement;
  private readonly updateDstLock: Statement;
  private readonly updateSecret: Statement;
  private readonly completedOrderRows: Statement;
  private readonly metricsByStatus: Statement;
  private readonly metricsByStatusDirection: Statement;
  private readonly metricsTotal: Statement;
  private readonly metricsLastUpdated: Statement;
    // Opt-in fixture reset/remove path (issue #161). Only ever returns rows
  // whose `fixture = 1` and is the only place those rows are deleted.
  private readonly countFixturesStmt: Statement;
  private readonly removeFixturesStmt: Statement;
  private readonly getCursorStmt: Statement;
  private readonly upsertCursorStmt: Statement;
  private readonly insertProcessedEventStmt: Statement;
  private readonly hasProcessedEventStmt: Statement;
  private readonly allOrdersPage: Statement;
  private readonly rejectedInWindow: Statement;

  constructor(private readonly db: DatabaseT) {
    this.insertStmt = db.prepare(`
      INSERT INTO orders (
        public_id, direction, status, hashlock,
        src_chain, src_address, src_asset, src_amount, src_safety_deposit,
        dst_chain, dst_address, dst_asset, dst_amount
      ) VALUES (
        :publicId, :direction, 'announced', :hashlock,
        :srcChain, :srcAddress, :srcAsset, :srcAmount, :srcSafetyDeposit,
        :dstChain, :dstAddress, :dstAsset, :dstAmount
      )
    `);
    this.byPublicId = db.prepare("SELECT * FROM orders WHERE public_id = ?");
    this.byHashlock = db.prepare("SELECT * FROM orders WHERE hashlock = ?");
    // Keyset pagination. `created_at` is only second-resolution, so `public_id`
    // is the tiebreaker that makes the ordering total — without it, rows
    // sharing a second get dropped between pages or repeated. `OFFSET` is
    // deliberately not used. The CTE captures a user-scoped high-water mark
    // in the same statement as the first page, excluding concurrent inserts.
    this.byAddress = db.prepare(`
      WITH history_snapshot AS (
        SELECT MAX(id) AS snapshot_id FROM orders
        WHERE src_address = :addr OR dst_address = :addr
      )
      SELECT orders.*, history_snapshot.snapshot_id AS history_snapshot_id
      FROM orders CROSS JOIN history_snapshot
      WHERE (orders.src_address = :addr OR orders.dst_address = :addr)
        AND (:hasDirection = 0 OR orders.direction = :direction)
        AND (:hasFrom = 0 OR orders.created_at >= :fromTs)
        AND (:hasTo = 0 OR orders.created_at < :toTs)
        AND (
          :hasCursor = 0
          OR orders.created_at < :cursorCreatedAt
          OR (orders.created_at = :cursorCreatedAt AND orders.public_id < :cursorPublicId)
        )
        AND (
          (:captureSnapshot = 1 AND orders.id <= history_snapshot.snapshot_id)
          OR (:hasSnapshot = 1 AND orders.id <= :snapshotId)
          OR :legacyUnbounded = 1
        )
      ORDER BY orders.created_at DESC, orders.public_id DESC
      LIMIT :limit
    `);
    // Newest persisted observation for one address, independent of page size
    // or cursor. Each branch uses the address index, so a history page never
    // needs a full table scan.
    this.latestObservation = db.prepare(`
      SELECT MAX(observed_at) AS ts FROM (
        SELECT MAX(updated_at) AS observed_at FROM orders WHERE src_address = :addr
        UNION ALL
        SELECT MAX(updated_at) AS observed_at FROM orders WHERE dst_address = :addr
      ) AS latest
    `);
    this.bySrcOrderId = db.prepare(`
      SELECT * FROM orders WHERE src_chain = :chain AND src_order_id = :orderId
    `);
    this.byDstOrderId = db.prepare(`
      SELECT * FROM orders WHERE dst_chain = :chain AND dst_order_id = :orderId
    `);
    this.byPreimage = db.prepare("SELECT * FROM orders WHERE preimage = ?");
    this.insertOrderEvent = db.prepare(`
      INSERT INTO order_events (order_id, event_type, payload_json)
      VALUES (:orderId, :eventType, :payloadJson)
    `);
    // Only applied transitions feed the public transition history — refused
    // attempts are persisted with their own event type (see below) so they
    // can be queried on their own without breaking existing consumers.
    this.transitionsByOrderId = db.prepare(`
      SELECT * FROM order_events
      WHERE order_id = :orderId AND event_type = :eventType
      ORDER BY created_at ASC, id ASC
    `);
    this.updateStatus = db.prepare(`
      UPDATE orders
      SET status = :status, updated_at = CAST(strftime('%s','now') AS INTEGER)
      WHERE public_id = :publicId
    `);
    this.updateSrcLock = db.prepare(`
      UPDATE orders SET
        src_order_id = :orderId,
        src_lock_tx = :txHash,
        src_lock_block = :blockNumber,
        src_timelock = :timelock,
        status = CASE WHEN status = 'announced' THEN 'src_locked' ELSE status END,
        updated_at = CAST(strftime('%s','now') AS INTEGER)
      WHERE public_id = :publicId
    `);
    this.updateDstLock = db.prepare(`
      UPDATE orders SET
        dst_order_id = :orderId,
        dst_lock_tx = :txHash,
        dst_lock_block = :blockNumber,
        dst_timelock = :timelock,
        resolver_address = :resolver,
        status = CASE WHEN status IN ('announced', 'src_locked') THEN 'dst_locked' ELSE status END,
        updated_at = CAST(strftime('%s','now') AS INTEGER)
      WHERE public_id = :publicId
    `);
    this.insertFullStmt = db.prepare(`
      INSERT INTO orders (
        public_id, direction, status, hashlock,
        src_chain, src_address, src_asset, src_amount, src_safety_deposit,
        src_order_id, src_lock_tx, src_lock_block, src_timelock,
        dst_chain, dst_address, dst_asset, dst_amount,
        dst_order_id, dst_lock_tx, dst_lock_block, dst_timelock,
        preimage, secret_revealed_tx, resolver_address, fixture
      ) VALUES (
        :publicId, :direction, :status, :hashlock,
        :srcChain, :srcAddress, :srcAsset, :srcAmount, :srcSafetyDeposit,
        :srcOrderId, :srcLockTx, :srcLockBlock, :srcTimelock,
        :dstChain, :dstAddress, :dstAsset, :dstAmount,
        :dstOrderId, :dstLockTx, :dstLockBlock, :dstTimelock,
        :preimage, :secretRevealedTx, :resolverAddress, :fixture
      )
    `);
    this.updateSecret = db.prepare(`
      UPDATE orders SET
        preimage = :preimage,
        secret_revealed_tx = :txHash,
        status = 'secret_revealed',
        updated_at = CAST(strftime('%s','now') AS INTEGER)
      WHERE public_id = :publicId
    `);
    this.completedOrderRows = db.prepare(`
      SELECT * FROM orders
      WHERE status IN ('completed', 'refunded', 'failed', 'expired')
      ORDER BY updated_at DESC
    `);
    this.metricsByStatus = db.prepare(
      "SELECT status, COUNT(*) as count FROM orders GROUP BY status"
    );
    // Aggregate grouped by lifecycle stage and direction. The database does
    // the counting — full order objects are never scanned into memory — and
    // the CHECK constraints on `orders(status, direction)` keep the label
    // set bounded; unknown values are normalized by normalizeStatusLabel /
    // normalizeDirectionLabel.
    this.metricsByStatusDirection = db.prepare(
      "SELECT status, direction, COUNT(*) as count FROM orders GROUP BY status, direction"
    );
    this.metricsTotal = db.prepare(
      "SELECT COUNT(*) as count FROM orders"
    );
    this.metricsLastUpdated = db.prepare(
      "SELECT MAX(updated_at) as ts FROM orders"
    );
    this.countFixturesStmt = db.prepare(
      "SELECT COUNT(*) as count FROM orders WHERE fixture = 1"
    );
    this.removeFixturesStmt = db.prepare(
      "DELETE FROM orders WHERE fixture = 1"
    );
    this.getCursorStmt = db.prepare("SELECT * FROM chain_cursors WHERE chain = ?");
    // Monotonic: a stale writer can never move the cursor backwards, and a
    // write for a different network is a no-op (loadCursor rejects it first).
    this.upsertCursorStmt = db.prepare(`
      INSERT INTO chain_cursors (chain, network_id, position, cursor)
      VALUES (:chain, :networkId, :position, :cursor)
      ON CONFLICT (chain) DO UPDATE SET
        position = excluded.position,
        cursor = excluded.cursor,
        updated_at = CAST(strftime('%s','now') AS INTEGER)
      WHERE chain_cursors.network_id = excluded.network_id
        AND excluded.position >= chain_cursors.position
    `);
    this.insertProcessedEventStmt = db.prepare(`
      INSERT INTO processed_chain_events (event_key, chain, kind, position)
      VALUES (:eventKey, :chain, :kind, :position)
      ON CONFLICT (event_key) DO NOTHING
    `);
    this.hasProcessedEventStmt = db.prepare(
      "SELECT event_key FROM processed_chain_events WHERE event_key = ?"
    );
    this.allOrdersPage = db.prepare(`
      SELECT * FROM orders
      WHERE (
        :hasCursor = 0
        OR created_at < :cursorCreatedAt
        OR (created_at = :cursorCreatedAt AND public_id < :cursorPublicId)
      )
      ORDER BY created_at DESC, public_id DESC
      LIMIT :limit
    `);
    this.rejectedInWindow = db.prepare(`
      SELECT created_at, payload_json
      FROM order_events
      WHERE event_type = :eventType
        AND created_at >= :windowStart
        AND created_at <= :windowEnd
      ORDER BY created_at ASC, id ASC
    `);
  }

  async getChainCursor(chain: ChainName): Promise<ChainCursor | null> {
    const row = await this.get<{
      chain: ChainName;
      network_id: string;
      position: number | string;
      cursor: string | null;
    }>(this.getCursorStmt, chain);
    if (!row) return null;
    return {
      chain: row.chain,
      networkId: row.network_id,
      position: Number(row.position),
      cursor: row.cursor ?? null
    };
  }

  async saveChainCursor(input: {
    chain: ChainName;
    networkId: string;
    position: number;
    cursor?: string | null;
  }): Promise<void> {
    await this.run(this.upsertCursorStmt, {
      chain: input.chain,
      networkId: input.networkId,
      position: input.position,
      cursor: input.cursor ?? null
    });
  }

  async hasProcessedEvent(eventKey: string): Promise<boolean> {
    return (await this.get(this.hasProcessedEventStmt, eventKey)) !== undefined;
  }

  /** Marks an event as applied. Returns false if it was already recorded. */
  async markEventProcessed(input: {
    eventKey: string;
    chain: ChainName;
    kind: string;
    position: number;
  }): Promise<boolean> {
    const result = await this.run(this.insertProcessedEventStmt, input);
    return result.changes === 1;
  }

  private async run(stmt: Statement, ...params: any[]): Promise<StatementResult> {
    try {
      const asyncStmt = stmt as AsyncCapableStatement;
      if (asyncStmt.runAsync) {
        return await asyncStmt.runAsync(...params);
      }
      const result = stmt.run(...params);
      return {
        changes: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid)
      };
    } catch (error) {
      throw toStorageError(error);
    }
  }

  private async get<T>(stmt: Statement, ...params: any[]): Promise<T | undefined> {
    try {
      const asyncStmt = stmt as AsyncCapableStatement;
      if (asyncStmt.getAsync) {
        return ((await asyncStmt.getAsync(...params)) ?? undefined) as T | undefined;
      }
      return stmt.get(...params) as T | undefined;
    } catch (error) {
      throw toStorageError(error);
    }
  }

  private async all<T>(stmt: Statement, ...params: any[]): Promise<T[]> {
    try {
      const asyncStmt = stmt as AsyncCapableStatement;
      if (asyncStmt.allAsync) {
        return (await asyncStmt.allAsync(...params)) as T[];
      }
      return stmt.all(...params) as T[];
    } catch (error) {
      throw toStorageError(error);
    }
  }

  /** Returns the public id of the new order. */
  async announce(input: AnnounceOrderInput): Promise<OrderRow> {
    const publicId = randomBytes(16).toString("hex");
    await this.run(this.insertStmt, { publicId, ...input });
    const row = await this.get<OrderDbRow>(this.byPublicId, publicId);
    if (!row) throw new Error("Failed to insert order");
    const order = rowToOrder(row);
    await this.recordTransition(order.id, null, "announced", null, "created");
    return order;
  }

  async findByPublicId(publicId: string): Promise<OrderRow | null> {
    const row = await this.get<OrderDbRow>(this.byPublicId, publicId);
    return row ? rowToOrder(row) : null;
  }

  async findByHashlock(hashlock: string): Promise<OrderRow | null> {
    const row = await this.get<OrderDbRow>(this.byHashlock, hashlock);
    return row ? rowToOrder(row) : null;
  }

  async findByPreimage(preimage: string): Promise<OrderRow | null> {
    const row = await this.get<OrderDbRow>(this.byPreimage, preimage);
    return row ? rowToOrder(row) : null;
  }

  async findBySrcOrderId(chain: Chain, orderId: string): Promise<OrderRow | null> {
    const row = await this.get<OrderDbRow>(this.bySrcOrderId, { chain, orderId });
    return row ? rowToOrder(row) : null;
  }

  async findByDstOrderId(chain: Chain, orderId: string): Promise<OrderRow | null> {
    const row = await this.get<OrderDbRow>(this.byDstOrderId, { chain, orderId });
    return row ? rowToOrder(row) : null;
  }

  /**
   * Newest `updated_at` persisted for any order touching `addr` (as source or
   * destination), or `null` when the scope has no rows. Independent of
   * pagination and of any page filters.
   */
  async getLatestObservation(addr: string): Promise<number | null> {
    const row = await this.get<{ ts: number | string | null }>(
      this.latestObservation,
      { addr }
    );
    if (!row || row.ts === null || row.ts === undefined) return null;
    return Number(row.ts);
  }

  /**
   * One page of an address's order history, newest first.
   *
   * Pass `before` to continue from a previous page's last row. Rows strictly
   * older than that keyset are returned, so an order inserted after the first
   * page was served cannot push an already-seen order off the end.
   *
   * `direction` is applied in SQL, before `LIMIT`, so a page is only short
   * when there really are no more matching orders.
   *
   * `range` is a half-open UTC interval in Unix seconds:
   * `created_at >= from` (when set) and `created_at < to` (when set). It is
   * applied before the keyset condition so page boundaries stay inside the
   * selected window.
   */
  async findByAddressPage(
    addr: string,
    limit: number,
    before?: { createdAt: number; publicId: string },
    direction?: Direction,
    range?: { from?: number; to?: number }
  ): Promise<OrderRow[]> {
    return (await this.findByAddressHistoryPage(addr, limit, before, undefined, false, direction, range)).rows;
  }

  async findByAddressHistoryPage(
    addr: string,
    limit: number,
    before?: { createdAt: number; publicId: string },
    snapshotId?: number,
    captureSnapshot = false,
    direction?: Direction,
    range?: { from?: number; to?: number }
  ): Promise<OrderHistoryPage> {
    const rows = await this.all<OrderHistoryDbRow>(this.byAddress, {
      addr,
      limit,
      hasSnapshot: snapshotId === undefined ? 0 : 1,
      snapshotId: snapshotId ?? 0,
      captureSnapshot: captureSnapshot ? 1 : 0,
      legacyUnbounded: !captureSnapshot && snapshotId === undefined ? 1 : 0,
      hasDirection: direction ? 1 : 0,
      direction: direction ?? "",
      hasFrom: range?.from !== undefined ? 1 : 0,
      fromTs: range?.from ?? 0,
      hasTo: range?.to !== undefined ? 1 : 0,
      toTs: range?.to ?? 0,
      hasCursor: before ? 1 : 0,
      cursorCreatedAt: before?.createdAt ?? 0,
      cursorPublicId: before?.publicId ?? ""
    });
    const resultSnapshotId = captureSnapshot
      ? rows[0]?.history_snapshot_id ?? null
      : snapshotId ?? null;
    return { rows: rows.map(rowToOrder), snapshotId: resultSnapshotId };
  }

  /** Read-only keyset page for repository-wide consistency scans. */
  async findOrderPage(
    limit: number,
    before?: { createdAt: number; publicId: string }
  ): Promise<OrderRow[]> {
    const rows = await this.all<OrderDbRow>(this.allOrdersPage, {
      limit,
      hasCursor: before ? 1 : 0,
      cursorCreatedAt: before?.createdAt ?? 0,
      cursorPublicId: before?.publicId ?? ""
    });
    return rows.map(rowToOrder);
  }

  /**
   * Aggregate refused transitions for a fixed recent window. This method
   * deliberately returns no order or event fields; read failures throw so
   * callers can distinguish them from a successful empty window.
   */
  async getRejectedTransitionSummary(
    windowSeconds = 3600,
    nowSeconds = Math.floor(Date.now() / 1000)
  ): Promise<RejectedTransitionSummary> {
    const boundedWindow = Math.max(1, Math.min(86400 * 30, Math.trunc(windowSeconds)));
    const end = Math.trunc(nowSeconds);
    const start = end - boundedWindow;
    const rows = await this.all<{ created_at: number; payload_json: string }>(
      this.rejectedInWindow,
      {
        eventType: TRANSITION_REJECTED_EVENT,
        windowStart: start,
        windowEnd: end
      }
    );

    const byCategory: Record<string, number> = {};
    const byCode: Record<string, number> = {};
    const knownCodes = new Set<string>(Object.values(ORDER_FAILURE_CODES));

    for (const row of rows) {
      let payload: Partial<OrderRejectedTransition> = {};
      try {
        payload = JSON.parse(row.payload_json) as Partial<OrderRejectedTransition>;
      } catch {
        // A malformed historical payload is observable only as an unknown
        // aggregate, never through raw fields or the public ID.
      }
      const code = typeof payload.code === "string" && knownCodes.has(payload.code)
        ? payload.code
        : "unknown";
      const action = payload.action ?? null;
      const category = action ?? "unknown";
      byCategory[category] = (byCategory[category] ?? 0) + 1;
      byCode[code] = (byCode[code] ?? 0) + 1;
    }

    return {
      windowStart: start,
      windowEnd: end,
      total: rows.length,
      byCategory,
      byCode,
      readSucceeded: true
    };
  }

  async getTransitions(publicId: string): Promise<OrderTransitionSummary[]> {
    const order = await this.findByPublicId(publicId);
    if (!order) return [];
    const rows = await this.all<OrderEventDbRow>(this.transitionsByOrderId, {
      orderId: order.id,
      eventType: TRANSITION_SUMMARY_EVENT
    });
    return rows.map((row) => {
      const payload = JSON.parse(row.payload_json) as {
        from: OrderStatus | null;
        to: OrderStatus;
        txHash?: string | null;
        category?: string;
      };
      return {
        from: payload.from ?? null,
        to: payload.to,
        timestamp: Number(row.created_at),
        txHash: payload.txHash ?? null,
        category: payload.category ?? "transition"
      };
    });
  }

  async setStatus(
    publicId: string,
    status: OrderStatus,
    txHash: string | null = null
  ): Promise<void> {
    const order = await this.findByPublicId(publicId);
    if (!order) throw new Error("Unknown order");
    await this.run(this.updateStatus, { publicId, status });
    await this.recordTransition(order.id, order.status, status, txHash, status);
  }

  /**
   * Persist a refused transition without touching the order row: the stored
   * status stays exactly where it was (issue #252).
   */
  async recordRejectedTransition(input: RejectedTransitionInput): Promise<void> {
    const order = await this.findByPublicId(input.publicId);
    if (!order) throw new Error("Unknown order");
    await this.insertEvent(order.id, TRANSITION_REJECTED_EVENT, {
      from: input.from,
      to: input.to,
      action: input.action,
      code: input.code,
      reason: input.reason,
      txHash: input.txHash ?? null,
      writer: input.writer ?? "order-service"
    });
  }

  /** Refused transitions for an order, oldest first. */
  async getRejectedTransitions(publicId: string): Promise<OrderRejectedTransition[]> {
    const order = await this.findByPublicId(publicId);
    if (!order) return [];
    const rows = await this.all<OrderEventDbRow>(this.transitionsByOrderId, {
      orderId: order.id,
      eventType: TRANSITION_REJECTED_EVENT
    });
    return rows.map((row) => {
      const payload = JSON.parse(row.payload_json) as Partial<OrderRejectedTransition>;
      return {
        from: payload.from as OrderStatus,
        to: payload.to as OrderStatus,
        action: payload.action ?? null,
        code: payload.code as OrderFailureCode,
        reason: payload.reason ?? "",
        txHash: payload.txHash ?? null,
        writer: payload.writer ?? "order-service",
        timestamp: Number(row.created_at)
      };
    });
  }

  /** Number of refused transitions recorded for an order. */
  async countRejectedTransitions(publicId: string): Promise<number> {
    return (await this.getRejectedTransitions(publicId)).length;
  }

  async getDailyOrderCompletionReport(
    startDay: string,
    endDay: string
  ): Promise<DailyOrderCompletionReport> {
    const daySeconds = (day: string): number => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`invalid UTC day: ${day}`);
      const ms = Date.parse(`${day}T00:00:00.000Z`);
      if (!Number.isFinite(ms)) throw new Error(`invalid UTC day: ${day}`);
      return Math.floor(ms / 1000);
    };

    const start = daySeconds(startDay);
    const end = daySeconds(endDay) + 86400;
    if (end <= start) throw new Error("end day must not precede start day");

    const eventRows = await this.all<{ direction: Direction; payload_json: string; created_at: number; public_id: string }>(
      this.db.prepare(`
        SELECT o.direction, o.public_id, oe.payload_json, oe.created_at
        FROM order_events oe
        JOIN orders o ON o.id = oe.order_id
        WHERE oe.event_type = :eventType
          AND oe.created_at >= :start AND oe.created_at < :end
      `),
      { eventType: TRANSITION_SUMMARY_EVENT, start, end }
    );

    const days = new Map<string, DailyOrderMilestone>();
    for (let cursor = start; cursor < end; cursor += 86400) {
      const day = new Date(cursor * 1000).toISOString().slice(0, 10);
      days.set(day, {
        day,
        created: { eth_to_xlm: 0, xlm_to_eth: 0, total: 0 },
        completed: { eth_to_xlm: 0, xlm_to_eth: 0, total: 0 },
        refunded: { eth_to_xlm: 0, xlm_to_eth: 0, total: 0 },
        failed: { eth_to_xlm: 0, xlm_to_eth: 0, total: 0 }
      });
    }

    const countDirection = (
      bucket: DailyDirectionCounts,
      direction: Direction
    ): void => {
      bucket[direction] += 1;
      bucket.total += 1;
    };

    // createdRows above lacks created_at; use a second bounded read so the
    // aggregate remains independent of in-memory listeners.
    const createdWithTimestamp = await this.all<{ direction: Direction; created_at: number }>(
      this.db.prepare(`
        SELECT direction, created_at FROM orders
        WHERE created_at >= :start AND created_at < :end
      `),
      { start, end }
    );
    for (const row of createdWithTimestamp) {
      const day = new Date(Number(row.created_at) * 1000).toISOString().slice(0, 10);
      const milestone = days.get(day);
      if (milestone) countDirection(milestone.created, row.direction);
    }

    const countedMilestones = new Map<OrderStatus, Set<string>>();
    countedMilestones.set("completed", new Set());
    countedMilestones.set("refunded", new Set());
    countedMilestones.set("failed", new Set());

    for (const row of eventRows) {
      let payload: { to?: OrderStatus } = {};
      try {
        payload = JSON.parse(row.payload_json) as { to?: OrderStatus };
      } catch {
        continue;
      }
      const to = payload.to;
      if (to !== "completed" && to !== "refunded" && to !== "failed") continue;
      const day = new Date(Number(row.created_at) * 1000).toISOString().slice(0, 10);
      const milestone = days.get(day);
      if (!milestone) continue;
      const key = `${to}:${row.public_id}`;
      const seen = countedMilestones.get(to)!;
      if (seen.has(key)) continue;
      seen.add(key);
      countDirection(milestone[to], row.direction);
    }

    return {
      startDay,
      endDay,
      days: [...days.values()]
    };
  }

  async checkOrderHistoryConsistency(
    limit: number,
    before?: { createdAt: number; publicId: string }
  ): Promise<OrderConsistencyReport> {
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = await this.findOrderPage(boundedLimit + 1, before);
    const page = rows.slice(0, boundedLimit);
    const complete = rows.length <= boundedLimit;
    const last = page[page.length - 1];
    const nextCursor = !complete && last
      ? { createdAt: last.createdAt, publicId: last.publicId }
      : null;

    const rank: Record<OrderStatus, number> = {
      announced: 0,
      src_locked: 1,
      dst_locked: 2,
      secret_revealed: 3,
      completed: 4,
      refunded: 4,
      failed: 4,
      expired: 4
    };

    let missingHistory = 0;
    let inconsistentFinalStates = 0;
    let chronologyErrors = 0;
    let rejectedOnly = 0;
    const issues: OrderConsistencyIssue[] = [];

    for (const order of page) {
      const transitions = await this.getTransitions(order.publicId);
      const rejected = await this.getRejectedTransitions(order.publicId);
      const diagnostics: OrderConsistencyDiagnostic[] = [];

      if (transitions.length === 0) {
        diagnostics.push("missing_history");
        missingHistory += 1;
      } else {
        const finalTransition = transitions[transitions.length - 1]!;
        if (finalTransition.to !== order.status) {
          diagnostics.push("inconsistent_final_state");
          inconsistentFinalStates += 1;
        }
      }

      let previousRank = -1;
      let previousTimestamp = -1;
      for (const transition of transitions) {
        const nextRank = rank[transition.to];
        if (nextRank < previousRank ||
            (transition.timestamp < previousTimestamp)) {
          if (!diagnostics.includes("chronology_error")) {
            diagnostics.push("chronology_error");
            chronologyErrors += 1;
          }
          break;
        }
        previousRank = nextRank;
        previousTimestamp = transition.timestamp;
      }

      if (diagnostics.length === 0 && rejected.length > 0) {
        rejectedOnly += 1;
      }
      if (diagnostics.length > 0) {
        issues.push({
          orderId: `${order.publicId.slice(0, 8)}…`,
          diagnostics,
          rejectedTransitions: rejected.length
        });
      }
    }

    return {
      summary: {
        scanned: page.length,
        missingHistory,
        inconsistentFinalStates,
        chronologyErrors,
        rejectedOnly
      },
      issues,
      nextCursor,
      complete
    };
  }

  async recordSrcLock(input: {
    publicId: string;
    orderId: string;
    txHash: string;
    blockNumber: number;
    timelock: number;
  }): Promise<void> {
    const order = await this.findByPublicId(input.publicId);
    if (!order) throw new Error("Unknown order");
    await this.run(this.updateSrcLock, input);
    await this.recordTransition(order.id, order.status, "src_locked", input.txHash, "src_locked");
  }

  async recordDstLock(input: {
    publicId: string;
    orderId: string;
    txHash: string;
    blockNumber: number;
    timelock: number;
    resolver: string | null;
  }): Promise<void> {
    const order = await this.findByPublicId(input.publicId);
    if (!order) throw new Error("Unknown order");
    await this.run(this.updateDstLock, input);
    await this.recordTransition(order.id, order.status, "dst_locked", input.txHash, "dst_locked");
  }

  async recordSecretRevealed(input: {
    publicId: string;
    preimage: string;
    txHash: string;
  }): Promise<void> {
    const order = await this.findByPublicId(input.publicId);
    if (!order) throw new Error("Unknown order");
    await this.run(this.updateSecret, input);
    await this.recordTransition(order.id, order.status, "secret_revealed", input.txHash, "secret_revealed");
  }

  private async insertEvent(orderId: number, eventType: string, payload: Record<string, unknown>): Promise<void> {
    await this.run(this.insertOrderEvent, {
      orderId,
      eventType,
      payloadJson: JSON.stringify(payload)
    });
  }

  private async recordTransition(
    orderId: number,
    from: OrderStatus | null,
    to: OrderStatus,
    txHash: string | null,
    category: string
  ): Promise<void> {
    await this.insertEvent(orderId, TRANSITION_SUMMARY_EVENT, {
      from,
      to,
      txHash,
      category
    });
  }

  async getMetrics(): Promise<OrderMetrics> {
    const byStatus = (await this.all<{ status: string; count: string }>(
      this.metricsByStatus
    )) as { status: string; count: string }[];
    const totalRow = (await this.get<{ count: string }>(this.metricsTotal)) as
      | { count: string }
      | undefined;
    const lastUpdatedRow = (await this.get<{ ts: number | null }>(
      this.metricsLastUpdated
    )) as { ts: number | null } | undefined;

    const byStatusMap: Record<string, number> = {};
    for (const r of byStatus) {
      byStatusMap[r.status] = Number(r.count);
    }

    const totalOrders = Number(totalRow?.count ?? 0);
    const completedOrders = byStatusMap["completed"] ?? 0;
    const refundedOrders = byStatusMap["refunded"] ?? 0;
    const staleExpiredOrders =
      (byStatusMap["expired"] ?? 0) + (byStatusMap["failed"] ?? 0);

    return {
      totalOrders,
      byStatus: byStatusMap,
      completedOrders,
      refundedOrders,
      staleExpiredOrders,
      lastUpdatedTimestamp: lastUpdatedRow?.ts ?? null
    };
  }

  /**
   * Order counts grouped by lifecycle stage and direction.
   *
   * The database does the grouping with `GROUP BY status, direction`, so no
   * full order objects are scanned into memory. Label values are normalized
   * so unknown statuses/directions land in an explicit "unknown" bucket
   * instead of being dropped.
   */
  async getOrderCountsByStatusAndDirection(): Promise<OrderCountByStatusDirection[]> {
    const rows = await this.all<{ status: string; direction: string; count: string }>(
      this.metricsByStatusDirection
    );
    return rows.map((r) => ({
      status: normalizeStatusLabel(r.status),
      direction: normalizeDirectionLabel(r.direction),
      count: Number(r.count)
    }));
  }

  async getCompletedOrderSnapshots(): Promise<OrderSnapshot[]> {
    const rows = await this.all<OrderDbRow>(this.completedOrderRows);
    return rows.map(rowToOrder).map(buildSnapshot);
  }

  /**
   * Insert a full order row directly (used by fixture seeding and tests).
   * Unlike announce(), this accepts all columns including status and
   * fixture flag. Does NOT record a transition event — callers can use
   * recordOrderTransition() for that.
   */
  async insertOrder(input: {
    publicId: string;
    direction: Direction;
    status: OrderStatus;
    hashlock: string;
    srcChain: Chain;
    srcAddress: string;
    srcAsset: string;
    srcAmount: string;
    srcSafetyDeposit: string;
    srcOrderId: string | null;
    srcLockTx: string | null;
    srcLockBlock: number | null;
    srcTimelock: number | null;
    dstChain: Chain;
    dstAddress: string;
    dstAsset: string;
    dstAmount: string;
    dstOrderId: string | null;
    dstLockTx: string | null;
    dstLockBlock: number | null;
    dstTimelock: number | null;
    preimage: string | null;
    secretRevealedTx: string | null;
    resolverAddress: string | null;
    fixture: boolean;
  }): Promise<OrderRow> {
    await this.run(this.insertFullStmt, { ...input, fixture: input.fixture ? 1 : 0 });
    const row = await this.get<OrderDbRow>(this.byPublicId, input.publicId);
    if (!row) throw new Error("Failed to insert order");
    return rowToOrder(row);
  }

  /** Count all fixture-flagged rows. */
  async countFixtures(): Promise<number> {
    const row = await this.get<{ count: number }>(this.countFixturesStmt);
    return Number(row?.count ?? 0);
  }

  /** Delete all fixture-flagged rows. Returns the number of deleted rows. */
  async removeFixtures(): Promise<number> {
    const result = await this.run(this.removeFixturesStmt);
    return result.changes;
  }

  /**
   * Record a transition event for an order identified by publicId.
   * Used by the demo-fixture seeder to build realistic state histories.
   */
  async recordOrderTransition(
    publicId: string,
    from: OrderStatus | null,
    to: OrderStatus,
    txHash: string | null,
    category: string
  ): Promise<void> {
    const order = await this.findByPublicId(publicId);
    if (!order) throw new Error("Unknown order");
    await this.recordTransition(order.id, from, to, txHash, category);
  }
}

export function buildSnapshot(order: OrderRow): OrderSnapshot {
  const transitions = deriveTransitions(order.status);
  const publicTxHashes = [
    order.srcLockTx,
    order.dstLockTx,
    order.secretRevealedTx
  ].filter((tx): tx is string => tx !== null);
  const outcomeSummary = order.status === "completed" ? "Order completed successfully" :
                         order.status === "refunded" ? "Order refunded" :
                         order.status === "failed" ? "Order failed" :
                         "Order expired";

  return {
    orderId: order.publicId,
    currentState: order.status,
    transitions,
    publicTxHashes,
    timestamps: {
      createdAt: order.createdAt,
      updatedAt: order.updatedAt
    },
    direction: order.direction,
    outcomeSummary
  };
}

function deriveTransitions(status: OrderStatus): string[] {
  switch (status) {
    case "completed":
      return ["announced", "src_locked", "dst_locked", "secret_revealed", "completed"];
    case "refunded":
      return ["announced", "src_locked", "dst_locked", "secret_revealed", "refunded"];
    case "failed":
      return ["announced", "failed"];
    case "expired":
      return ["announced", "expired"];
    default:
      return [status];
  }
}
