import { expect, it } from "vitest";
import { createPublicClient, http } from "viem";
import { createBoundedFetch } from "../src/rpc-response-limit.js";
import { UnexpectedJsonRpcContentTypeError } from "../src/rpc-response.js";
import { createSorobanRpcClient } from "../src/soroban-listener-rpc.js";

function rpcResponse(type: string | undefined, result: unknown): Response {
  const bytes = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  return new Response(bytes, { headers: type ? { "Content-Type": type } : undefined });
}

it.each([undefined, "text/html", "text/html; charset=untrusted"])(
  "refuses missing or unexpected successful RPC media types (%s)",
  async (type) => {
    const fetchImpl = async () => rpcResponse(type, "0x2a");
    const ethereum = createPublicClient({
      transport: http("https://rpc.invalid", {
        retryCount: 0,
        fetchFn: createBoundedFetch("ethereum", 1024, fetchImpl),
      }),
    });
    const soroban = createSorobanRpcClient("https://rpc.invalid", { fetchImpl });

    await expect(ethereum.getBlockNumber({ cacheTime: 0 })).rejects
      .toThrow("Unexpected JSON-RPC response content type");
    await expect(soroban.getLatestLedger()).rejects
      .toBeInstanceOf(UnexpectedJsonRpcContentTypeError);
  },
);

it.each(["application/json", 'application/json-rpc; charset="UTF-8"'])(
  "accepts supported JSON-RPC media types (%s)",
  async (type) => {
    const rpc = createSorobanRpcClient("https://rpc.invalid", {
      fetchImpl: async () => rpcResponse(type, { sequence: 42 }),
    });
    await expect(rpc.getLatestLedger()).resolves.toMatchObject({ sequence: 42 });
  },
);
