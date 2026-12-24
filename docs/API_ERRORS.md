# Coordinator API Error Responses

This document lists all error response shapes returned by the coordinator's HTTP API.

## Standard error envelope

All error responses share the same JSON envelope:

```json
{
  "error": "<error_code>",
  "message": "<human-readable description>"   // optional field
}
```

---

## HTTP 400 — Validation Error

Returned when the request body is syntactically valid JSON but fails schema validation.

```json
{
  "error": "validation_error",
  "details": [
    {
      "code": "invalid_type",
      "path": ["srcAmount"],
      "message": "Required"
    }
  ]
}
```

Also returned for order-level business rule violations (e.g. duplicate hashlock):

```json
{
  "error": "order_validation_error",
  "message": "Duplicate hashlock"
}
```

And for secret-related errors:

```json
{
  "error": "secret_error",
  "message": "Preimage does not match hashlock"
}
```

### Order history

`GET /api/orders/history` rejects an unknown, empty or repeated `direction`:

```json
{
  "error": "invalid_direction",
  "message": "direction must be one of: eth_to_xlm, xlm_to_eth"
}
```

A cursor that does not belong to the request is refused with a `reason`:

```json
{
  "error": "invalid_cursor",
  "reason": "direction_mismatch",
  "message": "Cursor was issued for a different direction filter"
}
```

| `reason` | Meaning |
|----------|---------|
| `malformed` | The value is not a cursor this API issued. |
| `network_mismatch` | The cursor was issued on another network. |
| `user_mismatch` | The cursor was issued for another address. |
| `direction_mismatch` | The `direction` filter was changed, added or removed since the cursor was issued. Restart from the first page. |

---

## HTTP 409 — Illegal Order Transition

Every writer (the HTTP API, the secret service, the Ethereum listener and the Soroban listener) applies order lifecycle changes through the coordinator's order state machine. An event that **skips**, **repeats** or **rewinds** a lifecycle step is refused: the stored order status is left exactly where it was, the attempt is persisted in the order's audit trail, and the caller gets `409`.

```json
{
  "error": "illegal_transition",
  "code": "illegal_transition_claim_before_secret",
  "from": "src_locked",
  "to": "completed",
  "action": "claim",
  "message": "Refused a claim for an order whose preimage has not been recorded (src_locked -> completed)"
}
```

`code` is stable and safe to switch on. The current codes:

| `code` | Meaning |
|--------|---------|
| `illegal_transition_secret_before_escrow` | A preimage was relayed for an order that is still `announced` (no source escrow yet). |
| `illegal_transition_secret_relay_before_escrow` | A destination lock arrived before the source leg was escrowed. |
| `illegal_transition_claim_before_secret` | A claim was applied before the preimage was recorded. |
| `illegal_transition_refund_after_claim` | A refund was applied to an order that was already claimed (settled). |
| `illegal_transition_late_step` | The event belongs to a lifecycle step the order has already moved past (a late/out-of-order chain event). |
| `illegal_transition_repeated_step` | The same step arrived again with an identical payload. The call is idempotent — chain listeners redeliver, so repeated steps are recorded but do not move the order and do not fail the caller. |
| `illegal_transition_conflicting_step` | The same step arrived again with a **different** payload (for example the same source lock from a different transaction). |
| `illegal_transition_already_settled` | The order is in a terminal state (`completed`, `refunded`, `failed`) and cannot be advanced again. |
| `illegal_transition_not_allowed` | Any other pair of statuses that is not a legal edge. |

The legal edges are, in lifecycle order:

```
announced       --escrow-->        src_locked
src_locked      --secret_relay-->  dst_locked
src_locked | dst_locked --secret--> secret_revealed
secret_revealed --claim-->         completed
src_locked | dst_locked | secret_revealed | expired --refund--> refunded
```

`secret_revealed -> refunded` stays legal on purpose: a source-leg timeout after the preimage became public is a real on-chain outcome, and this database is a cache of on-chain truth. The refund edge that is refused is `completed -> refunded`.

**Routes that can answer 409**

| Method | Path | Notes |
|--------|------|-------|
| `POST` | `/api/orders/:id/src-locked` | Source escrow |
| `POST` | `/api/orders/:id/dst-locked` | Resolver destination lock |
| `POST` | `/api/secrets/reveal` | Preimage relay (previously answered `400 secret_error`) |

### Querying refused transitions

Refused attempts are persisted per order with the code above, the writer that was refused (`order-service`, `ethereum-listener`, `soroban-listener`) and the offending transaction, so an operator can tell a late listener event apart from a client bug without reading logs.

```
GET /api/orders/:id/rejected-transitions
```

```json
{
  "status": "src_locked",
  "rejectedTransitions": [
    {
      "from": "src_locked",
      "to": "completed",
      "action": "claim",
      "code": "illegal_transition_claim_before_secret",
      "reason": "Refused a claim for an order whose preimage has not been recorded (src_locked -> completed)",
      "txHash": "0xclaim",
      "writer": "ethereum-listener",
      "timestamp": 1759180000
    }
  ]
}
```

`GET /api/orders/:id/transitions` returns the applied transition history in `transitions` and the same refused attempts in `rejectedTransitions`; refused attempts never appear in `transitions`, because they never changed the order.

The refusal count is also exported as the `coordinator_illegal_order_transitions_total{code="…"}` Prometheus counter on `/metrics`.

---

## HTTP 404 — Not Found

```json
{ "error": "not_found" }
```

Returned when a requested order does not exist.

```json
{ "error": "not_revealed" }
```

Returned when a secret has not yet been revealed.

---

## HTTP 413 — Payload Too Large

Returned when the JSON request body exceeds the configured size limit. The limit defaults to **65,536 bytes (64 KiB)** and can be overridden with the `COORDINATOR_MAX_BODY_BYTES` environment variable.

```json
{
  "error": "payload_too_large",
  "message": "Request body exceeds the 65536-byte limit"
}
```

This check fires **before** any route business logic runs, so no partial processing occurs for oversized requests.

**Affected routes:**

| Method | Path | Notes |
|--------|------|-------|
| `POST` | `/api/orders/announce` | Order announcement |
| `POST` | `/api/orders/:id/src-locked` | Source-chain lock record |
| `POST` | `/api/orders/:id/dst-locked` | Destination-chain lock record |
| `POST` | `/api/secrets/reveal` | Secret preimage reveal |

---

## HTTP 503 — Storage Unavailable

Returned when a SQLite write cannot acquire the database lock before the
configured busy timeout expires (default **5000 ms**). The message is stable and
redacted: it never includes the database path, SQLite error text or lock holder.

```json
{
  "error": "storage_unavailable",
  "message": "Storage is temporarily unavailable"
}
```

The timeout is bounded to **0–60000 ms** and configured with
`COORDINATOR_SQLITE_BUSY_TIMEOUT_MS`; an invalid value fails coordinator startup.
PostgreSQL deployments do not use this setting.

---

## HTTP 500 — Internal Error

Returned for unexpected server-side errors. Stack traces are never exposed.

```json
{
  "error": "internal_error",
  "message": "<brief description>"
}
```

---

## Configuration reference

| Env var | Default | Description |
|---------|---------|-------------|
| `COORDINATOR_MAX_BODY_BYTES` | `65536` | Maximum JSON body size in bytes (64 KiB) |
| `COORDINATOR_SQLITE_BUSY_TIMEOUT_MS` | `5000` | SQLite lock wait in ms, bounded 0–60000; invalid values fail startup |
| `COORDINATOR_REQUEST_TIMEOUT_MS` | `30000` | Longest a client may take to send a complete request, headers and body. Allowed range 1000 to 300000; a slower client is answered `408` and disconnected |
| `COORDINATOR_HEADERS_TIMEOUT_MS` | `10000` | Longest a client may take to send the request line and headers. Same range, and not more than `COORDINATOR_REQUEST_TIMEOUT_MS`. The coordinator will not start with an invalid value |
