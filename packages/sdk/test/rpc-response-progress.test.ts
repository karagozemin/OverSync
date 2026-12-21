import { describe, expect, it } from "vitest";

import {
  createBoundedFetch,
  readBodyWithLimit,
  RpcResponseTooLargeError,
  type RpcResponseProgress
} from "../src/rpc-response-limit.js";

const encoder = new TextEncoder();

function fragmented(
  chunks: Uint8Array[],
  onCancel?: (reason: unknown) => void
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
    cancel: onCancel
  });
}

describe("readBodyWithLimit progress", () => {
  it("reports cumulative bytes for fragmented reads and the declared total", async () => {
    const body = encoder.encode("abcdefghij");
    const events: RpcResponseProgress[] = [];

    const bytes = await readBodyWithLimit(
      fragmented([body.slice(0, 3), body.slice(3, 7), body.slice(7)]),
      20,
      "ethereum",
      {
        totalBytes: body.byteLength,
        onProgress: (progress) => events.push(progress)
      }
    );

    expect(Buffer.from(bytes).toString("utf8")).toBe("abcdefghij");
    expect(events).toEqual([
      { observedBytes: 3, totalBytes: 10 },
      { observedBytes: 7, totalBytes: 10 },
      { observedBytes: 10, totalBytes: 10 }
    ]);
  });

  it("leaves the declared total undefined when Content-Length is missing", async () => {
    const body = encoder.encode('{"jsonrpc":"2.0","id":1,"result":"ok"}');
    const events: RpcResponseProgress[] = [];
    const bounded = createBoundedFetch(
      "soroban",
      1024,
      async () =>
        new Response(fragmented([body.slice(0, 5), body.slice(5)]), {
          headers: { "Content-Type": "application/json" }
        }),
      { onProgress: (progress) => events.push(progress) }
    );

    const response = await bounded("https://rpc.invalid");

    expect(await response.text()).toBe(Buffer.from(body).toString("utf8"));
    expect(events.map((event) => event.observedBytes)).toEqual([5, body.byteLength]);
    expect(events.every((event) => event.totalBytes === undefined)).toBe(true);
  });

  it("reports the Content-Length declared total through the bounded fetch", async () => {
    const body = encoder.encode('{"jsonrpc":"2.0","id":1,"result":42}');
    const events: RpcResponseProgress[] = [];
    const bounded = createBoundedFetch(
      "ethereum",
      1024,
      async () =>
        new Response(fragmented([body.slice(0, 8), body.slice(8)]), {
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(body.byteLength)
          }
        }),
      { onProgress: (progress) => events.push(progress) }
    );

    await bounded("https://rpc.invalid");

    expect(events).toEqual([
      { observedBytes: 8, totalBytes: body.byteLength },
      { observedBytes: body.byteLength, totalBytes: body.byteLength }
    ]);
  });

  it("never puts response bytes in progress events", async () => {
    const secret = "SENSITIVE_PAYLOAD_MARKER";
    const body = encoder.encode(JSON.stringify({ secret, pad: "x".repeat(32) }));
    const events: RpcResponseProgress[] = [];

    await readBodyWithLimit(
      fragmented([body.slice(0, 10), body.slice(10, 30), body.slice(30)]),
      body.byteLength,
      "ethereum",
      { onProgress: (progress) => events.push(progress) }
    );

    expect(JSON.stringify(events)).not.toContain(secret);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(["observedBytes"]);
      expect(event).not.toHaveProperty("body");
      expect(event).not.toHaveProperty("data");
      expect(event).not.toHaveProperty("chunk");
    }
  });
});

describe("readBodyWithLimit cancellation", () => {
  it("stops an active read, cancels the stream, and releases its lock", async () => {
    let cancelled = false;
    let cancelReason: unknown;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      pull() {
        // Keep the stream open so the second read is still pending on abort.
      },
      cancel(reason) {
        cancelled = true;
        cancelReason = reason;
      }
    });
    const controller = new AbortController();
    let sawFirstChunk!: () => void;
    const firstProgress = new Promise<void>((resolve) => {
      sawFirstChunk = resolve;
    });

    const reading = readBodyWithLimit(stream, 1024, "ethereum", {
      signal: controller.signal,
      onProgress: (progress) => {
        if (progress.observedBytes === 3) sawFirstChunk();
      }
    });

    await firstProgress;
    controller.abort();

    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toBe(true);
    expect(cancelReason).toBe(controller.signal.reason);
    expect(stream.locked).toBe(false);
  });

  it("propagates createBoundedFetch cancellation to the response stream", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      pull() {
        // Keep the stream open so cancellation happens during an active read.
      },
      cancel() {
        cancelled = true;
      }
    });
    const controller = new AbortController();
    let sawFirstChunk!: () => void;
    const firstProgress = new Promise<void>((resolve) => {
      sawFirstChunk = resolve;
    });
    const bounded = createBoundedFetch(
      "ethereum",
      1024,
      async () => new Response(stream, { headers: { "Content-Type": "application/json" } }),
      {
        signal: controller.signal,
        onProgress: (progress) => {
          if (progress.observedBytes === 3) sawFirstChunk();
        }
      }
    );

    const reading = bounded("https://rpc.invalid");
    await firstProgress;
    controller.abort();

    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it("rejects an already-aborted signal and cancels the untouched body", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      }
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      readBodyWithLimit(stream, 1024, "soroban", { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
    await Promise.resolve();
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });
});

describe("readBodyWithLimit size limits", () => {
  it("keeps the existing overflow error and cancels before reporting the rejected chunk", async () => {
    let cancelled = false;
    const events: RpcResponseProgress[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3));
        controller.enqueue(new Uint8Array(3));
      },
      cancel() {
        cancelled = true;
      }
    });

    const error = await readBodyWithLimit(stream, 5, "soroban", {
      onProgress: (progress) => events.push(progress)
    }).catch((cause) => cause);

    expect(error).toBeInstanceOf(RpcResponseTooLargeError);
    expect(error).toMatchObject({
      code: "RPC_RESPONSE_TOO_LARGE",
      chain: "soroban",
      limitBytes: 5,
      observedBytes: 6
    });
    expect(events).toEqual([{ observedBytes: 3 }]);
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it("keeps the three-argument reader and fetch signatures working", async () => {
    const body = encoder.encode('{"ok":true}');

    const bytes = await readBodyWithLimit(fragmented([body]), 1024, "ethereum");
    expect(Buffer.from(bytes).toString("utf8")).toBe('{"ok":true}');

    const bounded = createBoundedFetch(
      "ethereum",
      1024,
      async () => new Response(body, { headers: { "Content-Type": "application/json" } })
    );
    const response = await bounded("https://rpc.invalid");
    expect(await response.text()).toBe('{"ok":true}');
  });
});
