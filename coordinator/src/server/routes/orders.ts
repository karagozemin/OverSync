import { Router, type Request } from "express";
import { z } from "zod";
import {
  DIRECTIONS,
  isDirection,
  type OrderRow,
  type OrderSnapshot
} from "../../persistence/orders-repo.js";
import {
  announceSchema,
  isTransitionRejection,
  OrderService,
  OrderValidationError
} from "../../services/order-service.js";
import { evaluateRefundEligibility } from "../../utils/timelock-validator.js";
import {
  encodeHistoryCursor,
  validateHistoryCursor,
  type HistoryCursor
} from "./cursor-utils.js";

export interface OrdersRouteOptions {
  /**
   * Deployment network cursors are bound to. Defaults to `NETWORK_MODE`.
   * A cursor minted by a testnet coordinator is rejected on mainnet.
   */
  network?: "testnet" | "mainnet";
  /** Age (seconds) after which history freshness is reported as stale. */
  historyStaleAfterSeconds?: number;
  /** Reference clock in unix seconds. Defaults to the current time. */
  now?: () => number;
}

/** Default age before the newest observation is considered stale (5 minutes). */
export const DEFAULT_HISTORY_STALE_AFTER_SECONDS = 300;

export interface HistoryFreshness {
  /** `unknown` when the address scope has no persisted observation yet. */
  state: "fresh" | "stale" | "unknown";
  /** Newest persisted `updated_at` for the address scope, unix seconds. */
  observedAt: number | null;
  /** Server reference time used to judge freshness, unix seconds. */
  referenceTime: number;
  /** Seconds since `observedAt`, clamped to 0 for future timestamps. */
  ageSeconds: number | null;
  staleAfterSeconds: number;
}

// Page-size contract is unchanged from the offset-based route this replaced;
// only the cursor semantics moved to a keyset.
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function defaultNetwork(): "testnet" | "mainnet" {
  return process.env.NETWORK_MODE === "mainnet" ? "mainnet" : "testnet";
}

/**
 * The history route accepts the address as `address`, and also under `eth` /
 * `stellar` for clients that only ever hold one of the two.
 */
function readHistoryAddress(query: Request["query"]): string {
  const candidates = [query.address, query.eth, query.stellar];
  for (const candidate of candidates) {
    const value = typeof candidate === "string" ? candidate.trim() : "";
    if (value) return value;
  }
  return "";
}

/**
 * Parse an optional `from` / `to` query parameter. Each value is a
 * non-negative integer count of Unix seconds. The range is half-open:
 * `created_at >= from` and `created_at < to`.
 */
function parseRangeBound(raw: Request["query"][string]): { value?: number; error?: string } {
  if (raw === undefined) return {};
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    return { error: "from and to must be non-negative integer Unix seconds" };
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    return { error: "from and to must be non-negative integer Unix seconds" };
  }
  return { value };
}

function orderValidationResponse(err: OrderValidationError): { status: number; body: Record<string, unknown> } {
  if (err.code === "QUOTE_EXPIRED") {
    return { status: 400, body: { error: "quote_expired", message: err.message } };
  }
  if (err.code === "QUOTE_NOT_FOUND") {
    return { status: 400, body: { error: "quote_not_found", message: err.message } };
  }
  if (err.code === "QUOTE_MISMATCH") {
    return { status: 400, body: { error: "quote_mismatch", message: err.message } };
  }
  // A refused lifecycle edge is a conflict with the stored order, not a bad
  // request: answer 409 with the stable failure code so clients can tell an
  // illegal transition apart from a malformed payload (issue #252).
  if (isTransitionRejection(err)) {
    return {
      status: 409,
      body: {
        error: "illegal_transition",
        code: err.code,
        from: err.from,
        to: err.to,
        action: err.action,
        message: err.message
      }
    };
  }
  if (err.code === "TIMELOCKS_REVERSED" || err.code === "GAP_TOO_SMALL") {
    return { status: 400, body: { error: "timelock_ordering_invalid", code: err.code } };
  }
  return { status: 400, body: { error: "order_validation_error", message: err.message } };
}


function serialiseOrder(order: OrderRow | null) {
  if (!order) return null;
  return {
    id: order.publicId,
    direction: order.direction,
    status: order.status,
    hashlock: order.hashlock,
    src: {
      chain: order.srcChain,
      address: order.srcAddress,
      asset: order.srcAsset,
      amount: order.srcAmount,
      safetyDeposit: order.srcSafetyDeposit,
      orderId: order.srcOrderId,
      lockTx: order.srcLockTx,
      lockBlock: order.srcLockBlock,
      timelock: order.srcTimelock
    },
    dst: {
      chain: order.dstChain,
      address: order.dstAddress,
      asset: order.dstAsset,
      amount: order.dstAmount,
      orderId: order.dstOrderId,
      lockTx: order.dstLockTx,
      lockBlock: order.dstLockBlock,
      timelock: order.dstTimelock
    },
    secret: {
      revealed: order.preimage !== null,
      preimage: order.preimage,
      revealedTx: order.secretRevealedTx
    },
    resolver: order.resolverAddress,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt
  };
}

export function ordersRoutes(orders: OrderService, options: OrdersRouteOptions = {}): Router {
  const router = Router();
  const network = options.network ?? defaultNetwork();
  const staleAfterSeconds =
    options.historyStaleAfterSeconds ?? DEFAULT_HISTORY_STALE_AFTER_SECONDS;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));

  router.post("/orders/announce", async (req, res, next) => {
    try {
      const parsed = announceSchema.parse(req.body);
      const order = await orders.announce(parsed);
      res.status(201).json(serialiseOrder(order));
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: "validation_error", details: err.errors });
        return;
      }
      if (err instanceof OrderValidationError) {
        const { status, body } = orderValidationResponse(err);
        res.status(status).json(body);
        return;
      }
      next(err);
    }
  });

  // IMPORTANT: Specific routes must come BEFORE parameterized routes
  router.get("/orders/snapshot", async (_req, res, next) => {
    try {
      const snapshots = await orders.getSnapshots();
      res.json({ snapshots });
    } catch (err) {
      next(err);
    }
  });

  router.get("/orders/consistency", async (req, res, next) => {
    try {
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        res.status(400).json({ error: "invalid_limit" });
        return;
      }
      let before: { createdAt: number; publicId: string } | undefined;
      if (req.query.cursorCreatedAt !== undefined || req.query.cursorPublicId !== undefined) {
        const createdAt = Number(req.query.cursorCreatedAt);
        const publicId = typeof req.query.cursorPublicId === "string"
          ? req.query.cursorPublicId
          : "";
        if (!Number.isInteger(createdAt) || !publicId) {
          res.status(400).json({ error: "invalid_cursor" });
          return;
        }
        before = { createdAt, publicId };
      }
      res.json(await orders.checkOrderHistoryConsistency(limit, before));
    } catch (err) {
      next(err);
    }
  });

  router.get("/orders/:id/transitions", async (req, res, next) => {
    const id = req.params.id;
    if (req.query.network !== undefined && req.query.network !== network) {
      res.status(400).json({
        error: "network_mismatch",
        message: `This coordinator serves ${network}, not ${String(req.query.network)}`
      });
      return;
    }
    try {
      const order = await orders.get(id);
      if (!order) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const transitions = await orders.getTransitions(id);
      // Refused attempts are part of the audit trail but are reported
      // separately: they never changed the order status.
      const rejectedTransitions = await orders.getRejectedTransitions(id);
      res.json({ status: order.status, transitions, rejectedTransitions });
    } catch (err) {
      next(err);
    }
  });

  // Read-only duration breakdown over applied transitions. Refused attempts
  // are excluded and the response contains only public state/time fields.
  router.get("/orders/:id/durations", async (req, res, next) => {
    const id = req.params.id;
    const rawReference = req.query.referenceTimestamp;
    let referenceTimestamp = Math.floor(Date.now() / 1000);
    if (rawReference !== undefined) {
      const parsed = Number(rawReference);
      if (!Number.isInteger(parsed) || parsed < 0) {
        res.status(400).json({
          error: "invalid_reference_timestamp",
          message: "referenceTimestamp must be a non-negative integer Unix timestamp"
        });
        return;
      }
      referenceTimestamp = parsed;
    }
    try {
      const durations = await orders.getDurations(id, referenceTimestamp);
      if (!durations) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json(durations);
    } catch (err) {
      next(err);
    }
  });

  // Refused transitions for an order, with their stable failure codes.
  router.get("/orders/:id/rejected-transitions", async (req, res, next) => {
    const id = req.params.id;
    try {
      const order = await orders.get(id);
      if (!order) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const rejectedTransitions = await orders.getRejectedTransitions(id);
      res.json({ rejectedTransitions, status: order.status });
    } catch (err) {
      next(err);
    }
  });

  router.get("/orders/:id/refund-eligibility", async (req, res, next) => {
    try {
      const order = await orders.get(req.params.id);
      if (!order) {
        res.status(404).json({ error: "not_found" });
        return;
      }

      const timelocks = {
        ethereum: order.srcChain === "ethereum" ? order.srcTimelock : order.dstTimelock,
        stellar: order.srcChain === "stellar" ? order.srcTimelock : order.dstTimelock
      };
      res.json(evaluateRefundEligibility(timelocks, Math.floor(Date.now() / 1000)));
    } catch (err) {
      next(err);
    }
  });
  router.get("/orders/history", async (req, res, next) => {
    const address = readHistoryAddress(req.query);
    if (!address) {
      res.status(400).json({ error: "address_required" });
      return;
    }

    // A client that declares its network must be talking to a coordinator
    // running on that network. History rows are not comparable across them.
    const declaredNetwork = req.query.network;
    if (declaredNetwork !== undefined && declaredNetwork !== network) {
      res.status(400).json({
        error: "network_mismatch",
        message: `This coordinator serves ${network}, not ${String(declaredNetwork)}`
      });
      return;
    }

    // Date filter: `from` is inclusive, `to` is exclusive, both UTC seconds.
    const fromParsed = parseRangeBound(req.query.from);
    const toParsed = parseRangeBound(req.query.to);
    if (fromParsed.error || toParsed.error) {
      res.status(400).json({
        error: "invalid_date_range",
        message: fromParsed.error ?? toParsed.error
      });
      return;
    }
    const from = fromParsed.value;
    const to = toParsed.value;
    if (from !== undefined && to !== undefined && from > to) {
      res.status(400).json({
        error: "invalid_date_range",
        message: "from must be less than or equal to to"
      });
      return;
    }
    const range = from !== undefined || to !== undefined ? { from, to } : undefined;

    const rawLimit = req.query.limit === undefined ? DEFAULT_LIMIT : Number(req.query.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_LIMIT) {
      res.status(400).json({
        error: "invalid_limit",
        message: `limit must be an integer between 1 and ${MAX_LIMIT}`
      });
      return;
    }
    const limit = rawLimit;

    // Absent means "both directions". Anything else must be exactly one route
    // value: a typo has to fail rather than quietly return unfiltered history.
    const direction = req.query.direction;
    if (direction !== undefined && !isDirection(direction)) {
      res.status(400).json({
        error: "invalid_direction",
        message: `direction must be one of: ${DIRECTIONS.join(", ")}`
      });
      return;
    }

    // The cursor is the only thing that decides where page N+1 starts. It is
    // validated against this request before it can reach the query layer, so a
    // cursor from another user, network or direction filter is a hard error
    // rather than a silently short page.
    let before: Pick<HistoryCursor, "createdAt" | "publicId"> | undefined;
    let snapshotId: number | undefined;
    const cursorParam = req.query.cursor;
    if (cursorParam !== undefined) {
      const validation = validateHistoryCursor(cursorParam, { user: address, network, direction, from, to });
      if (!validation.ok) {
        res.status(400).json({ error: "invalid_cursor", reason: validation.reason, message: validation.message });
        return;
      }
      before = { createdAt: validation.cursor.createdAt, publicId: validation.cursor.publicId };
      snapshotId = validation.cursor.snapshotId;
    }

    try {
      // Fetch one extra row to learn whether another page exists. Guessing from
      // `count === limit` would leave a "Load More" button pointing at an
      // empty page.
      const [historyPage, observedAt] = await Promise.all([
        orders.historyPage(
          address,
          limit + 1,
          before,
          snapshotId,
          cursorParam === undefined,
          direction,
          range
        ),
        // Scope-wide newest observation: not affected by `limit`, filters or cursor.
        orders.getLatestObservation(address)
      ]);
      const rows = historyPage.rows;
      const nextSnapshotId = cursorParam === undefined ? historyPage.snapshotId : snapshotId;
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];

      const referenceTime = now();
      const freshness: HistoryFreshness =
        observedAt === null
          ? {
              state: "unknown",
              observedAt: null,
              referenceTime,
              ageSeconds: null,
              staleAfterSeconds
            }
          : {
              state:
                Math.max(0, referenceTime - observedAt) > staleAfterSeconds
                  ? "stale"
                  : "fresh",
              observedAt,
              referenceTime,
              // A future observation time is clock skew, not a negative age.
              ageSeconds: Math.max(0, referenceTime - observedAt),
              staleAfterSeconds
            };

      const nextCursor =
        hasMore && last
          ? encodeHistoryCursor({
              createdAt: last.createdAt,
              publicId: last.publicId,
              user: address,
              network,
              direction,
              ...(typeof nextSnapshotId === "number" ? { snapshotId: nextSnapshotId } : {}),
              ...(from !== undefined ? { from } : {}),
              ...(to !== undefined ? { to } : {})
            })
          : null;

      res.json({
        transactions: page.map((o) => serialiseOrder(o)).filter(Boolean),
        pagination: { limit, count: page.length, hasMore, nextCursor },
        freshness
      });
    } catch (err) {
      next(err);
    }
  });
  // Parameterized routes come AFTER specific routes
router.get("/orders/:id", async (req, res, next) => {
    const id = req.params.id;
    if (req.query.network !== undefined && req.query.network !== network) {
      res.status(400).json({
        error: "network_mismatch",
        message: `This coordinator serves ${network}, not ${String(req.query.network)}`
      });
      return;
    }
    try {
      const order = await orders.get(id);
      if (!order) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json(serialiseOrder(order));
    } catch (err) {
      next(err);
    }
  });

  const lockSchema = z.object({
    orderId: z.string().min(1),
    txHash: z.string().min(1),
    blockNumber: z.coerce.number().int().nonnegative(),
    timelock: z.coerce.number().int().nonnegative()
  });

  router.post("/orders/:id/src-locked", async (req, res, next) => {
    try {
      const body = lockSchema.parse(req.body);
      await orders.recordSrcLock({ publicId: req.params.id, ...body });
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: "validation_error", details: err.errors });
        return;
      }
      if (err instanceof OrderValidationError) {
        const { status, body } = orderValidationResponse(err);
        res.status(status).json(body);
        return;
      }
      next(err);
    }
  });

  router.post("/orders/:id/dst-locked", async (req, res, next) => {
    try {
      const body = lockSchema.extend({ resolver: z.string().nullable().optional() }).parse(req.body);
      await orders.recordDstLock({
        publicId: req.params.id,
        orderId: body.orderId,
        txHash: body.txHash,
        blockNumber: body.blockNumber,
        timelock: body.timelock,
        resolver: body.resolver ?? null
      });
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: "validation_error", details: err.errors });
        return;
      }
      if (err instanceof OrderValidationError) {
        const { status, body } = orderValidationResponse(err);
        res.status(status).json(body);
        return;
      }
      next(err);
    }
  });

  return router;
}