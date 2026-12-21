# @oversync/sdk

TypeScript SDK for the OverSync cross-chain bridge: Ethereum + Soroban HTLC
clients, secret utilities, and a shared order state machine.

## Transfer expiry calendar

`buildExpiryCalendar` derives future expiry milestones from **public** order
data and renders them as a deterministic iCalendar (`.ics`) document, so a
user can put claim/refund deadlines in their calendar app.

Milestones follow the existing refund-timeline rules
(`simulateRefundTimeline`):

- **Destination claim deadline** at the destination timelock expiry
  (claimable while `now <= destinationTimelock`).
- **Refund available** at the later of the two expiries,
  `max(sourceTimelock, destinationTimelock)`; the refund itself opens once
  both timelocks have expired (`now > sourceTimelock && now > destinationTimelock`).

Both milestones require both locks to have been observed, matching the
timeline's `waiting` state. Terminal orders (`completed`, `refunded`,
`failed`, or `terminal: true`) produce no events. Expired milestones are
excluded. Missing or invalid data never throws: the affected milestone is
skipped and an explicit diagnostic (with a stable `code`) is returned.

Only whitelisted public fields are read — extra properties such as secrets,
preimages, addresses, or amounts are ignored and never appear in the export.
Event UIDs are stable (`orderId + kind + timestamp`), duplicates are
de-duplicated, all timestamps are UTC regardless of timezone, calendar text
is escaped and folded at 75 octets, and `DTSTAMP` comes from
`generatedAtUnixSeconds` (defaulting to `nowUnixSeconds`), so repeated
exports of the same input are byte-identical.

### Example

```ts
import { buildExpiryCalendar } from "@oversync/sdk/state-machine";

const result = buildExpiryCalendar({
  orders: [
    {
      orderId: "order-1",
      direction: "eth_to_xlm",
      sourceTimelockUnixSeconds: 1_700_003_600,
      destinationTimelockUnixSeconds: 1_700_001_800,
      sourceLockObserved: true,
      destinationLockObserved: true,
      status: "dst_locked",
    },
  ],
  nowUnixSeconds: 1_700_000_000,
  generatedAtUnixSeconds: 1_700_000_000,
});

console.log(result.diagnostics); // []
console.log(result.calendar);
```

Expected output (`result.calendar`; line endings are CRLF and long lines are
folded with a leading space, per RFC 5545):

```ics
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//OverSync//SDK Expiry Calendar//EN
CALSCALE:GREGORIAN
X-WR-CALNAME:OverSync transfer expiry
BEGIN:VEVENT
UID:oversync-order-1-destination_claim_deadline-1700001800@oversync.sdk
DTSTAMP:20231114T221320Z
DTSTART:20231114T224320Z
SUMMARY:OverSync claim deadline — order order-1
DESCRIPTION:Public OverSync order order-1 (Ethereum to Stellar). Claim on
  Stellar before the destination timelock expiry at
  2023-11-14T22:43:20.000Z.
STATUS:CONFIRMED
TRANSP:TRANSPARENT
END:VEVENT
BEGIN:VEVENT
UID:oversync-order-1-refund_available-1700003600@oversync.sdk
DTSTAMP:20231114T221320Z
DTSTART:20231114T231320Z
SUMMARY:OverSync refund available after expiry — order order-1
DESCRIPTION:Public OverSync order order-1 (Ethereum to Stellar). Refund on
  Ethereum becomes available after both the source and destination
  timelocks have expired\; the later expiry is 2023-11-14T23:13:20.000Z
  (refundable once the current time is greater than both timelocks).
STATUS:CONFIRMED
TRANSP:TRANSPARENT
END:VEVENT
END:VCALENDAR
```

`result.events` contains the same two milestones in structured form
(`uid`, `orderId`, `direction`, `kind`, `atUnixSeconds`, `atUtc`, `summary`,
`description`), sorted by time, then order id, then kind.
