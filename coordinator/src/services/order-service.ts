import type { Logger } from "pino";
import { z } from "zod";
import {
  DIRECTIONS,
  OrdersRepository,
  type OrderRow,
  type OrderSnapshot,
  type OrderHistoryPage,
  type OrderRejectedTransition,
  type AnnounceOrderInput,
  type OrderMetrics,
  type OrderCountByStatusDirection,
  type OrderTransitionSummary,
  type Direction,
  type Chain,
  type OrderStatus,
  type RejectedTransitionSummary,
  type DailyOrderCompletionReport,
  type OrderConsistencyReport
} from "../persistence/orders-repo.js";
import {
  ACTION_TARGET_STATUS,
  ORDER_FAILURE_CODES,
  actionForStatus,
  describeTransitionFailure,
  evaluateTransition,
  canTransition,
  type OrderFailureCode,
  type OrderTransitionAction
} from "../state-machine/order-machine.js";
import { illegalOrderTransitions, ordersTotal } from "../metrics.js";
import {
  QuoteService,
  QuoteExpiredError,
  QuoteNotFoundError,
  QuoteTermsMismatchError,
  QuoteAmountMismatchError
} from "./quote-service.js";
import {
  reduceOrderStateDurations,
  type OrderDurationBreakdown
} from "./order-durations.js";
import { loadConfig } from "../config.js";
import {
  validateTimelocksAtCreation,
  type TimelockValidationError
} from "../utils/timelock-validator.js";

/**
 * Minimal interface the coordinator uses to verify that an Ethereum
 * address is currently registered in the on-chain ResolverRegistry.
 * Kept as a port so the service layer stays free of ethers / viem.
 */
export interface ResolverRegistryPort {
  /** Returns true if `address` is currently active in the registry. */
  isActive(address: string): Promise<boolean>;
}

export interface LockRequest {
  target: string;
  [key: string]: unknown;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASHLOCK = "0x" + "0".repeat(64);
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/;

export function serializeDailyOrderReportJson(
  report: DailyOrderCompletionReport
): string {
  return JSON.stringify(report, null, 2);
}

export function serializeDailyOrderReportCsv(
  report: DailyOrderCompletionReport
): string {
  const headers = [
    "day",
    "created_eth_to_xlm",
    "created_xlm_to_eth",
    "created_total",
    "completed_eth_to_xlm",
    "completed_xlm_to_eth",
    "completed_total",
    "refunded_eth_to_xlm",
    "refunded_xlm_to_eth",
    "refunded_total",
    "failed_eth_to_xlm",
    "failed_xlm_to_eth",
    "failed_total"
  ];
  const rows = report.days.map(day => [
    day.day,
    day.created.eth_to_xlm,
    day.created.xlm_to_eth,
    day.created.total,
    day.completed.eth_to_xlm,
    day.completed.xlm_to_eth,
    day.completed.total,
    day.refunded.eth_to_xlm,
    day.refunded.xlm_to_eth,
    day.refunded.total,
    day.failed.eth_to_xlm,
    day.failed.xlm_to_eth,
    day.failed.total
  ]);
  return [headers.join(","), ...rows.map(row => row.join(","))].join("\n");
}

export const exportDailyOrderReportJson = serializeDailyOrderReportJson;
export const exportDailyOrderReportCsv = serializeDailyOrderReportCsv;

/** Page size used when a caller asks for history without naming a limit. */
const DEFAULT_HISTORY_LIMIT = 50;

export const announceSchema = z.object({
  direction: z.enum(DIRECTIONS),
  hashlock: z.string().regex(HEX32, "hashlock must be 0x + 64 hex chars").refine(
    (v) => v.toLowerCase() !== ZERO_HASHLOCK.toLowerCase(),
    "hashlock must not be all zeros"
  ),
  srcChain: z.enum(["ethereum", "stellar"]),
  srcAddress: z.string(),
  srcAsset: z.string().min(1),
  srcAmount: z.string().regex(/^\d+$/, "srcAmount must be a decimal integer string"),
  srcSafetyDeposit: z.string().regex(/^\d+$/, "srcSafetyDeposit must be a decimal integer string"),
  dstChain: z.enum(["ethereum", "stellar"]),
  dstAddress: z.string(),
  dstAsset: z.string().min(1),
  dstAmount: z.string().regex(/^\d+$/, "dstAmount must be a decimal integer string"),
  /**
   * Optional: the `quoteId` returned by `GET /api/quotes/eth-xlm`.
   * When present, the coordinator validates that the quote has not
   * expired before accepting the announcement, ensuring fills cannot
   * be based on stale pricing.
   */
  quoteId: z.string().optional()
});

export type AnnounceInput = z.infer<typeof announceSchema>;

/**
 * Codes an `OrderValidationError` can carry: the timelock ordering codes and
 * the stable order state machine failure codes.
 */
export type OrderErrorCode =
  | TimelockValidationError
  | OrderFailureCode
  | "quote_expired"
  | "quote_not_found"
  | "quote_mismatch";

export class OrderValidationError extends Error {
  readonly code?: OrderErrorCode;

  constructor(message: string, code?: TimelockValidationError | string) {
    super(message);
    this.name = "OrderValidationError";
    this.code = code as OrderErrorCode | undefined;
  }
}

function assertTimelocksAtCreation(
  srcTimelock: number,
  dstTimelock: number,
  minGapSeconds: number
): void {
  const validation = validateTimelocksAtCreation(srcTimelock, dstTimelock, minGapSeconds);
  if (!validation.isValid && validation.error) {
    const message =
      validation.error === "TIMELOCKS_REVERSED"
        ? "Destination timelock must be strictly before source timelock"
        : "Timelock gap between source and destination is below the minimum safety gap";
    throw new OrderValidationError(message, validation.error);
  }
}

/** A chain event was validly shaped but older than the persisted state. */
export class StaleOrderEventError extends OrderValidationError {
  constructor(message: string) {
    super(message);
    this.name = "StaleOrderEventError";
  }
}

export interface TransitionRejectionInfo {
  from: OrderStatus;
  to: OrderStatus;
  action: OrderTransitionAction | null;
  code: OrderFailureCode;
  reason: string;
  writer: string;
  publicId: string;
  txHash?: string | null;
}

/**
 * Thrown when a writer asks the coordinator to move an order along an edge the
 * state machine refuses. The attempt has already been persisted as a refused
 * transition at this point and the stored status is untouched.
 *
 * It extends `StaleOrderEventError` because a late chain event is exactly what
 * a rejected transition usually is, and existing callers rely on that.
 */
export class OrderTransitionRejectedError extends StaleOrderEventError {
  readonly code: OrderFailureCode;
  readonly from: OrderStatus;
  readonly to: OrderStatus;
  readonly action: OrderTransitionAction | null;
  readonly writer: string;
  readonly publicId: string;

  constructor(info: TransitionRejectionInfo) {
    super(info.reason);
    this.name = "OrderTransitionRejectedError";
    this.code = info.code;
    this.from = info.from;
    this.to = info.to;
    this.action = info.action;
    this.writer = info.writer;
    this.publicId = info.publicId;
  }
}

/** True when the error is a refusal produced by the order state machine. */
export function isTransitionRejection(err: unknown): err is OrderTransitionRejectedError {
  return err instanceof OrderTransitionRejectedError;
}

function validateChainAddress(chain: Chain, addr: string): void {
  if (chain === "ethereum" && !HEX_ADDRESS.test(addr)) {
    throw new OrderValidationError(`${addr} is not a valid Ethereum address`);
  }
  if (chain === "stellar" && !STELLAR_ADDRESS.test(addr)) {
    throw new OrderValidationError(`${addr} is not a valid Stellar account`);
  }
}

function validateDirectionAgainstChains(input: AnnounceInput): void {
  const expected: Record<Direction, { src: Chain; dst: Chain }> = {
    eth_to_xlm: { src: "ethereum", dst: "stellar" },
    xlm_to_eth: { src: "stellar", dst: "ethereum" }
  };
  const want = expected[input.direction];
  if (want.src !== input.srcChain || want.dst !== input.dstChain) {
    throw new OrderValidationError(
      `Direction ${input.direction} requires src=${want.src} and dst=${want.dst}`
    );
  }
}

/**
 * One request to move an order along one legal edge.
 *
 * `advance()` is the only place the coordinator writes order status, so the
 * rule that decides whether an edge is legal (the state machine) is applied to
 * every writer: the order service itself, the HTTP routes that call it, the
 * secret service and both chain listeners.
 */
interface AdvanceRequest {
  publicId: string;
  action: OrderTransitionAction;
  txHash?: string | null;
  writer?: string;
  /**
   * When the order is already in the target status: does the incoming event
   * carry exactly the payload that is already stored? Identical payloads are
   * treated as an idempotent redelivery, anything else as a conflict.
   */
  isSameStep?: (order: OrderRow) => boolean;
  logMessage: string;
  logFields?: Record<string, unknown>;
  apply: (order: OrderRow, to: OrderStatus) => Promise<void>;
}

export class OrderService {
  private readonly minGapSeconds: number;
  private readonly config: ReturnType<typeof loadConfig>;
  private readonly repo: OrdersRepository;
  private readonly log: Logger;
  private readonly quoteService?: QuoteService;
  private readonly resolverRegistry?: ResolverRegistryPort;

  constructor(
    repo: OrdersRepository | ({ getActiveV2Escrow: () => string | null } & Record<string, unknown>),
    log?: Logger,
    /** Optional — when supplied, quoteId in announce requests is validated. */
    quoteService?: QuoteService,
    config?: ReturnType<typeof loadConfig>,
    /** Optional — when supplied, buildClaim validates resolver registration. */
    resolverRegistry?: ResolverRegistryPort
  ) {
    const isConfigOnly = typeof (repo as any)?.getActiveV2Escrow === "function" &&
      typeof (repo as any)?.findByPublicId !== "function";
    this.repo = isConfigOnly ? (undefined as unknown as OrdersRepository) : repo as OrdersRepository;
    this.log = log ?? ({ info() {}, debug() {}, warn() {}, error() {} } as unknown as Logger);
    this.quoteService = quoteService;
    this.resolverRegistry = resolverRegistry;
    this.config = (isConfigOnly ? repo : (config ?? loadConfig())) as ReturnType<typeof loadConfig>;
    this.minGapSeconds = config?.timelockSafetyGapSeconds ?? 600;
  }

  async announce(input: AnnounceInput): Promise<OrderRow> {
    const existing = await this.repo.findByHashlock(input.hashlock);
    if (existing) {
      throw new OrderValidationError("An order with this hashlock already exists");
    }

    if (input.quoteId && this.quoteService) {
      try {
        this.quoteService.assertFresh(input.quoteId, input.srcAmount);
        this.quoteService.bindOrderTerms(input.quoteId, {
          fromAsset: input.srcAsset,
          toAsset: input.dstAsset,
          amount: input.srcAmount,
          fromNetwork: input.srcChain,
          toNetwork: input.dstChain
        });
      } catch (err) {
        if (err instanceof QuoteExpiredError) {
          throw new OrderValidationError(err.message, "quote_expired");
        }
        if (err instanceof QuoteNotFoundError) {
          throw new OrderValidationError(err.message, "quote_not_found");
        }
        if (err instanceof QuoteTermsMismatchError) {
          throw new OrderValidationError(err.message, "quote_mismatch");
        }
        if (err instanceof QuoteAmountMismatchError) {
          throw new OrderValidationError(err.message, "quote_mismatch");
        }
        throw err;
      }
    }

    const { quoteId: _quoteId, ...persisted } = input as AnnounceInput & { quoteId?: string };
    return this.repo.announce(persisted);
  }

  async buildLockOrder(request: LockRequest): Promise<any> {
    const activeV2Escrow = typeof (this.config as any).getActiveV2Escrow === "function"
      ? (this.config as any).getActiveV2Escrow()
      : null;

    if (activeV2Escrow && activeV2Escrow.toLowerCase() !== request.target.toLowerCase()) {
      throw new Error("Legacy bridge lock rejected: v2 escrow active");
    }

    return {
      target: request.target,
      lockHash: (request as any).lockHash ?? null
    };
  }

  get(publicId: string): Promise<OrderRow | null> {
    return this.repo.findByPublicId(publicId);
  }

  getRejectedTransitions(publicId: string) {
    return this.repo.getRejectedTransitions(publicId);
  }

  async recordClaim(input: { publicId: string; txHash: string }): Promise<void>;
  async recordClaim(publicId: string, txHash: string, writer?: string): Promise<void>;
  async recordClaim(
    inputOrPublicId: { publicId: string; txHash: string } | string,
    txHashArg?: string,
    writer?: string
  ): Promise<void> {
    const publicId = typeof inputOrPublicId === "string"
      ? inputOrPublicId
      : inputOrPublicId.publicId;
    const txHash = typeof inputOrPublicId === "string"
      ? (txHashArg ?? null)
      : inputOrPublicId.txHash;
    await this.advance({
      publicId,
      action: "claim",
      txHash,
      writer,
      isSameStep: order => order.status === "completed",
      logMessage: "claim recorded",
      apply: async () => {
        await this.repo.setStatus(publicId, "completed", txHash);
      }
    });
  }

  async recordRefund(input: { publicId: string; txHash: string }): Promise<void>;
  async recordRefund(publicId: string, txHash: string, writer?: string): Promise<void>;
  async recordRefund(
    inputOrPublicId: { publicId: string; txHash: string } | string,
    txHashArg?: string,
    writer?: string
  ): Promise<void> {
    const publicId = typeof inputOrPublicId === "string"
      ? inputOrPublicId
      : inputOrPublicId.publicId;
    const txHash = typeof inputOrPublicId === "string"
      ? (txHashArg ?? null)
      : inputOrPublicId.txHash;
    await this.advance({
      publicId,
      action: "refund",
      txHash,
      writer,
      isSameStep: order => order.status === "refunded",
      logMessage: "refund recorded",
      apply: async () => {
        await this.repo.setStatus(publicId, "refunded", txHash);
      }
    });
  }
  /**
   * Cursor-based history page. `before` is the validated keyset from the
   * previous page; omit it for the first page. `limit` defaults to a full page
   * so a bare `history(address)` still works for non-paginated callers.
   * `direction` narrows the query itself, so `limit` counts matching orders.
   */
  history(
    address: string,
    limit = DEFAULT_HISTORY_LIMIT,
    before?: { createdAt: number; publicId: string },
    direction?: Direction,
    range?: { from?: number; to?: number }
  ): Promise<OrderRow[]> {
    return this.repo.findByAddressPage(address, limit, before, direction, range);
  }

  historyPage(
    address: string,
    limit: number,
    before?: { createdAt: number; publicId: string },
    snapshotId?: number,
    captureSnapshot = false,
    direction?: Direction,
    range?: { from?: number; to?: number }
  ): Promise<OrderHistoryPage> {
    return this.repo.findByAddressHistoryPage(
      address,
      limit,
      before,
      snapshotId,
      captureSnapshot,
      direction,
      range
    );
  }

  getLatestObservation(address: string): Promise<number | null> {
    return this.repo.getLatestObservation(address);
  }

  private async advance(request: AdvanceRequest): Promise<void> {
    const order = await this.repo.findByPublicId(request.publicId);
    if (!order) throw new OrderValidationError(`unknown order ${request.publicId}`);
    const target = ACTION_TARGET_STATUS[request.action];
    if (order.status === target && request.isSameStep?.(order) === true) {
      await this.repo.recordRejectedTransition({
        publicId: request.publicId,
        from: order.status,
        to: target,
        action: request.action,
        code: ORDER_FAILURE_CODES.REPEATED_STEP,
        reason: describeTransitionFailure(
          ORDER_FAILURE_CODES.REPEATED_STEP,
          order.status,
          target
        ),
        txHash: request.txHash ?? null,
        writer: request.writer ?? "order-service"
      });
      return;
    }
    let assessment = evaluateTransition(order.status, target, request.action);
    if (order.status === target && request.isSameStep !== undefined) {
      assessment = {
        ...assessment,
        allowed: false,
        code: ORDER_FAILURE_CODES.CONFLICTING_STEP,
        reason: "The repeated step has a conflicting payload"
      };
    }
    if (!assessment.allowed) {
      await this.repo.recordRejectedTransition({
        publicId: request.publicId,
        from: order.status,
        to: target,
        action: request.action,
        code: assessment.code!,
        reason: assessment.reason ?? "transition rejected",
        txHash: request.txHash ?? null,
        writer: request.writer ?? "order-service"
      });
      throw new OrderTransitionRejectedError({
        publicId: request.publicId,
        from: order.status,
        to: target,
        action: request.action,
        code: assessment.code!,
        reason: assessment.reason ?? "transition rejected",
        writer: request.writer ?? "order-service",
        txHash: request.txHash ?? null
      });
    }
    await request.apply(order, target);
  }

  getTransitions(publicId: string): Promise<OrderTransitionSummary[]> {
    return this.repo.getTransitions(publicId);
  }

  findByHashlock(hashlock: string): Promise<OrderRow | null> {
    return this.repo.findByHashlock(hashlock);
  }

  findByPreimage(preimage: string): Promise<OrderRow | null> {
    return this.repo.findByPreimage(preimage);
  }

  /** Match an on-chain id that belongs to the order's source leg. */
  findBySrcOrderId(chain: Chain, orderId: string): Promise<OrderRow | null> {
    return this.repo.findBySrcOrderId(chain, orderId);
  }

  /** Match an on-chain id that belongs to the order's destination leg. */
  findByDstOrderId(chain: Chain, orderId: string): Promise<OrderRow | null> {
    return this.repo.findByDstOrderId(chain, orderId);
  }

  /** Source leg escrowed on chain (`escrow` edge). */
  async recordSrcLock(input: {
    publicId: string;
    orderId: string;
    txHash: string;
    blockNumber: number;
    timelock: number;
    writer?: string;
  }): Promise<void> {
    await this.advance({
      publicId: input.publicId,
      action: "escrow",
      txHash: input.txHash,
      writer: input.writer,
      isSameStep: (order) =>
        order.srcOrderId === input.orderId &&
        order.srcLockTx === input.txHash &&
        order.srcLockBlock === input.blockNumber &&
        order.srcTimelock === input.timelock,
      logMessage: "src lock recorded",
      logFields: { srcOrderId: input.orderId },
      apply: async (order) => {
        if (order.dstTimelock != null) {
          assertTimelocksAtCreation(input.timelock, order.dstTimelock, this.minGapSeconds);
        }
        await this.repo.recordSrcLock({
          publicId: input.publicId,
          orderId: input.orderId,
          txHash: input.txHash,
          blockNumber: input.blockNumber,
          timelock: input.timelock
        });
      }
    });
  }

  /** Destination leg locked by a resolver (`secret_relay` edge). */
  async recordDstLock(input: {
    publicId: string;
    orderId: string;
    txHash: string;
    blockNumber: number;
    timelock: number;
    resolver: string | null;
    writer?: string;
  }): Promise<void> {
    await this.advance({
      publicId: input.publicId,
      action: "secret_relay",
      txHash: input.txHash,
      writer: input.writer,
      isSameStep: (order) =>
        order.dstOrderId === input.orderId &&
        order.dstLockTx === input.txHash &&
        order.dstLockBlock === input.blockNumber &&
        order.dstTimelock === input.timelock &&
        order.resolverAddress === input.resolver,
      logMessage: "dst lock recorded",
      logFields: { dstOrderId: input.orderId },
      apply: async (order) => {
        if (order.srcTimelock != null) {
          assertTimelocksAtCreation(order.srcTimelock, input.timelock, this.minGapSeconds);
        }
        await this.repo.recordDstLock({
          publicId: input.publicId,
          orderId: input.orderId,
          txHash: input.txHash,
          blockNumber: input.blockNumber,
          timelock: input.timelock,
          resolver: input.resolver
        });
      }
    });
  }

  async recordSecret(publicId: string, preimage: string, txHash: string, writer?: string): Promise<void> {
    await this.advance({
      publicId,
      action: "secret",
      txHash,
      writer,
      isSameStep: order => order.status === "secret_revealed" &&
        order.preimage === preimage,
      logMessage: "secret recorded",
      apply: async () => {
        await this.repo.recordSecretRevealed({ publicId, preimage, txHash });
        this.log.info({ publicId }, "secret recorded");
        ordersTotal.inc({ status: "secret_revealed" });
      }
    });
  }

  async getOrderMetrics(): Promise<OrderMetrics> {
    return this.repo.getMetrics();
  }

  async getRejectedTransitionSummary(
    windowSeconds = 3600,
    nowSeconds = Math.floor(Date.now() / 1000)
  ): Promise<RejectedTransitionSummary> {
    return this.repo.getRejectedTransitionSummary(windowSeconds, nowSeconds);
  }

  async getDailyOrderCompletionReport(
    startDay: string,
    endDay: string
  ): Promise<DailyOrderCompletionReport> {
    return this.repo.getDailyOrderCompletionReport(startDay, endDay);
  }

  async checkOrderHistoryConsistency(
    limit = 50,
    before?: { createdAt: number; publicId: string }
  ): Promise<OrderConsistencyReport> {
    return this.repo.checkOrderHistoryConsistency(limit, before);
  }

  async getOrderCountsByStatusAndDirection(): Promise<OrderCountByStatusDirection[]> {
    return this.repo.getOrderCountsByStatusAndDirection();
  }

  async markStatus(publicId: string, status: OrderStatus, writer?: string): Promise<void> {
    const action = actionForStatus(status);
    if (action === null) {
      throw new OrderValidationError(`${status} is not the target of a lifecycle edge`);
    }
    await this.advance({
      publicId,
      action,
      writer,
      logMessage: "status updated",
      apply: async () => {
        await this.repo.setStatus(publicId, status);
      }
    });
  }

  async getSnapshots(): Promise<OrderSnapshot[]> {
    return this.repo.getCompletedOrderSnapshots();
  }

  /**
   * Validate that the coordinator may build a claim transaction for
   * `orderId` on behalf of `resolverAddress`.
   *
   * Throws `OrderValidationError` when:
   *  - The order does not exist or is not in a claimable state.
   *  - The resolver registry is configured and the resolver address is
   *    not currently active (never registered, or removed).
   *
   * Returns the order row so the caller can assemble the transaction
   * without a second DB round-trip.
   */
  async buildClaim(orderId: string, resolverAddress: string): Promise<OrderRow> {
    const order = await this.repo.findByPublicId(orderId);
    if (!order) throw new OrderValidationError(`unknown order ${orderId}`);

    if (order.status !== "dst_locked") {
      throw new OrderValidationError(
        `order ${orderId} is not in dst_locked state (current: ${order.status})`
      );
    }

    if (this.resolverRegistry) {
      const active = await this.resolverRegistry.isActive(resolverAddress);
      if (!active) {
        throw new OrderValidationError(
          `resolver ${resolverAddress} is not registered or has been removed from the registry`
        );
      }
      this.log.debug({ orderId, resolverAddress }, "resolver registry check passed");
    }

    return order;
  }
}

export class LegacyLockError extends Error {
  constructor() {
    super("legacy lock refused");
    this.name = "LegacyLockError";
  }
}

/** Use the v2 escrow when it is configured. A legacy-bridge target builds nothing. */
export function resolveLockTarget(input: {
  v2Escrow?: string | null;
  requestedTarget: string;
  legacyBridge: string;
}): { target: string } {
  const v2 = (input.v2Escrow ?? "").trim();
  if (!v2) return { target: input.requestedTarget };
  if (input.requestedTarget.toLowerCase() === input.legacyBridge.toLowerCase()) {
    throw new LegacyLockError();
  }
  return { target: v2 };
}