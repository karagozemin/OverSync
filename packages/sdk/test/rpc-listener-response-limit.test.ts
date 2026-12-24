import { expect, it } from "vitest";
import { createPublicClient, http } from "viem";

import { createBoundedFetch, RpcResponseTooLargeError } from "../src/rpc-response-limit.js";
import { createSorobanRpcClient } from "../src/soroban-listener-rpc.js";

function streamedResponse(text: string, cancelled: () => void): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(new TextEncoder().encode(text)); },
    cancel() { cancelled(); },
  }), { headers: { "Content-Type": "application/json" } });
}

it("stops a streamed Ethereum response before viem can parse it", async () => {
  let cancelled = false;
  const client = createPublicClient({
    transport: http("https://rpc.invalid", {
      retryCount: 0,
      fetchFn: createBoundedFetch("ethereum", 32, async () => {
        return streamedResponse("a".repeat(33), () => { cancelled = true; });
      }),
    }),
  });
  await expect(client.getBlockNumber({ cacheTime: 0 })).rejects.toThrow(/32 byte limit/);
  expect(cancelled).toBe(true);
});

it("applies the same streaming cap to the Soroban listener transport", async () => {
  let cancelled = false;
  const rpc = createSorobanRpcClient("https://rpc.invalid", {
    maxResponseBytes: 32,
    fetchImpl: async () => streamedResponse("a".repeat(33), () => { cancelled = true; }),
  });
  await expect(rpc.getLatestLedger()).rejects.toBeInstanceOf(RpcResponseTooLargeError);
  expect(cancelled).toBe(true);
});
