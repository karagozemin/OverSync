# @oversync/sdk

Shared TypeScript SDK for the OverSync cross-chain bridge.

## Bounded RPC response reads

`createBoundedFetch` and `readBodyWithLimit` keep the existing response byte
limit, media-type validation, and `RpcResponseTooLargeError` behavior. Both
accept optional progress and cancellation settings:

- `onProgress` receives `{ observedBytes, totalBytes? }` after each non-empty
  chunk. `observedBytes` is cumulative. `totalBytes` comes from a valid
  `Content-Length` header and is omitted when the header is missing or invalid.
- `signal` cancels the read. The response stream is cancelled, its lock is
  released, and the read rejects with the signal's reason (`AbortError` for a
  default `AbortController`).

Progress events contain counters only. They never contain response bytes.

### Reproducible example

```ts
import { createBoundedFetch, type RpcResponseProgress } from "@oversync/sdk";

const payload = new TextEncoder().encode(
  '{"jsonrpc":"2.0","id":1,"result":"0x2a"}'
);
const body = new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(payload.slice(0, 16));
    controller.enqueue(payload.slice(16));
    controller.close();
  }
});

const controller = new AbortController();
const boundedFetch = createBoundedFetch(
  "ethereum",
  1024,
  async () =>
    new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(payload.byteLength)
      }
    }),
  {
    signal: controller.signal,
    onProgress: ({ observedBytes, totalBytes }: RpcResponseProgress) => {
      console.log(`read ${observedBytes}/${totalBytes ?? "unknown"} bytes`);
    }
  }
);

const response = await boundedFetch("https://rpc.example.invalid");
console.log(await response.text());
```

Expected output:

```text
read 16/40 bytes
read 40/40 bytes
{"jsonrpc":"2.0","id":1,"result":"0x2a"}
```

Without a `Content-Length` header, the second value is `unknown`. Calling
`controller.abort()` while a read is in progress rejects the read with
`AbortError` and cancels the underlying stream.

Existing callers that omit the fourth argument keep the previous behavior:

```ts
const boundedFetch = createBoundedFetch("ethereum", 1024, fetchImpl);
const bytes = await readBodyWithLimit(response.body, 1024, "ethereum");
```
