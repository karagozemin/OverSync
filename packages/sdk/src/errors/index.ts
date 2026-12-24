export enum OverSyncErrorCode {
  WALLET_REJECTED = "WALLET_REJECTED",
  RPC_FAILURE = "RPC_FAILURE",
  CONTRACT_REVERT = "CONTRACT_REVERT",
  VALIDATION_FAILED = "VALIDATION_FAILED",
  UNSUPPORTED_NETWORK = "UNSUPPORTED_NETWORK",
  UNKNOWN_ERROR = "UNKNOWN_ERROR",
}

/**
 * Typed category of a failed provider (RPC / HTTP) read request. `unknown` is the fallback for
 * anything that does not match a known shape, including malformed error values.
 */
export type ProviderFailureCategory =
  | "rate_limited"
  | "timeout"
  | "network"
  | "server_error"
  | "unauthorized"
  | "unknown";

/** What a caller should do next after a failed read request. */
export type ProviderFailureAction = "retry_with_backoff" | "retry_later" | "check_configuration" | "report";

export interface RetryGuidance {
  /**
   * True when re-issuing the same read request may succeed. This is guidance only: the SDK never
   * retries and never resubmits a transaction on its own.
   */
  retryable: boolean;
  /** Provider-requested minimum wait in milliseconds (`Retry-After`), capped at 5 minutes. */
  retryAfterMs?: number;
  action: ProviderFailureAction;
}

export interface ProviderFailure {
  category: ProviderFailureCategory;
  retry: RetryGuidance;
  /** HTTP status of the failed request when one was reported. */
  status?: number;
}

export class OverSyncError extends Error {
  public code: OverSyncErrorCode;
  /**
   * The underlying cause, kept for local debugging only. It is not enumerable, so it never reaches
   * `JSON.stringify`, object spread or structured logging; use {@link OverSyncError.toJSON} for
   * diagnostics that are safe to serialize.
   */
  declare public originalError?: unknown;
  /** Set when the failure was a provider (RPC / HTTP) failure. */
  public providerFailure?: ProviderFailure;

  constructor(
    message: string,
    code: OverSyncErrorCode,
    originalError?: unknown,
    providerFailure?: ProviderFailure
  ) {
    super(message);
    this.name = "OverSyncError";
    this.code = code;
    Object.defineProperty(this, "originalError", {
      value: originalError,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    if (providerFailure) this.providerFailure = providerFailure;
  }

  /**
   * Diagnostics that are safe to log or serialize: the code, the category and retry guidance, and
   * a message with URLs, 32-byte hex values and Stellar secret seeds removed. It never includes the
   * original cause, a request body or a stack.
   */
  toJSON(): {
    name: string;
    code: OverSyncErrorCode;
    message: string;
    providerFailure?: ProviderFailure;
  } {
    const out: ReturnType<OverSyncError["toJSON"]> = {
      name: this.name,
      code: this.code,
      message: redactDiagnosticText(this.message),
    };
    if (this.providerFailure) out.providerFailure = this.providerFailure;
    return out;
  }
}

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi;
const HEX_32_PATTERN = /\b(?:0x)?[0-9a-fA-F]{64}\b/g;
const STELLAR_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/g;

/** Removes provider URLs (which may carry API keys), 32-byte hex values and Stellar secret seeds. */
export function redactDiagnosticText(text: string): string {
  return text
    .replace(URL_PATTERN, "[redacted-url]")
    .replace(STELLAR_SEED_PATTERN, "[redacted-key]")
    .replace(HEX_32_PATTERN, "[redacted-hex]");
}

const MAX_RETRY_AFTER_MS = 5 * 60 * 1000;
const MAX_CAUSE_DEPTH = 6;

interface FailureFacts {
  names: string[];
  codes: Array<string | number>;
  statuses: number[];
  messages: string[];
  retryAfterMs?: number;
}

function readProp(source: unknown, key: string): unknown {
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  try {
    const getter = (headers as { get?: unknown }).get;
    if (typeof getter === "function") {
      const value = (getter as (key: string) => unknown).call(headers, name);
      if (typeof value === "string") return value;
    }
    const direct = (headers as Record<string, unknown>)[name];
    if (typeof direct === "string") return direct;
  } catch {
    return undefined;
  }
  return undefined;
}

function parseRetryAfterMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined; // HTTP-date form is not interpreted
  const ms = Number(trimmed) * 1000;
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/** Reads only the fields the classifier needs, from the error and its `cause` chain, defensively. */
function collectFacts(err: unknown): FailureFacts {
  const facts: FailureFacts = { names: [], codes: [], statuses: [], messages: [] };
  const seen = new Set<unknown>();
  let current: unknown = err;

  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (current === null || current === undefined || seen.has(current)) break;
    seen.add(current);

    if (typeof current === "string") {
      facts.messages.push(current.toLowerCase());
      break;
    }
    if (typeof current !== "object") break;

    for (const key of ["message", "shortMessage"]) {
      const value = readProp(current, key);
      if (typeof value === "string") facts.messages.push(value.toLowerCase());
    }
    const name = readProp(current, "name");
    if (typeof name === "string") facts.names.push(name);
    const code = readProp(current, "code");
    if (typeof code === "string" || typeof code === "number") facts.codes.push(code);

    const response = readProp(current, "response");
    for (const candidate of [
      readProp(current, "status"),
      readProp(current, "statusCode"),
      readProp(response, "status"),
    ]) {
      if (typeof candidate === "number" && Number.isInteger(candidate)) facts.statuses.push(candidate);
    }
    if (facts.retryAfterMs === undefined) {
      facts.retryAfterMs = parseRetryAfterMs(
        readHeader(readProp(current, "headers"), "retry-after") ??
          readHeader(readProp(response, "headers"), "retry-after")
      );
    }

    current = readProp(current, "cause");
  }
  return facts;
}

const RATE_LIMIT_TEXT = /rate.?limit|too many requests|\b429\b|limit exceeded/;
const UNAUTHORIZED_TEXT = /unauthori[sz]ed|forbidden|invalid api key/;
const TIMEOUT_TEXT = /time[d ]?-?out/;
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ECONNABORTED", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const NETWORK_TEXT = /fetch failed|failed to fetch|network error|network request failed|socket hang up|getaddrinfo|econnreset|econnrefused|enotfound|\bnetwork\b/;
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH"]);
const SERVER_TEXT = /service unavailable|bad gateway|internal server error/;

function guidance(category: ProviderFailureCategory, retryAfterMs?: number): RetryGuidance {
  switch (category) {
    case "rate_limited":
      return retryAfterMs === undefined
        ? { retryable: true, action: "retry_with_backoff" }
        : { retryable: true, retryAfterMs, action: "retry_with_backoff" };
    case "timeout":
    case "network":
      return { retryable: true, action: "retry_with_backoff" };
    case "server_error":
      return retryAfterMs === undefined
        ? { retryable: true, action: "retry_later" }
        : { retryable: true, retryAfterMs, action: "retry_later" };
    case "unauthorized":
      return { retryable: false, action: "check_configuration" };
    default:
      return { retryable: false, action: "report" };
  }
}

/**
 * Classifies a failed provider read request into a typed category with retry guidance. Pure: it
 * reads the error, never mutates it, and never throws, whatever shape the value has. Anything it
 * does not recognise (including `null`, primitives and objects with throwing getters) is `unknown`.
 */
export function classifyProviderFailure(err: unknown): ProviderFailure {
  const facts = collectFacts(err);
  const text = facts.messages.join(" | ");
  const status = facts.statuses.find((s) => s >= 100 && s <= 599);
  const has = (...names: string[]) => facts.names.some((n) => names.includes(n));
  const hasCode = (set: Set<string>) => facts.codes.some((c) => typeof c === "string" && set.has(c));

  let category: ProviderFailureCategory = "unknown";
  if (status === 429 || facts.codes.includes(-32005) || has("LimitExceededRpcError") || RATE_LIMIT_TEXT.test(text)) {
    category = "rate_limited";
  } else if (status === 401 || status === 403 || UNAUTHORIZED_TEXT.test(text)) {
    category = "unauthorized";
  } else if (status === 408 || status === 504 || has("TimeoutError") || hasCode(TIMEOUT_CODES) || TIMEOUT_TEXT.test(text)) {
    category = "timeout";
  } else if (hasCode(NETWORK_CODES) || NETWORK_TEXT.test(text)) {
    category = "network";
  } else if ((status !== undefined && status >= 500) || SERVER_TEXT.test(text)) {
    category = "server_error";
  }

  const failure: ProviderFailure = { category, retry: guidance(category, facts.retryAfterMs) };
  if (status !== undefined) failure.status = status;
  return failure;
}

/**
 * Normalizes unknown errors into a structured OverSyncError, preserving the original cause.
 */
export function normalizeError(err: unknown): OverSyncError {
  if (err instanceof OverSyncError) return err;

  const msg = err instanceof Error ? err.message : String(err);

  // Basic heuristics for common errors
  if (msg.toLowerCase().includes("user rejected") || msg.toLowerCase().includes("user denied")) {
    return new OverSyncError("Wallet rejected the transaction", OverSyncErrorCode.WALLET_REJECTED, err);
  }

  if (msg.toLowerCase().includes("revert") || msg.toLowerCase().includes("contract call failed")) {
    return new OverSyncError("Contract execution reverted", OverSyncErrorCode.CONTRACT_REVERT, err);
  }

  const providerFailure = classifyProviderFailure(err);
  if (
    providerFailure.category !== "unknown" ||
    msg.toLowerCase().includes("network") ||
    msg.toLowerCase().includes("timeout") ||
    msg.toLowerCase().includes("rpc") ||
    msg.toLowerCase().includes("simulation failed") ||
    msg.toLowerCase().includes("submit failed")
  ) {
    return new OverSyncError("RPC or network failure", OverSyncErrorCode.RPC_FAILURE, err, providerFailure);
  }

  return new OverSyncError(`Unknown error: ${msg}`, OverSyncErrorCode.UNKNOWN_ERROR, err);
}

/**
 * Normalizer for read-only provider requests (`getOrder` and similar). Same as {@link normalizeError},
 * and additionally guarantees that a failure which is not a wallet rejection, contract revert or
 * validation error carries a {@link ProviderFailure}, falling back to the `unknown` category.
 * It never retries or resubmits anything.
 */
export function normalizeProviderReadError(err: unknown): OverSyncError {
  const normalized = normalizeError(err);
  if (
    !normalized.providerFailure &&
    (normalized.code === OverSyncErrorCode.RPC_FAILURE || normalized.code === OverSyncErrorCode.UNKNOWN_ERROR)
  ) {
    normalized.providerFailure = classifyProviderFailure(normalized.originalError ?? err);
  }
  return normalized;
}
