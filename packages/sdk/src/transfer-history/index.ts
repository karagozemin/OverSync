/**
 * Typed transfer-history query builder and client for the coordinator's
 * `GET /orders/history` route (issue #566).
 *
 * The route contract modelled here (coordinator/src/server/routes/orders.ts):
 * - exactly one address, supplied as `address`, `eth`, or `stellar`;
 * - optional `network` (`testnet` | `mainnet`) — a mismatch is a 400;
 * - optional `limit`, an integer between 1 and 200 (default 50);
 * - optional opaque `cursor` minted by a previous page.
 *
 * Unsupported combinations are rejected locally, before any request is made.
 */

export type TransferHistoryNetwork = "testnet" | "mainnet";

export const TRANSFER_HISTORY_DEFAULT_LIMIT = 50;
export const TRANSFER_HISTORY_MAX_LIMIT = 200;
export const TRANSFER_HISTORY_DEFAULT_MAX_PAGES = 100;
export const TRANSFER_HISTORY_MAX_PAGES = 1000;

export interface TransferHistoryQueryParams {
  address?: string;
  eth?: string;
  stellar?: string;
  network?: TransferHistoryNetwork;
  limit?: number;
  cursor?: string;
}

/** A validated query: exactly one address field is present. */
export interface ValidatedTransferHistoryQuery {
  addressField: "address" | "eth" | "stellar";
  address: string;
  network?: TransferHistoryNetwork;
  limit: number;
  cursor?: string;
}

export class TransferHistoryValidationError extends Error {
  readonly code = "TRANSFER_HISTORY_VALIDATION_FAILED" as const;
  constructor(message: string) {
    super(message);
    this.name = "TransferHistoryValidationError";
  }
}

export class TransferHistoryRequestError extends Error {
  readonly code = "TRANSFER_HISTORY_REQUEST_FAILED" as const;
  readonly status: number;
  readonly serverError?: string;
  constructor(status: number, serverError?: string, message?: string) {
    super(message ?? `Transfer history request failed with status ${status}${serverError ? ` (${serverError})` : ""}`);
    this.name = "TransferHistoryRequestError";
    this.status = status;
    this.serverError = serverError;
  }
}

export class TransferHistoryResponseError extends Error {
  readonly code = "TRANSFER_HISTORY_INVALID_RESPONSE" as const;
  constructor(message: string) {
    super(message);
    this.name = "TransferHistoryResponseError";
  }
}

export class TransferHistoryCursorLoopError extends Error {
  readonly code = "TRANSFER_HISTORY_CURSOR_LOOP" as const;
  readonly cursor: string;
  constructor(cursor: string) {
    super("Transfer history pagination returned a repeated cursor; aborting to avoid an infinite loop");
    this.name = "TransferHistoryCursorLoopError";
    this.cursor = cursor;
  }
}

export class TransferHistoryAbortedError extends Error {
  readonly code = "TRANSFER_HISTORY_ABORTED" as const;
  constructor() {
    super("Transfer history request was aborted");
    this.name = "TransferHistoryAbortedError";
  }
}

function cleanAddress(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new TransferHistoryValidationError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/** Validate raw params against the route contract. Throws before any I/O. */
export function validateTransferHistoryQuery(
  params: TransferHistoryQueryParams
): ValidatedTransferHistoryQuery {
  if (!params || typeof params !== "object") {
    throw new TransferHistoryValidationError("query params must be an object");
  }
  const fields = (["address", "eth", "stellar"] as const)
    .map((field) => ({ field, value: cleanAddress(params[field], field) }))
    .filter((entry): entry is { field: "address" | "eth" | "stellar"; value: string } => entry.value !== undefined);

  if (fields.length === 0) {
    throw new TransferHistoryValidationError("one of address, eth, or stellar is required");
  }
  const distinct = new Set(fields.map((f) => f.value));
  if (distinct.size > 1) {
    throw new TransferHistoryValidationError(
      "address, eth, and stellar must not carry different addresses in one query"
    );
  }
  if (params.network !== undefined && params.network !== "testnet" && params.network !== "mainnet") {
    throw new TransferHistoryValidationError("network must be 'testnet' or 'mainnet'");
  }
  const limit = params.limit === undefined ? TRANSFER_HISTORY_DEFAULT_LIMIT : params.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > TRANSFER_HISTORY_MAX_LIMIT) {
    throw new TransferHistoryValidationError(
      `limit must be an integer between 1 and ${TRANSFER_HISTORY_MAX_LIMIT}`
    );
  }
  let cursor: string | undefined;
  if (params.cursor !== undefined) {
    if (typeof params.cursor !== "string" || params.cursor.trim() === "") {
      throw new TransferHistoryValidationError("cursor must be a non-empty string when supplied");
    }
    cursor = params.cursor;
  }
  return {
    addressField: fields[0].field,
    address: fields[0].value,
    ...(params.network ? { network: params.network } : {}),
    limit,
    ...(cursor ? { cursor } : {})
  };
}

export function transferHistorySearchParams(
  query: ValidatedTransferHistoryQuery
): URLSearchParams {
  const search = new URLSearchParams();
  search.set(query.addressField, query.address);
  if (query.network) search.set("network", query.network);
  search.set("limit", String(query.limit));
  if (query.cursor) search.set("cursor", query.cursor);
  return search;
}

/** Fluent builder; every setter validates eagerly, `build()` validates the combination. */
export class TransferHistoryQueryBuilder {
  private params: TransferHistoryQueryParams = {};

  forAddress(address: string): this {
    this.params = { ...this.params, address: cleanAddress(address, "address") };
    return this;
  }
  forEthAddress(address: string): this {
    this.params = { ...this.params, eth: cleanAddress(address, "eth") };
    return this;
  }
  forStellarAddress(address: string): this {
    this.params = { ...this.params, stellar: cleanAddress(address, "stellar") };
    return this;
  }
  network(network: TransferHistoryNetwork): this {
    if (network !== "testnet" && network !== "mainnet") {
      throw new TransferHistoryValidationError("network must be 'testnet' or 'mainnet'");
    }
    this.params = { ...this.params, network };
    return this;
  }
  limit(limit: number): this {
    if (!Number.isInteger(limit) || limit < 1 || limit > TRANSFER_HISTORY_MAX_LIMIT) {
      throw new TransferHistoryValidationError(
        `limit must be an integer between 1 and ${TRANSFER_HISTORY_MAX_LIMIT}`
      );
    }
    this.params = { ...this.params, limit };
    return this;
  }
  cursor(cursor: string): this {
    if (typeof cursor !== "string" || cursor.trim() === "") {
      throw new TransferHistoryValidationError("cursor must be a non-empty string");
    }
    this.params = { ...this.params, cursor };
    return this;
  }
  build(): ValidatedTransferHistoryQuery {
    return validateTransferHistoryQuery(this.params);
  }
  toSearchParams(): URLSearchParams {
    return transferHistorySearchParams(this.build());
  }
  toQueryString(): string {
    return this.toSearchParams().toString();
  }
  toUrl(baseUrl: string): string {
    return transferHistoryUrl(baseUrl, this.build());
  }
}

export function transferHistoryQuery(): TransferHistoryQueryBuilder {
  return new TransferHistoryQueryBuilder();
}

export function transferHistoryUrl(baseUrl: string, query: ValidatedTransferHistoryQuery): string {
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
    throw new TransferHistoryValidationError("baseUrl must be a non-empty string");
  }
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/orders/history?${transferHistorySearchParams(query).toString()}`;
}

// ---------------------------------------------------------------------------
// Response model + validation
// ---------------------------------------------------------------------------

export interface TransferHistoryLeg {
  chain: string;
  address: string;
  asset: string;
  amount: string;
  [key: string]: unknown;
}

export interface TransferHistoryTransaction {
  id: string;
  direction: string;
  status: string;
  hashlock: string;
  src: TransferHistoryLeg;
  dst: TransferHistoryLeg;
  [key: string]: unknown;
}

export interface TransferHistoryPage {
  transactions: TransferHistoryTransaction[];
  pagination: {
    limit: number;
    count: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, key: string, where: string): string {
  const value = record[key];
  if (typeof value !== "string" || value === "") {
    throw new TransferHistoryResponseError(`${where}.${key} must be a non-empty string`);
  }
  return value;
}

function validateLeg(value: unknown, where: string): TransferHistoryLeg {
  if (!isRecord(value)) throw new TransferHistoryResponseError(`${where} must be an object`);
  requireString(value, "chain", where);
  requireString(value, "address", where);
  requireString(value, "asset", where);
  requireString(value, "amount", where);
  return value as TransferHistoryLeg;
}

/** Validate an untrusted history payload; unknown extra fields are preserved. */
export function parseTransferHistoryPage(body: unknown, expectedLimit?: number): TransferHistoryPage {
  if (!isRecord(body)) throw new TransferHistoryResponseError("response body must be an object");
  if (!Array.isArray(body.transactions)) {
    throw new TransferHistoryResponseError("transactions must be an array");
  }
  const transactions = body.transactions.map((entry, i) => {
    const where = `transactions[${i}]`;
    if (!isRecord(entry)) throw new TransferHistoryResponseError(`${where} must be an object`);
    requireString(entry, "id", where);
    requireString(entry, "direction", where);
    requireString(entry, "status", where);
    requireString(entry, "hashlock", where);
    validateLeg(entry.src, `${where}.src`);
    validateLeg(entry.dst, `${where}.dst`);
    return entry as TransferHistoryTransaction;
  });

  if (!isRecord(body.pagination)) {
    throw new TransferHistoryResponseError("pagination must be an object");
  }
  const { limit, count, hasMore, nextCursor } = body.pagination;
  if (!Number.isInteger(limit) || (limit as number) < 1) {
    throw new TransferHistoryResponseError("pagination.limit must be a positive integer");
  }
  if (expectedLimit !== undefined && limit !== expectedLimit) {
    throw new TransferHistoryResponseError(
      `pagination.limit ${String(limit)} does not match requested limit ${expectedLimit}`
    );
  }
  if (!Number.isInteger(count) || count !== transactions.length) {
    throw new TransferHistoryResponseError("pagination.count must equal the number of transactions");
  }
  if (typeof hasMore !== "boolean") {
    throw new TransferHistoryResponseError("pagination.hasMore must be a boolean");
  }
  if (hasMore && (typeof nextCursor !== "string" || nextCursor === "")) {
    throw new TransferHistoryResponseError("pagination.nextCursor must be a non-empty string when hasMore is true");
  }
  if (!hasMore && nextCursor !== null) {
    throw new TransferHistoryResponseError("pagination.nextCursor must be null when hasMore is false");
  }
  return {
    transactions,
    pagination: { limit: limit as number, count: count as number, hasMore, nextCursor: nextCursor as string | null }
  };
}

// ---------------------------------------------------------------------------
// Client with injectable transport
// ---------------------------------------------------------------------------

export interface TransferHistoryTransportRequest {
  url: string;
  method: "GET";
  headers: Record<string, string>;
  signal?: AbortSignal;
}

export interface TransferHistoryTransportResponse {
  status: number;
  body: unknown;
}

export type TransferHistoryTransport = (
  request: TransferHistoryTransportRequest
) => Promise<TransferHistoryTransportResponse>;

export interface TransferHistoryClientOptions {
  baseUrl: string;
  transport?: TransferHistoryTransport;
  headers?: Record<string, string>;
}

export interface TransferHistoryIterateOptions {
  /** Hard bound on pages fetched. Default 100, maximum 1000. */
  maxPages?: number;
  signal?: AbortSignal;
}

function defaultTransport(): TransferHistoryTransport {
  return async ({ url, method, headers, signal }) => {
    const response = await fetch(url, { method, headers, signal });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TransferHistoryAbortedError();
}

export class TransferHistoryClient {
  private readonly baseUrl: string;
  private readonly transport: TransferHistoryTransport;
  private readonly headers: Record<string, string>;

  constructor(options: TransferHistoryClientOptions) {
    if (!options || typeof options.baseUrl !== "string" || options.baseUrl.trim() === "") {
      throw new TransferHistoryValidationError("baseUrl must be a non-empty string");
    }
    this.baseUrl = options.baseUrl;
    this.transport = options.transport ?? defaultTransport();
    this.headers = { accept: "application/json", ...(options.headers ?? {}) };
  }

  async fetchPage(
    query: TransferHistoryQueryParams | ValidatedTransferHistoryQuery | TransferHistoryQueryBuilder,
    options: { signal?: AbortSignal } = {}
  ): Promise<TransferHistoryPage> {
    const validated =
      query instanceof TransferHistoryQueryBuilder
        ? query.build()
        : "addressField" in query
          ? validateTransferHistoryQuery({
              [query.addressField]: query.address,
              network: query.network,
              limit: query.limit,
              cursor: query.cursor
            })
          : validateTransferHistoryQuery(query);
    throwIfAborted(options.signal);
    const url = transferHistoryUrl(this.baseUrl, validated);
    let response: TransferHistoryTransportResponse;
    try {
      response = await this.transport({
        url,
        method: "GET",
        headers: { ...this.headers },
        signal: options.signal
      });
    } catch (err) {
      if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw new TransferHistoryAbortedError();
      }
      throw err;
    }
    throwIfAborted(options.signal);
    if (response.status < 200 || response.status >= 300) {
      const serverError =
        isRecord(response.body) && typeof response.body.error === "string"
          ? response.body.error
          : undefined;
      const message =
        isRecord(response.body) && typeof response.body.message === "string"
          ? response.body.message
          : undefined;
      throw new TransferHistoryRequestError(response.status, serverError, message);
    }
    return parseTransferHistoryPage(response.body, validated.limit);
  }

  /**
   * Bounded page iterator. Stops when the server reports no more pages,
   * throws on a repeated cursor, honours cancellation between (and during)
   * requests, and never fetches more than `maxPages` pages.
   */
  async *iteratePages(
    query: TransferHistoryQueryParams | TransferHistoryQueryBuilder,
    options: TransferHistoryIterateOptions = {}
  ): AsyncGenerator<TransferHistoryPage> {
    const maxPages = options.maxPages ?? TRANSFER_HISTORY_DEFAULT_MAX_PAGES;
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > TRANSFER_HISTORY_MAX_PAGES) {
      throw new TransferHistoryValidationError(
        `maxPages must be an integer between 1 and ${TRANSFER_HISTORY_MAX_PAGES}`
      );
    }
    let current: TransferHistoryQueryParams =
      query instanceof TransferHistoryQueryBuilder
        ? (() => {
            const built = query.build();
            return {
              [built.addressField]: built.address,
              network: built.network,
              limit: built.limit,
              cursor: built.cursor
            };
          })()
        : { ...query };
    // Validate the starting combination before the first request.
    validateTransferHistoryQuery(current);
    const seenCursors = new Set<string>();
    if (current.cursor) seenCursors.add(current.cursor);

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      throwIfAborted(options.signal);
      const page = await this.fetchPage(current, { signal: options.signal });
      yield page;
      if (!page.pagination.hasMore) return;
      const next = page.pagination.nextCursor as string;
      if (seenCursors.has(next)) throw new TransferHistoryCursorLoopError(next);
      seenCursors.add(next);
      current = { ...current, cursor: next };
    }
  }

  async *iterateTransactions(
    query: TransferHistoryQueryParams | TransferHistoryQueryBuilder,
    options: TransferHistoryIterateOptions = {}
  ): AsyncGenerator<TransferHistoryTransaction> {
    for await (const page of this.iteratePages(query, options)) {
      for (const transaction of page.transactions) yield transaction;
    }
  }
}
