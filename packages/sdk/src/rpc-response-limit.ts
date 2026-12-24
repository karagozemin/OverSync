import { assertJsonRpcResponseContentType } from "./rpc-response.js";

/**
 * Byte ceiling for the JSON-RPC responses read by the chain listeners.
 *
 * A compromised or misconfigured Ethereum / Soroban RPC endpoint can answer a
 * long-running listener with an arbitrarily large body. Every listener request
 * therefore goes through this module, which counts the bytes as they arrive and
 * aborts as soon as the documented limit is crossed — before the body is
 * buffered in full and before anything is handed to `JSON.parse`.
 *
 * The error raised on an oversized body is deliberately redacted: it carries
 * the chain, the configured limit and the number of bytes observed, but never
 * the body and never the RPC URL (which may embed a provider API key).
 *
 * The limit is configured with `RPC_MAX_RESPONSE_BYTES`; invalid values make
 * the process refuse to start rather than silently disabling the cap.
 *
 */

/** Default ceiling for one JSON-RPC HTTP response: 8 MiB. */
export const DEFAULT_MAX_RPC_RESPONSE_BYTES = 8_388_608;

/** Environment variable that overrides {@link DEFAULT_MAX_RPC_RESPONSE_BYTES}. */
export const RPC_MAX_RESPONSE_BYTES_ENV = 'RPC_MAX_RESPONSE_BYTES';

/** Stable `code` carried by {@link RpcResponseTooLargeError}. */
export const RPC_RESPONSE_TOO_LARGE = 'RPC_RESPONSE_TOO_LARGE';

/** Chain a bounded response was read from. */
export type RpcChain = 'ethereum' | 'soroban';

/**
 * Raised when a JSON-RPC response body exceeds the configured byte limit.
 *
 * Typed so callers can tell a deliberate size rejection apart from a network
 * or decoding failure. Contains no part of the rejected body and no endpoint
 * URL, so it is safe to log.
 */
export class RpcResponseTooLargeError extends Error {
  readonly code = RPC_RESPONSE_TOO_LARGE;
  readonly chain: RpcChain;
  readonly limitBytes: number;
  /** Bytes seen before the read was abandoned, or the declared Content-Length. */
  readonly observedBytes: number | null;

  constructor(chain: RpcChain, limitBytes: number, observedBytes: number | null = null) {
    super(
      `${chain} JSON-RPC response exceeded the ${limitBytes} byte limit` +
        (observedBytes === null ? '' : ` (${observedBytes} bytes received)`) +
        '; the body was discarded without being parsed or logged'
    );
    this.name = 'RpcResponseTooLargeError';
    this.chain = chain;
    this.limitBytes = limitBytes;
    this.observedBytes = observedBytes;
  }
}

/**
 * Parse the configured limit. Unset means {@link DEFAULT_MAX_RPC_RESPONSE_BYTES};
 * anything that is not a positive integer is rejected so a typo cannot quietly
 * remove the cap.
 */
export function parseMaxResponseBytes(
  raw: string | undefined,
  envName: string = RPC_MAX_RESPONSE_BYTES_ENV
): number {
  if (raw === undefined) return DEFAULT_MAX_RPC_RESPONSE_BYTES;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 67_108_864) {
    throw new Error(
      `${envName} must be a positive integer up to 67108864 bytes (default ${DEFAULT_MAX_RPC_RESPONSE_BYTES})`
    );
  }
  return parsed;
}

/** A fetch-compatible function, so tests (and callers) can inject a transport. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Cumulative read progress for one bounded response.
 *
 * The event deliberately contains only counters: it never carries the body, a
 * chunk, or the endpoint URL, so it is safe to forward to metrics or logs.
 */
export interface RpcResponseProgress {
  /** Number of body bytes observed so far. */
  readonly observedBytes: number;
  /** Declared total from `Content-Length`, omitted when the transport sent none. */
  readonly totalBytes?: number;
}

/** Options shared by the bounded reader and the fetch wrapper. */
export interface RpcResponseProgressOptions {
  /**
   * Cancels the read. The underlying stream is cancelled and its lock released
   * before the returned promise rejects with the signal's reason.
   */
  readonly signal?: AbortSignal;
  /** Called after each non-empty chunk with the cumulative byte count. */
  readonly onProgress?: (progress: RpcResponseProgress) => void;
}

/** Options for {@link readBodyWithLimit}. */
export interface RpcResponseReadOptions extends RpcResponseProgressOptions {
  /** Declared total, normally the response `Content-Length` header. */
  readonly totalBytes?: number;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The RPC response read was aborted', 'AbortError');
}

function reportProgress(
  onProgress: ((progress: RpcResponseProgress) => void) | undefined,
  observedBytes: number,
  totalBytes: number | undefined
): void {
  if (!onProgress) return;
  onProgress(totalBytes === undefined ? { observedBytes } : { observedBytes, totalBytes });
}

function declaredContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Read a response body while counting bytes, throwing
 * {@link RpcResponseTooLargeError} as soon as `limit` is crossed. A body of
 * exactly `limit` bytes is accepted.
 *
 * Passing {@link RpcResponseReadOptions.onProgress} reports cumulative byte
 * counts without exposing any part of the body. Passing
 * {@link RpcResponseReadOptions.signal} cancels the read: the stream is
 * cancelled, its lock is released, and the returned promise rejects with the
 * signal's reason. Size accounting and the existing limit error are unchanged.
 */
export async function readBodyWithLimit(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  chain: RpcChain,
  options: RpcResponseReadOptions = {}
): Promise<Uint8Array> {
  const { signal, onProgress, totalBytes } = options;

  if (signal?.aborted) {
    if (body) void body.cancel(signal.reason).catch(() => undefined);
    throw abortReason(signal);
  }
  if (!body) return new Uint8Array(0);

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  let cancelled = false;

  const cancelReader = (reason?: unknown) => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel(reason).catch(() => undefined);
  };

  const onAbort = () => {
    cancelReader(signal?.reason);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (;;) {
      if (signal?.aborted) throw abortReason(signal);
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortReason(signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        cancelReader();
        throw new RpcResponseTooLargeError(chain, limit, total);
      }
      chunks.push(value);
      reportProgress(onProgress, total, totalBytes);
    }
    completed = true;
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!completed) cancelReader(signal?.reason);
    reader.releaseLock();
  }

  if (signal?.aborted) throw abortReason(signal);
  return concatChunks(chunks, total);
}

/**
 * Wrap a fetch implementation so every response body it returns has been read
 * through {@link readBodyWithLimit}. The rebuilt `Response` keeps the status and
 * headers (minus the now-stale `content-length` / `content-encoding`) so viem
 * and other callers see an ordinary response for bodies within the limit.
 *
 * The optional fourth argument adds cumulative progress reporting and
 * cancellation. A `Content-Length` header, when present and valid, is reported
 * as `totalBytes`; a missing or invalid header leaves the total undefined.
 */
export function createBoundedFetch(
  chain: RpcChain,
  limit: number,
  fetchImpl: FetchLike = fetch,
  options: RpcResponseProgressOptions = {}
): FetchLike {
  return async (input, init) => {
    const requestSignal = init?.signal ?? undefined;
    const signal =
      options.signal && requestSignal
        ? AbortSignal.any([requestSignal, options.signal])
        : options.signal ?? requestSignal;
    const response = await fetchImpl(input, signal ? { ...init, signal } : init);

    const declared = declaredContentLength(response.headers);
    if (declared !== null && declared > limit) {
      void response.body?.cancel().catch(() => undefined);
      throw new RpcResponseTooLargeError(chain, limit, declared);
    }

    if (response.ok) {
      try {
        assertJsonRpcResponseContentType(response.headers.get('content-type'));
      } catch (error) {
        void response.body?.cancel().catch(() => undefined);
        throw error;
      }
    }
    if (!response.body) return response;

    const bytes = await readBodyWithLimit(response.body, limit, chain, {
      signal,
      onProgress: options.onProgress,
      totalBytes: declared ?? undefined
    });
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');

    return new Response(new Uint8Array(bytes), {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  };
}
