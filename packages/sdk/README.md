# @oversync/sdk

Shared TypeScript SDK: Ethereum and Soroban HTLC clients, secret utilities, the order state machine
and the error types below. The package is private to this workspace.

## Provider failure classification

A failed read request (for example `EthereumHTLCClient.getOrder` or `SorobanHTLCClient.getOrder`) is
normalized into an `OverSyncError`. When the failure came from the provider (RPC or HTTP), the error
carries a `providerFailure` with a typed `category` and retry guidance, so a caller can choose a safe
next step instead of parsing messages.

| `category` | Typical cause | `retry.retryable` | `retry.action` |
| --- | --- | --- | --- |
| `rate_limited` | HTTP 429, JSON-RPC `-32005`, "too many requests" | `true` | `retry_with_backoff` |
| `timeout` | HTTP 408 or 504, `ETIMEDOUT`, `ECONNABORTED`, "timed out" | `true` | `retry_with_backoff` |
| `network` | `ECONNRESET`, `ECONNREFUSED`, DNS failure, "fetch failed" | `true` | `retry_with_backoff` |
| `server_error` | HTTP 5xx other than 504 | `true` | `retry_later` |
| `unauthorized` | HTTP 401 or 403 | `false` | `check_configuration` |
| `unknown` | anything else, including malformed error values | `false` | `report` |

`retry.retryAfterMs` is set from a numeric `Retry-After` header (capped at 5 minutes) when the
provider sent one.

What the SDK guarantees:

- **It never retries or resubmits.** `retryable` is guidance for the caller. Each `getOrder` call
  makes one request. Do not resubmit a transaction because a read failed.
- **The underlying cause stays local.** `err.originalError` holds it, but it is not enumerable, so it
  never reaches `JSON.stringify`, object spread or structured logging.
- **Serialized diagnostics are redacted.** `JSON.stringify(err)` (via `toJSON()`) contains the code,
  the category and retry guidance, and a message with URLs, 32-byte hex values and Stellar secret
  seeds replaced. It never contains a request body, a provider URL or a stack.

`classifyProviderFailure(err)` is pure and never throws, whatever shape `err` has.

### Reproducible example

After `pnpm --filter @oversync/sdk build`, from `packages/sdk`, save this as `example.mjs`:

```js
import { classifyProviderFailure, normalizeError } from "./dist/errors/index.js";

// An HTTP 429 as an RPC client surfaces it, with a provider URL and request body attached.
const cause = Object.assign(new Error("Request failed with status code 429"), {
  response: { status: 429, headers: { "retry-after": "7" } },
  url: "https://rpc.example.com/v1/MY-API-KEY",
  body: '{"method":"eth_call"}'
});

console.log(classifyProviderFailure(cause));
const err = normalizeError(cause);
console.log(JSON.stringify(err));
console.log(err.originalError === cause);
console.log(classifyProviderFailure(undefined));
```

`node example.mjs` prints:

```
{
  category: 'rate_limited',
  retry: { retryable: true, retryAfterMs: 7000, action: 'retry_with_backoff' },
  status: 429
}
{"name":"OverSyncError","code":"RPC_FAILURE","message":"RPC or network failure","providerFailure":{"category":"rate_limited","retry":{"retryable":true,"retryAfterMs":7000,"action":"retry_with_backoff"},"status":429}}
true
{ category: 'unknown', retry: { retryable: false, action: 'report' } }
```

The provider URL, the API key and the request body appear nowhere in the serialized error, and the
cause is still reachable locally (`true`). The behavior is covered by
`test/provider-failure.test.ts`, which also runs the same failures through both chain adapters and
checks they map to the same category with exactly one request each.

Tests: `pnpm --filter @oversync/sdk test`.
