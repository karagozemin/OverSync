import { describe, it, expect, vi } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";
import type { Address, PublicClient } from "viem";
import {
  OverSyncError,
  OverSyncErrorCode,
  classifyProviderFailure,
  normalizeError,
  redactDiagnosticText
} from "../src/errors/index.js";
import { EthereumHTLCClient } from "../src/ethereum/index.js";
import { SorobanHTLCClient } from "../src/soroban/index.js";

/** An axios-style failure, as the Soroban RPC client surfaces HTTP errors. */
function httpFailure(status: number, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, headers }
  });
}

/** A viem-style failure: a named error whose `cause` carries the transport detail. */
function viemFailure(name: string, props: Record<string, unknown>, message = "HTTP request failed."): Error {
  return Object.assign(new Error(message), { name }, props);
}

describe("classifyProviderFailure", () => {
  it("classifies rate limiting from an HTTP status and keeps a Retry-After hint", () => {
    const failure = classifyProviderFailure(httpFailure(429, { "retry-after": "7" }));
    expect(failure).toEqual({
      category: "rate_limited",
      status: 429,
      retry: { retryable: true, retryAfterMs: 7000, action: "retry_with_backoff" }
    });
  });

  it("classifies rate limiting from a JSON-RPC code and from a viem error name", () => {
    expect(classifyProviderFailure(viemFailure("RpcRequestError", { code: -32005 })).category).toBe("rate_limited");
    expect(classifyProviderFailure(viemFailure("LimitExceededRpcError", {})).category).toBe("rate_limited");
    expect(classifyProviderFailure("Too Many Requests").category).toBe("rate_limited");
  });

  it("caps a huge Retry-After and ignores the HTTP-date form and negative values", () => {
    expect(classifyProviderFailure(httpFailure(429, { "retry-after": "99999999" })).retry.retryAfterMs).toBe(300_000);
    expect(classifyProviderFailure(httpFailure(429, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" })).retry.retryAfterMs).toBeUndefined();
    expect(classifyProviderFailure(httpFailure(429, { "retry-after": "-5" })).retry.retryAfterMs).toBeUndefined();
  });

  it("reads Retry-After from a fetch Headers object", () => {
    const err = Object.assign(new Error("HTTP request failed."), {
      status: 429,
      headers: new Headers({ "Retry-After": "3" })
    });
    expect(classifyProviderFailure(err).retry.retryAfterMs).toBe(3000);
  });

  it("classifies timeouts from message, name, code and gateway status", () => {
    expect(classifyProviderFailure(new Error("timeout of 5000ms exceeded")).category).toBe("timeout");
    expect(classifyProviderFailure(viemFailure("TimeoutError", {})).category).toBe("timeout");
    expect(classifyProviderFailure(Object.assign(new Error("connect"), { code: "ETIMEDOUT" })).category).toBe("timeout");
    expect(classifyProviderFailure(httpFailure(504)).category).toBe("timeout");
    expect(classifyProviderFailure(httpFailure(408)).retry).toEqual({ retryable: true, action: "retry_with_backoff" });
  });

  it("classifies connection failures as network", () => {
    expect(classifyProviderFailure(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })).category).toBe("network");
    expect(classifyProviderFailure(new TypeError("fetch failed")).category).toBe("network");
  });

  it("classifies 5xx as server_error and asks the caller to retry later", () => {
    expect(classifyProviderFailure(httpFailure(503, { "retry-after": "2" }))).toEqual({
      category: "server_error",
      status: 503,
      retry: { retryable: true, retryAfterMs: 2000, action: "retry_later" }
    });
  });

  it("classifies 401 and 403 as unauthorized and not retryable", () => {
    for (const status of [401, 403]) {
      expect(classifyProviderFailure(httpFailure(status))).toEqual({
        category: "unauthorized",
        status,
        retry: { retryable: false, action: "check_configuration" }
      });
    }
  });

  it("follows the cause chain", () => {
    const inner = httpFailure(429);
    const outer = viemFailure("ContractFunctionExecutionError", { cause: viemFailure("HttpRequestError", { cause: inner }) }, "The contract function failed.");
    expect(classifyProviderFailure(outer).category).toBe("rate_limited");
  });

  it("falls back to unknown, not retryable, for malformed or unrecognised values", () => {
    const cyclic: Record<string, unknown> = { message: "boom" };
    cyclic.cause = cyclic;
    const throwing = {
      get message(): string {
        throw new Error("getter exploded");
      }
    };
    const values: unknown[] = [undefined, null, 0, 42, true, "", "something odd", {}, [], { status: "429" }, { message: 7 }, cyclic, throwing, Symbol("x")];
    for (const value of values) {
      const failure = classifyProviderFailure(value);
      expect(failure.category).toBe("unknown");
      expect(failure.retry).toEqual({ retryable: false, action: "report" });
    }
  });

  it("does not read a status outside the HTTP range", () => {
    expect(classifyProviderFailure({ status: 99999 }).status).toBeUndefined();
  });

  it("does not mutate the error it inspects", () => {
    const err = httpFailure(429);
    const before = JSON.stringify(Object.getOwnPropertyDescriptors(err));
    classifyProviderFailure(err);
    expect(JSON.stringify(Object.getOwnPropertyDescriptors(err))).toBe(before);
  });
});

describe("normalizeError with provider failures", () => {
  it("keeps the underlying cause locally and attaches the classification", () => {
    const cause = httpFailure(429, { "retry-after": "1" });
    const normalized = normalizeError(cause);
    expect(normalized.code).toBe(OverSyncErrorCode.RPC_FAILURE);
    expect(normalized.originalError).toBe(cause);
    expect(normalized.providerFailure?.category).toBe("rate_limited");
  });

  it("marks generic RPC failures with the unknown fallback", () => {
    const normalized = normalizeError(new Error("Simulation failed: host trapped"));
    expect(normalized.code).toBe(OverSyncErrorCode.RPC_FAILURE);
    expect(normalized.providerFailure).toEqual({ category: "unknown", retry: { retryable: false, action: "report" } });
  });

  it("serializes diagnostics without request bodies, keys or provider URLs", () => {
    const secretKey = "SABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW";
    const cause = Object.assign(new Error(`HTTP request failed. URL: https://rpc.example.com/v1/abcd1234apikey Body: {"method":"eth_call"} key ${secretKey}`), {
      status: 429,
      url: "https://rpc.example.com/v1/abcd1234apikey",
      body: '{"method":"eth_call","params":["0x01"]}',
      requestBody: { privateKey: "0x" + "ab".repeat(32) }
    });
    const normalized = normalizeError(cause);
    for (const serialized of [JSON.stringify(normalized), JSON.stringify(normalized.toJSON()), JSON.stringify({ ...normalized })]) {
      expect(serialized).not.toContain("rpc.example.com");
      expect(serialized).not.toContain("abcd1234apikey");
      expect(serialized).not.toContain("eth_call");
      expect(serialized).not.toContain("privateKey");
      expect(serialized).not.toContain(secretKey);
    }
    expect(normalized.originalError).toBe(cause);
    expect(normalized.toJSON()).toEqual({
      name: "OverSyncError",
      code: OverSyncErrorCode.RPC_FAILURE,
      message: "RPC or network failure",
      providerFailure: { category: "rate_limited", status: 429, retry: { retryable: true, action: "retry_with_backoff" } }
    });
  });

  it("redacts URLs, 32-byte hex values and secret seeds from free text", () => {
    const text = `see https://a.example/x?k=1 and ${"0x" + "cd".repeat(32)} and SABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW`;
    expect(redactDiagnosticText(text)).toBe("see [redacted-url] and [redacted-hex] and [redacted-key]");
  });

  it("redacts the message of an unknown error in toJSON too", () => {
    const normalized = normalizeError(new Error("bad thing at https://secret.example/path"));
    expect(normalized.code).toBe(OverSyncErrorCode.UNKNOWN_ERROR);
    expect(JSON.stringify(normalized)).not.toContain("secret.example");
  });

  it("leaves an existing OverSyncError untouched", () => {
    const err = new OverSyncError("x", OverSyncErrorCode.VALIDATION_FAILED);
    expect(normalizeError(err)).toBe(err);
  });
});

describe("equivalent behavior across chain adapters (read-only getOrder)", () => {
  const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));

  function ethereumRead(error: unknown) {
    const readContract = vi.fn().mockRejectedValue(error);
    const client = new EthereumHTLCClient({
      address: "0x0000000000000000000000000000000000000001" as Address,
      publicClient: { readContract } as unknown as PublicClient
    });
    return { call: () => client.getOrder(1n), calls: () => readContract.mock.calls.length };
  }

  function sorobanRead(error: unknown) {
    const simulateTransaction = vi.fn().mockRejectedValue(error);
    const client = new SorobanHTLCClient({
      rpcUrl: "https://soroban.example.invalid",
      networkPassphrase: "Test SDF Network ; September 2015",
      contractId
    });
    (client as unknown as { server: unknown }).server = { simulateTransaction };
    return { call: () => client.getOrder(1n), calls: () => simulateTransaction.mock.calls.length };
  }

  const cases: Array<[string, unknown, string]> = [
    ["rate limiting", httpFailure(429, { "retry-after": "4" }), "rate_limited"],
    ["timeout", Object.assign(new Error("timeout of 3000ms exceeded"), { code: "ECONNABORTED" }), "timeout"],
    ["a malformed error value", { unexpected: true }, "unknown"],
    ["an undefined rejection", undefined, "unknown"]
  ];

  for (const [label, failure, category] of cases) {
    it(`maps ${label} to the same typed failure on both chains and never retries on its own`, async () => {
      const eth = ethereumRead(failure);
      const sor = sorobanRead(failure);

      const ethError = await eth.call().catch((e: unknown) => e);
      const sorError = await sor.call().catch((e: unknown) => e);

      for (const error of [ethError, sorError]) {
        expect(error).toBeInstanceOf(OverSyncError);
        const oe = error as OverSyncError;
        expect(oe.providerFailure?.category).toBe(category);
        expect(oe.originalError).toBe(failure);
      }
      expect((ethError as OverSyncError).code).toBe((sorError as OverSyncError).code);
      expect((ethError as OverSyncError).providerFailure).toEqual((sorError as OverSyncError).providerFailure);
      expect(eth.calls()).toBe(1);
      expect(sor.calls()).toBe(1);
    });
  }
});
