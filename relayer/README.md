# @oversync/relayer

Event relayer for OverSync. This package also includes a bounded replay tool
for event handler fixtures.

## Bounded event fixture replay

`replayEventFixtures(fixtures, options?)` replays a local JSON sequence of
public event fixtures through `FusionEventManager`. Each run creates fresh
in-memory dependencies:

- `OrdersService` is an isolated in-memory stub;
- `EventHistoryManager` runs with `persistenceEnabled: false` and `silent: true`;
- persistence methods such as `exportEvents` and `archiveOldEvents` throw
  `ReplayPersistenceBlockedError`;
- no network adapter is imported or called.

Every fixture must be an object with a non-empty `eventId`, a known `eventType`,
a finite non-negative `timestamp` and an object `data`. `metadata` is optional.
The default fixture cap is **500** (`DEFAULT_MAX_REPLAY_FIXTURES`); callers can
lower it with `maxFixtures`, and the hard ceiling is **5000**.

Input order is preserved:

- duplicate `eventId` values are skipped as `duplicate_event_id`;
- a timestamp earlier than the last accepted fixture is skipped as
  `out_of_order`;
- malformed fixtures are skipped and reported in both `skipped` and `errors`
  with their original input index.

### Reproducible example

Save this as `fixtures.json`:

```json
[
  {
    "eventId": "evt-1",
    "eventType": "order_created",
    "timestamp": 1700000000,
    "data": { "orderHash": "0xorder1", "amount": "100" },
    "metadata": { "orderHash": "0xorder1", "chainId": 1 }
  },
  {
    "eventId": "evt-1",
    "eventType": "order_created",
    "timestamp": 1700000001,
    "data": { "orderHash": "0xorder1" }
  },
  {
    "eventId": "evt-2",
    "eventType": "order_filled",
    "timestamp": 1700000002,
    "data": { "orderHash": "0xorder1", "fillAmount": "100" },
    "metadata": { "orderHash": "0xorder1" }
  }
]
```

Run it:

```bash
pnpm --filter @oversync/relayer replay:events fixtures.json
```

Expected output:

```json
{
  "ok": true,
  "totalFixtures": 3,
  "operations": [
    {
      "index": 0,
      "eventId": "evt-1",
      "eventType": "order_created",
      "action": "emit_event",
      "orderHash": "0xorder1"
    },
    {
      "index": 2,
      "eventId": "evt-2",
      "eventType": "order_filled",
      "action": "emit_event",
      "orderHash": "0xorder1"
    }
  ],
  "skipped": [
    {
      "index": 1,
      "eventId": "evt-1",
      "eventType": "order_created",
      "reason": "duplicate_event_id",
      "message": "Duplicate delivery of eventId \"evt-1\" skipped"
    }
  ],
  "errors": [],
  "counts": { "processed": 2, "skipped": 1, "errors": 0 },
  "historySize": 2
}
```

The CLI exits `0` when `ok` is `true` and `1` when there are indexed errors or
the fixture file cannot be read.
