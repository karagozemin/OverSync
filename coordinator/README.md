# @oversync/coordinator

Reference coordinator (formerly "relayer") for the OverSync cross-chain
bridge.

## What this service does

- Hosts the public order book — anyone can POST `/api/orders/announce`
  to publish a new HTLC swap intent.
- Watches both chains for `OrderCreated` / `OrderClaimed` /
  `OrderRefunded` events and updates a persistent local cache (SQLite).
- Coordinates secret reveals between the two chains: once a preimage is
  posted to `/api/secrets/reveal`, the coordinator validates it against
  the on-chain hashlock and broadcasts it so resolvers can settle the
  counterpart side.
- Provides a `/api/orders/history?address=...` endpoint the frontend
  consumes for transaction history.

### Consistent order-history pagination

`GET /api/orders/history` uses a versioned opaque `nextCursor`. The initial
page captures the highest matching internal order id in the same query; later
pages keep that upper boundary and use `(created_at, public_id)` as a stable
newest-first keyset. New orders announced after the initial page are therefore
excluded, including orders created in the same second. Cursors are scoped to
the requested address and coordinator network. Existing version-1 cursors
remain accepted for clients already paging when the coordinator is upgraded;
new requests receive version-2 cursors with the snapshot boundary.

This is a bounded view, not a long-lived database transaction: deleting an
order after the first page removes it from later pages, which may consequently
be empty. Such a final response has `hasMore: false` and `nextCursor: null`.

For example, with four existing orders ordered newest-first and a page size of
two, the first request returns `[newest-1, newest-2]` and a cursor. If a fifth
order is announced before the next request, following that cursor still returns
`[older-1, older-2]`; the new order is not included or duplicated:

```bash
curl -sS --get 'http://localhost:3001/api/orders/history' \
  --data-urlencode 'address=0x1111111111111111111111111111111111111111' \
  --data-urlencode 'limit=2'

# Copy pagination.nextCursor from the first response:
curl -sS --get 'http://localhost:3001/api/orders/history' \
  --data-urlencode 'address=0x1111111111111111111111111111111111111111' \
  --data-urlencode 'limit=2' \
  --data-urlencode 'cursor=<nextCursor from first response>'
```

## What this service deliberately does NOT do

- Hold user funds. Ever. Every cross-chain movement is gated by
  on-chain hashlock + timelock checks.
- Sign Ethereum or Stellar transactions on behalf of users. The
  user (or a resolver) submits all chain transactions from their own
  wallet.
- Fabricate order or secret data. If the underlying chain does not
  respond, the endpoint returns the real error.

## Quick start

```bash
cd coordinator
pnpm install
pnpm dev
```

By default the coordinator listens on `:3001` and creates a local SQLite file
at `./oversync.db` when it starts if `DATABASE_URL` points at a SQLite file.
The runtime database is created on demand and is not tracked in Git.
Override the location with env vars (see `env.example`).

## Architecture

```
src/
├── index.ts                # 50-line bootstrap
├── config.ts               # zod-validated env config
├── logger.ts               # pino logger factory
├── server/
│   ├── app.ts              # Express app factory
│   └── routes/
│       ├── health.ts       # GET /health
│       ├── orders.ts       # POST /api/orders/announce, GET /api/orders/:id, ...
│       ├── secrets.ts      # POST /api/secrets/reveal, GET /api/secrets/:id
│       └── quotes.ts       # GET /api/quotes/eth-xlm
├── services/
│   ├── order-service.ts    # Order lifecycle + state machine guards
│   ├── secret-service.ts   # Preimage validation + storage
│   └── quote-service.ts    # CoinGecko price lookups (real, not mocked)
├── listeners/
│   ├── ethereum-listener.ts # viem event subscription
│   └── soroban-listener.ts  # Soroban getEvents polling
├── persistence/
│   ├── db.ts               # node:sqlite (Node 22.5+/24.x built-in)
│   ├── schema.sql          # idempotent schema
│   └── orders-repo.ts      # typed CRUD
└── state-machine/
    └── order-machine.ts    # legal transitions
```

This replaces the 3276-line monolithic `relayer/src/index.ts` from v1.

## Persistence

The coordinator stores order state in a local database. Two database engines are supported:

### SQLite (Local Development - Default)

We use Node's built-in `node:sqlite` driver — no native addons, no
build step. If `DATABASE_URL` points at a SQLite file, the coordinator creates
that file automatically on startup; it is local runtime state, not a committed
artifact.

```bash
pnpm dev
# Creates ./oversync.db on first startup if DATABASE_URL is unset or set to a SQLite path
```

#### Busy timeout

SQLite allows only one writer at a time. Each coordinator connection sets a
bounded `busy_timeout` so a short lock (`VACUUM`, a backup, another process on
the same file) is waited out, while a stuck writer cannot block a request
forever. The default is **5000 ms** and can be overridden with
`COORDINATOR_SQLITE_BUSY_TIMEOUT_MS`; values must be integers between **0** and
**60000**, and an invalid value fails startup. `0` fails immediately instead of
waiting. When the timeout expires the driver's `SQLITE_BUSY` error is replaced
with `503 storage_unavailable` (`"Storage is temporarily unavailable"`) so the
API does not leak the database path or lock details. PostgreSQL URLs ignore
this setting.

#### File permissions

The database contains order state, so the coordinator creates it with
owner-only permissions (`0600`) and tightens an existing database when it is
opened. The same mode is applied to SQLite's `-wal`, `-shm` and `-journal`
sidecars when they exist; sidecars SQLite creates later inherit the database
file's mode. Permission changes happen before the schema or any order data is
written, and a failure to apply them aborts startup rather than continuing
with a readable database. `:memory:` databases are skipped.

Platform behavior:

- **Linux / macOS (POSIX):** `0600` is enforced as Unix file permissions. The
  coordinator must run as the account that owns the database file; a deployment
  that runs it as another user will fail to open or chmod the file.
- **Windows:** Node's `chmod` only toggles the read-only attribute; it does not
  grant or revoke entries in the file's NTFS ACL. On NTFS the file therefore
  inherits the directory/service-account ACL rather than the POSIX owner bits.
  Run the coordinator under a dedicated service account whose profile directory
  is not accessible to other local users, and keep the database outside shared
  folders. FAT/exFAT volumes do not support these protections.
- **Containers:** mount the database on a volume with a private directory mode;
  file modes on bind mounts are controlled by the host filesystem.

### PostgreSQL (Production)

For production deployments, swap the database to Postgres by setting the
`DATABASE_URL` environment variable:

```bash
DATABASE_URL=postgresql://user:password@localhost:5432/oversync pnpm start
```

The schema in `coordinator/migrations/` is applied automatically on startup.
All migrations are idempotent, so it's safe to run the coordinator against
an existing database.

## Order history

`GET /api/orders/history` returns one address's orders, newest first
(`createdAt`, then `id`, both descending).

| Query parameter | Meaning |
|-----------------|---------|
| `address` | Required. Matches either leg of the order. `eth` and `stellar` are accepted as aliases. |
| `direction` | Optional. `eth_to_xlm` or `xlm_to_eth`. Omit it for both directions. |
| `limit` | Optional page size, 1 to 200. Defaults to 50. |
| `cursor` | Optional. The `nextCursor` of the previous page, passed back unchanged. |
| `network` | Optional. Must match the coordinator's network when present. |

The direction filter runs in the database query, before the limit, so
`limit`, `count` and `hasMore` all refer to matching orders only.

### Two-page example

A wallet has three `xlm_to_eth` orders, mixed in with `eth_to_xlm` ones.
(Orders are abbreviated here.)

```http
GET /api/orders/history?address=0x1111...&direction=xlm_to_eth&limit=2
```

```json
{
  "transactions": [
    { "id": "8888...", "direction": "xlm_to_eth", "createdAt": 1700000000 },
    { "id": "6666...", "direction": "xlm_to_eth", "createdAt": 1700000000 }
  ],
  "pagination": { "limit": 2, "count": 2, "hasMore": true, "nextCursor": "eyJ2Ijoy..." }
}
```

Repeat the request with the cursor and the **same** `direction`:

```http
GET /api/orders/history?address=0x1111...&direction=xlm_to_eth&limit=2&cursor=eyJ2Ijoy...
```

```json
{
  "transactions": [
    { "id": "4444...", "direction": "xlm_to_eth", "createdAt": 1699999999 }
  ],
  "pagination": { "limit": 2, "count": 1, "hasMore": false, "nextCursor": null }
}
```

### Changing direction

A cursor is bound to the address, network and direction filter it was issued
for. Changing, adding or removing `direction` while sending an old cursor
returns `400`:

```json
{
  "error": "invalid_cursor",
  "reason": "direction_mismatch",
  "message": "Cursor was issued for a different direction filter"
}
```

To switch direction, drop the cursor and start again from the first page.
Cursors issued before the filter existed remain valid for unfiltered requests
only.

## Restart safety (cursors and replay)

The coordinator persists the last fully processed Ethereum block and Soroban
ledger in `chain_cursors`, together with a `network_id` (`ethereum:<chainId>`
or the Stellar network passphrase). Applied claim/refund events are recorded in
`processed_chain_events`.

- On startup each listener resumes from its saved cursor. Ethereum re-reads
  from the saved block (inclusive); already-applied events are skipped, so the
  last log is never claimed or refunded twice.
- Order transition first, then the event is marked processed, then the cursor
  advances. A crash between any two steps only causes redelivery, which is a no-op.
- A cursor saved for a different network (for example testnet vs mainnet) makes
  startup fail with `CursorMismatchError` instead of replaying the wrong chain.
- Tests use fixture events only (`test/chain-events.test.ts`); no live RPC.

## Order history freshness

`GET /api/orders/history` includes additive `freshness` metadata so clients
can tell whether an empty or short page reflects current data. `observedAt` is
the newest persisted `updated_at` for any order touching the requested
address (source or destination). It is computed across the whole address
scope, independent of `limit`, `cursor` or the `address`/`eth`/`stellar`
alias used in the request. Two covering indexes (`src_address, updated_at`
and `dst_address, updated_at`) keep the lookup off a full table scan.

```json
{
  "transactions": [],
  "pagination": { "limit": 50, "count": 0, "hasMore": false, "nextCursor": null },
  "freshness": {
    "state": "unknown",
    "observedAt": null,
    "referenceTime": 1700000000,
    "ageSeconds": null,
    "staleAfterSeconds": 300
  }
}
```

- `unknown` means the address scope has no persisted observation yet.
- `fresh` means `ageSeconds <= staleAfterSeconds`; otherwise `stale`.
- `ageSeconds` is clamped to `0` when the stored timestamp is ahead of the
  server clock (`referenceTime`).
- `staleAfterSeconds` defaults to `300` and can be set with the
  `historyStaleAfterSeconds` route option; `now` can be injected for tests.

## Offline reconciliation (#575)

The `reconcile` CLI compares a saved order export with a listener observation
export. It is read-only: it reads two local JSON files and never opens the
database or contacts a live Ethereum or Soroban RPC.

- Both files must be valid JSON, at most **1 MiB** (`1048576` bytes),
  and contain at most **5000** orders / observations.
- `network` must match before any reference is compared.
- References match only within the same chain (`ethereum`, or Stellar —
  `stellar` and `soroban` are treated as the same chain). A match uses any of
  `txHash`, `orderId` or `hashlock`.
- `--mode summary` (default) prints counts only. `--mode detail` also prints
  `unmatchedObservations`, `missingReferences` and `ambiguousDuplicates` in a
  deterministic order.

### Reproducible example

```bash
cd coordinator
cat > /tmp/orders.json <<'JSON'
{
  "version": 1,
  "network": "testnet",
  "orders": [{
    "publicId": "order-1",
    "hashlock": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "src": { "chain": "ethereum", "txHash": "0xsrc", "orderId": "1" },
    "dst": { "chain": "stellar", "txHash": "0xdst", "orderId": "5" }
  }]
}
JSON

cat > /tmp/observations.json <<'JSON'
{
  "version": 1,
  "network": "testnet",
  "observations": [{
    "chain": "ethereum",
    "kind": "lock",
    "txHash": "0xsrc",
    "blockNumber": 100,
    "orderId": "1",
    "hashlock": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }]
}
JSON

pnpm reconcile --mode detail --orders /tmp/orders.json --observations /tmp/observations.json
```

Expected output:

```json
{
  "network": { "orders": "testnet", "observations": "testnet" },
  "counts": {
    "orders": 1,
    "references": 2,
    "observations": 1,
    "matchedReferences": 1,
    "matchedObservations": 1,
    "unmatchedObservations": 0,
    "missingReferences": 1,
    "ambiguousDuplicates": 0
  },
  "status": "differences",
  "unmatchedObservations": [],
  "missingReferences": [
    {
      "publicId": "order-1",
      "network": "testnet",
      "chain": "stellar",
      "txHash": "0xdst",
      "orderId": "5",
      "hashlock": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "reason": "no_observation"
    }
  ],
  "ambiguousDuplicates": []
}
```

## Tests

```bash
pnpm test
```

The test suite covers the order service state transitions, secret
validation (rejects preimages that don't hash to the stored hashlock),
and the schema bootstrapping on SQLite.

### Testing with PostgreSQL

To test the coordinator against a PostgreSQL database:

```bash
# Start a Postgres container (requires Docker)
docker run -d \
  --name oversync-postgres \
  -e POSTGRES_DB=oversync \
  -e POSTGRES_PASSWORD=password \
  -p 5432:5432 \
  postgres:15

# Set DATABASE_URL and run the coordinator
DATABASE_URL=postgresql://postgres:password@localhost:5432/oversync pnpm dev

# In another terminal, test an order creation
curl -X POST http://localhost:3001/api/orders/announce \
  -H "Content-Type: application/json" \
  -d '{
    "direction": "eth_to_xlm",
    "hashlock": "0x0000000000000000000000000000000000000000000000000000000000000001",
    "srcChain": "ethereum",
    "srcAddress": "0x1111111111111111111111111111111111111111",
    "srcAsset": "native",
    "srcAmount": "1000000000000000000",
    "srcSafetyDeposit": "1000000000000000",
    "dstChain": "stellar",
    "dstAddress": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422",
    "dstAsset": "native",
    "dstAmount": "100000000"
  }'

# Cleanup
docker stop oversync-postgres && docker rm oversync-postgres
```

The schema migrations in `coordinator/migrations/` are applied automatically
on startup, making it easy to manage database versions.

## Demo Fixtures

For local development and investor walkthroughs, the coordinator can seed
non-sensitive demo orders across all HTLC lifecycle states. This makes the
UI presentable without requiring fresh testnet orders.

### Enabling fixture mode

```bash
COORDINATOR_DEMO_FIXTURES=true pnpm dev
```

Or set `COORDINATOR_DEMO_FIXTURES=true` in your `.env` file.

Fixture mode is **opt-in and disabled by default**. It never activates in
production unless explicitly configured. The env-var preprocessor rejects
accidental truthy strings — only `"true"`, `"1"`, `"yes"`, and `"on"`
(case-insensitive) enable it.

### What gets seeded

Six demo orders are created on startup with deterministic fake addresses
and a recognizable `demo-*` public ID prefix:

| publicId | status | direction | Shows in UI as |
|---|---|---|---|
| `demo-announced-001` | announced | eth→xlm | Created |
| `demo-src-locked-001` | src_locked | xlm→eth | Locked (source) |
| `demo-dst-locked-001` | dst_locked | eth→xlm | Locked (both sides) |
| `demo-completed-001` | completed | eth→xlm | Claimed |
| `demo-refunded-001` | refunded | xlm→eth | Refunded |
| `demo-expired-001` | expired | eth→xlm | Expired |

All fixture rows are flagged with `fixture = 1` in the database and are
returned by the existing order APIs (`GET /api/orders/:id`,
`GET /api/orders/history`, `GET /api/orders/snapshot`, etc.). Transition
events are recorded so the UI can display the state history.

Fixture data contains **no real secrets, preimages, or private keys**.

### Removing fixture data

Fixture orders can be removed in two ways:

**1. Delete the generated SQLite file (SQLite — local dev)**

```bash
rm -f ./oversync.db
```

The coordinator recreates the file and schema on the next startup.

**2. Use the remove-fixtures script (any database engine)**

```bash
pnpm fixtures:remove
```

This connects to your configured `DATABASE_URL` and deletes all rows where
`fixture = 1`, leaving real orders untouched. The script is idempotent —
running it when no fixtures exist is a safe no-op.

> **Note:** Setting `COORDINATOR_DEMO_FIXTURES=false` (or unsetting it)
> does **not** remove existing fixtures from the database. It only prevents
> new fixtures from being seeded on next startup. Use one of the removal
> methods above to clean up.

## Transaction history date filter

`GET /api/orders/history` accepts optional `from` and `to` query parameters as
non-negative integer Unix seconds. The range is half-open:
`created_at >= from` and `created_at < to`. The filter is applied before the
keyset cursor, so paging inside a range never leaks orders outside it.

- Both parameters are optional; omit one to leave that side open.
- `from > to` or a malformed bound returns `400 invalid_date_range`.
- The issued cursor is bound to the same `from`/`to` pair. Reusing a cursor
  with a different range (or no range) returns `400 invalid_cursor` with
  `reason: "filter_mismatch"`.

### Reproducible example

Suppose the coordinator holds three orders for `0x1111...1111` created at Unix
seconds `1700000000`, `1700000100`, and `1700000200`.

```bash
# Inclusive local-day bounds are translated by the frontend into UTC seconds:
# from = 1700000100 (inclusive), to = 1700000200 (exclusive).
curl "http://localhost:3001/api/orders/history?address=0x1111111111111111111111111111111111111111&from=1700000100&to=1700000200&limit=1"
```

Expected first response (only the order at `1700000100`; the row at
`1700000200` is excluded by the half-open upper bound):

```json
{
  "transactions": [{ "id": "order-b", "createdAt": 1700000100 }],
  "pagination": { "limit": 1, "count": 1, "hasMore": false, "nextCursor": null }
}
```

Reusing that request's cursor with different bounds:

```bash
curl "http://localhost:3001/api/orders/history?address=0x1111111111111111111111111111111111111111&from=1700000000&to=1700000100&cursor=<previous-nextCursor>"
```

Expected response:

```json
{
  "error": "invalid_cursor",
  "reason": "filter_mismatch",
  "message": "Cursor was issued for a different date range"
}
```
