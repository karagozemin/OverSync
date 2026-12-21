import type { OrderStatus } from "../types/index.js";
import type { SimulatorDirection } from "./refund-timeline.js";

/**
 * Transfer-expiry calendar export (issue #571).
 *
 * Derives future, actionable milestones from *public* order data only and
 * renders them as a deterministic iCalendar (RFC 5545) document:
 *
 * - `destination_claim_deadline` at the destination timelock expiry. This
 *   mirrors {@link simulateRefundTimeline}: an order is claimable while the
 *   destination timelock has not expired (`now <= destinationTimelock`).
 * - `refund_available` at the later of the two timelock expiries,
 *   `max(sourceTimelock, destinationTimelock)`. The existing timeline only
 *   reports `refundable` once *both* timelocks have expired
 *   (`now > sourceTimelock && now > destinationTimelock`), so the event is
 *   placed at that later expiry instant and its description states that the
 *   refund opens strictly after it.
 *
 * Both milestones require both locks to have been observed, matching the
 * existing timeline, which reports `waiting` until then.
 *
 * Privacy: only the whitelisted fields on {@link ExpiryCalendarOrderInput}
 * are read. Any extra properties a caller passes at runtime (secrets,
 * preimages, addresses, amounts, ...) are ignored and never copied into the
 * events, diagnostics, or calendar text.
 *
 * Determinism: event UIDs are stable (`orderId + kind + timestamp`), events
 * and diagnostics are sorted with locale-independent comparisons, duplicate
 * milestones are de-duplicated, and `DTSTAMP` comes from
 * `generatedAtUnixSeconds` (defaulting to `nowUnixSeconds`). Re-exporting
 * the same input therefore produces byte-identical output, in any timezone:
 * every timestamp is formatted in UTC.
 *
 * Missing or invalid data never throws. The affected milestone (or order)
 * is skipped and an explicit diagnostic is returned instead.
 */

export type ExpiryMilestoneKind = "destination_claim_deadline" | "refund_available";

export interface ExpiryCalendarOrderInput {
  /** Public order identifier. Required; empty/missing skips the order. */
  orderId: string;
  direction?: SimulatorDirection | null;
  /** Absolute source timelock expiry, unix seconds. */
  sourceTimelockUnixSeconds?: number | null;
  /** Absolute destination timelock expiry, unix seconds. */
  destinationTimelockUnixSeconds?: number | null;
  sourceLockObserved?: boolean | null;
  destinationLockObserved?: boolean | null;
  /**
   * Order status, when known. Terminal statuses (`completed`, `refunded`,
   * `failed` — the same set `isTerminal` reports) produce no events. Note
   * `expired` is not terminal: it can still move to `refunded`.
   */
  status?: OrderStatus | null;
  /** Explicit terminal flag; `true` produces no events regardless of status. */
  terminal?: boolean | null;
  /** Optional public, human-readable label shown in the event summary. */
  label?: string | null;
}

export interface ExpiryCalendarInput {
  orders: readonly ExpiryCalendarOrderInput[];
  /** Reference "now", unix seconds. Defaults to the current time. */
  nowUnixSeconds?: number;
  /**
   * Timestamp written as `DTSTAMP`, unix seconds. Defaults to
   * `nowUnixSeconds`; supply it (or `nowUnixSeconds`) for byte-identical
   * repeated exports.
   */
  generatedAtUnixSeconds?: number;
}

export interface ExpiryCalendarEvent {
  /** Stable UID: encoded orderId + milestone kind + timestamp. */
  uid: string;
  orderId: string;
  direction: SimulatorDirection;
  kind: ExpiryMilestoneKind;
  /** Milestone instant, unix seconds. */
  atUnixSeconds: number;
  /** Milestone instant as an ISO-8601 UTC string. */
  atUtc: string;
  summary: string;
  description: string;
}

export type ExpiryCalendarDiagnosticCode =
  | "invalid_orders"
  | "missing_order_id"
  | "missing_direction"
  | "invalid_direction"
  | "invalid_status"
  | "invalid_terminal"
  | "terminal_order"
  | "invalid_label"
  | "missing_source_timelock"
  | "invalid_source_timelock"
  | "missing_destination_timelock"
  | "invalid_destination_timelock"
  | "missing_source_lock_observed"
  | "source_lock_not_observed"
  | "missing_destination_lock_observed"
  | "destination_lock_not_observed"
  | "milestone_expired"
  | "duplicate_event"
  | "invalid_now"
  | "invalid_generated_at";

export interface ExpiryCalendarDiagnostic {
  code: ExpiryCalendarDiagnosticCode;
  /** Public order id the diagnostic belongs to, or null if not order-scoped. */
  orderId: string | null;
  /** Milestone the diagnostic refers to, when milestone-scoped. */
  kind: ExpiryMilestoneKind | null;
  message: string;
}

export interface ExpiryCalendarResult {
  /** Complete iCalendar document, CRLF line endings, folded at 75 octets. */
  calendar: string;
  /** De-duplicated milestones, sorted by time, then orderId, then kind. */
  events: ExpiryCalendarEvent[];
  /** De-duplicated diagnostics, deterministically sorted. */
  diagnostics: ExpiryCalendarDiagnostic[];
}

/** Largest unix-second value formattable as a 4-digit-year UTC timestamp. */
const MAX_UNIX_SECONDS = 253_402_300_799; // 9999-12-31T23:59:59Z

const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  "announced",
  "src_locked",
  "dst_locked",
  "secret_revealed",
  "completed",
  "refunded",
  "failed",
  "expired",
]);

/** Mirrors `isTerminal` in ./index.js (kept local to avoid an import cycle). */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "refunded", "failed"]);

const DIRECTION_LABELS: Record<
  SimulatorDirection,
  { route: string; source: string; destination: string }
> = {
  eth_to_xlm: { route: "Ethereum to Stellar", source: "Ethereum", destination: "Stellar" },
  xlm_to_eth: { route: "Stellar to Ethereum", source: "Stellar", destination: "Ethereum" },
};

function isValidUnixSeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_UNIX_SECONDS
  );
}

/** Locale-independent string comparison, so sorting is identical everywhere. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** `YYYYMMDDTHHMMSSZ` in UTC, regardless of the process timezone. */
function formatUtcBasic(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1, 2)}${pad(date.getUTCDate(), 2)}` +
    `T${pad(date.getUTCHours(), 2)}${pad(date.getUTCMinutes(), 2)}${pad(date.getUTCSeconds(), 2)}Z`
  );
}

function formatUtcIso(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

/** RFC 5545 TEXT escaping: backslash, semicolon, comma, and newlines. */
function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n")
    // Remaining control characters (including tab) would break content
    // lines; render them as spaces instead of emitting them raw.
    .replace(/[\u0000-\u001f\u007f]/g, " ");
}

function utf8ByteLength(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** Percent-encode everything outside the unreserved set, UTF-8 based. */
function encodeUidComponent(value: string): string {
  const encoder = new TextEncoder();
  let out = "";
  for (const byte of encoder.encode(value)) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9._~-]/.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function eventUid(orderId: string, kind: ExpiryMilestoneKind, atUnixSeconds: number): string {
  return `oversync-${encodeUidComponent(orderId)}-${kind}-${atUnixSeconds}@oversync.sdk`;
}

/**
 * Fold a content line to at most 75 octets per physical line (RFC 5545
 * §3.1): continuation lines start with a single space, multi-byte
 * characters are never split, and breaks prefer the last space that fits
 * (the space itself starts the next segment, so unfolding — removing each
 * CRLF + single space — restores the original line exactly).
 */
function foldLine(line: string): string {
  const chars = [...line];
  const physical: string[] = [];
  let start = 0;
  let limit = 75;
  while (start < chars.length) {
    let end = start;
    let bytes = 0;
    while (end < chars.length) {
      const charBytes = utf8ByteLength(chars[end].codePointAt(0) ?? 0);
      if (bytes + charBytes > limit) break;
      bytes += charBytes;
      end += 1;
    }
    if (end >= chars.length) {
      physical.push(chars.slice(start).join(""));
      break;
    }
    const segment = chars.slice(start, end).join("");
    const lastSpace = segment.lastIndexOf(" ");
    if (lastSpace >= 20) {
      physical.push(segment.slice(0, lastSpace));
      start += [...segment.slice(0, lastSpace)].length;
    } else {
      physical.push(segment);
      start = end;
    }
    limit = 74; // continuation lines spend one octet on the leading space
  }
  return physical.join("\r\n ");
}

function renderCalendar(events: ExpiryCalendarEvent[], generatedAtUnixSeconds: number): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//OverSync//SDK Expiry Calendar//EN",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:OverSync transfer expiry",
  ];
  for (const event of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${escapeText(event.uid)}`,
      `DTSTAMP:${formatUtcBasic(generatedAtUnixSeconds)}`,
      `DTSTART:${formatUtcBasic(event.atUnixSeconds)}`,
      `SUMMARY:${escapeText(event.summary)}`,
      `DESCRIPTION:${escapeText(event.description)}`,
      "STATUS:CONFIRMED",
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}

type DiagnosticSink = (
  code: ExpiryCalendarDiagnosticCode,
  orderId: string | null,
  kind: ExpiryMilestoneKind | null,
  message: string,
) => void;

function readTimelock(
  value: number | null | undefined,
  side: "source" | "destination",
  orderId: string,
  diagnose: DiagnosticSink,
): number | null {
  if (value === undefined || value === null) {
    diagnose(
      side === "source" ? "missing_source_timelock" : "missing_destination_timelock",
      orderId,
      null,
      `Order ${orderId}: ${side} timelock is missing, so milestones depending on it were skipped.`,
    );
    return null;
  }
  if (!isValidUnixSeconds(value)) {
    diagnose(
      side === "source" ? "invalid_source_timelock" : "invalid_destination_timelock",
      orderId,
      null,
      `Order ${orderId}: ${side} timelock is not a valid unix-seconds timestamp, so milestones depending on it were skipped.`,
    );
    return null;
  }
  return value;
}

function readLockObserved(
  value: boolean | null | undefined,
  side: "source" | "destination",
  orderId: string,
  diagnose: DiagnosticSink,
): boolean {
  if (value === undefined || value === null) {
    diagnose(
      side === "source"
        ? "missing_source_lock_observed"
        : "missing_destination_lock_observed",
      orderId,
      null,
      `Order ${orderId}: whether the ${side} lock was observed is missing, so no milestones were derived.`,
    );
    return false;
  }
  if (value !== true) {
    diagnose(
      side === "source" ? "source_lock_not_observed" : "destination_lock_not_observed",
      orderId,
      null,
      `Order ${orderId}: the ${side} lock has not been observed, so no milestones were derived.`,
    );
    return false;
  }
  return true;
}

function makeEvent(
  order: ExpiryCalendarOrderInput,
  direction: SimulatorDirection,
  kind: ExpiryMilestoneKind,
  atUnixSeconds: number,
  label: string | null,
): ExpiryCalendarEvent {
  const labels = DIRECTION_LABELS[direction];
  const subject = label ? `${label} (order ${order.orderId})` : `order ${order.orderId}`;
  const atUtc = formatUtcIso(atUnixSeconds);
  const summary =
    kind === "destination_claim_deadline"
      ? `OverSync claim deadline — ${subject}`
      : `OverSync refund available after expiry — ${subject}`;
  const description =
    kind === "destination_claim_deadline"
      ? `Public OverSync order ${order.orderId} (${labels.route}). ` +
        `Claim on ${labels.destination} before the destination timelock expiry at ${atUtc}.`
      : `Public OverSync order ${order.orderId} (${labels.route}). ` +
        `Refund on ${labels.source} becomes available after both the source and destination ` +
        `timelocks have expired; the later expiry is ${atUtc} ` +
        `(refundable once the current time is greater than both timelocks).`;
  return {
    uid: eventUid(order.orderId, kind, atUnixSeconds),
    orderId: order.orderId,
    direction,
    kind,
    atUnixSeconds,
    atUtc,
    summary,
    description,
  };
}

export function buildExpiryCalendar(input: ExpiryCalendarInput): ExpiryCalendarResult {
  const diagnostics: ExpiryCalendarDiagnostic[] = [];
  const diagnose: DiagnosticSink = (code, orderId, kind, message) => {
    diagnostics.push({ code, orderId, kind, message });
  };
  const finish = (
    events: ExpiryCalendarEvent[],
    generatedAtUnixSeconds: number,
  ): ExpiryCalendarResult => {
    const uniqueDiagnostics = [
      ...new Map(diagnostics.map((d) => [JSON.stringify(d), d])).values(),
    ].sort(
      (a, b) =>
        compareStrings(a.orderId ?? "", b.orderId ?? "") ||
        compareStrings(a.code, b.code) ||
        compareStrings(a.kind ?? "", b.kind ?? "") ||
        compareStrings(a.message, b.message),
    );
    return {
      calendar: renderCalendar(events, generatedAtUnixSeconds),
      events,
      diagnostics: uniqueDiagnostics,
    };
  };

  const nowProvided = input?.nowUnixSeconds !== undefined;
  const now = nowProvided ? input.nowUnixSeconds : Math.floor(Date.now() / 1000);
  const generatedProvided = input?.generatedAtUnixSeconds !== undefined;
  let generatedAt = generatedProvided ? input.generatedAtUnixSeconds : now;
  if (generatedProvided && !isValidUnixSeconds(generatedAt)) {
    diagnose(
      "invalid_generated_at",
      null,
      null,
      "generatedAtUnixSeconds is not a valid unix-seconds timestamp; DTSTAMP fell back to nowUnixSeconds.",
    );
    generatedAt = now;
  }
  if (!isValidUnixSeconds(now)) {
    diagnose(
      "invalid_now",
      null,
      null,
      "nowUnixSeconds is not a valid unix-seconds timestamp, so no milestones were derived.",
    );
    return finish([], isValidUnixSeconds(generatedAt) ? generatedAt : 0);
  }
  if (!isValidUnixSeconds(generatedAt)) generatedAt = now;

  if (!input || !Array.isArray(input.orders)) {
    diagnose("invalid_orders", null, null, "orders must be an array of public order data.");
    return finish([], generatedAt);
  }

  const eventsByUid = new Map<string, ExpiryCalendarEvent>();
  const addEvent = (event: ExpiryCalendarEvent): void => {
    const existing = eventsByUid.get(event.uid);
    if (!existing) {
      eventsByUid.set(event.uid, event);
      return;
    }
    diagnose(
      "duplicate_event",
      event.orderId,
      event.kind,
      `Order ${event.orderId}: duplicate ${event.kind} milestone at ${event.atUtc} was de-duplicated.`,
    );
    // Conflicting duplicates (same UID, different label/direction) resolve
    // to the lexicographically smallest rendering, so the export does not
    // depend on input order.
    const key = (e: ExpiryCalendarEvent) =>
      JSON.stringify([e.direction, e.summary, e.description]);
    if (compareStrings(key(event), key(existing)) < 0) eventsByUid.set(event.uid, event);
  };

  for (const order of input.orders) {
    if (!order || typeof order.orderId !== "string" || order.orderId.trim() === "") {
      diagnose(
        "missing_order_id",
        null,
        null,
        "An order without a public orderId was skipped.",
      );
      continue;
    }
    const orderId = order.orderId;

    if (order.status !== undefined && order.status !== null && !KNOWN_STATUSES.has(order.status)) {
      diagnose(
        "invalid_status",
        orderId,
        null,
        `Order ${orderId}: status is not a known order status, so no milestones were derived.`,
      );
      continue;
    }
    if (
      order.terminal !== undefined &&
      order.terminal !== null &&
      typeof order.terminal !== "boolean"
    ) {
      diagnose(
        "invalid_terminal",
        orderId,
        null,
        `Order ${orderId}: terminal flag is not a boolean, so no milestones were derived.`,
      );
      continue;
    }
    if (order.terminal === true || (order.status != null && TERMINAL_STATUSES.has(order.status))) {
      diagnose(
        "terminal_order",
        orderId,
        null,
        `Order ${orderId}: order is terminal, so no expiry milestones were derived.`,
      );
      continue;
    }

    if (order.direction === undefined || order.direction === null) {
      diagnose(
        "missing_direction",
        orderId,
        null,
        `Order ${orderId}: direction is missing, so no milestones were derived.`,
      );
      continue;
    }
    if (order.direction !== "eth_to_xlm" && order.direction !== "xlm_to_eth") {
      diagnose(
        "invalid_direction",
        orderId,
        null,
        `Order ${orderId}: direction is not eth_to_xlm or xlm_to_eth, so no milestones were derived.`,
      );
      continue;
    }
    const direction = order.direction;

    let label: string | null = null;
    if (order.label !== undefined && order.label !== null) {
      if (typeof order.label === "string" && order.label.trim() !== "") {
        label = order.label;
      } else if (typeof order.label !== "string") {
        diagnose(
          "invalid_label",
          orderId,
          null,
          `Order ${orderId}: label is not a string and was ignored.`,
        );
      }
    }

    const sourceLockObserved = readLockObserved(
      order.sourceLockObserved,
      "source",
      orderId,
      diagnose,
    );
    const destinationLockObserved = readLockObserved(
      order.destinationLockObserved,
      "destination",
      orderId,
      diagnose,
    );
    const sourceTimelock = readTimelock(
      order.sourceTimelockUnixSeconds,
      "source",
      orderId,
      diagnose,
    );
    const destinationTimelock = readTimelock(
      order.destinationTimelockUnixSeconds,
      "destination",
      orderId,
      diagnose,
    );

    // The existing timeline stays in "waiting" until both locks are
    // observed, so neither milestone is derived before then.
    if (!sourceLockObserved || !destinationLockObserved) continue;

    if (destinationTimelock !== null) {
      if (destinationTimelock >= now) {
        addEvent(
          makeEvent(order, direction, "destination_claim_deadline", destinationTimelock, label),
        );
      } else {
        diagnose(
          "milestone_expired",
          orderId,
          "destination_claim_deadline",
          `Order ${orderId}: destination claim deadline ${formatUtcIso(destinationTimelock)} has already passed and was excluded.`,
        );
      }
    }

    if (sourceTimelock !== null && destinationTimelock !== null) {
      const refundAt = Math.max(sourceTimelock, destinationTimelock);
      if (refundAt >= now) {
        addEvent(makeEvent(order, direction, "refund_available", refundAt, label));
      } else {
        diagnose(
          "milestone_expired",
          orderId,
          "refund_available",
          `Order ${orderId}: refund became available after ${formatUtcIso(refundAt)}, which has already passed, so the milestone was excluded.`,
        );
      }
    }
  }

  const events = [...eventsByUid.values()].sort(
    (a, b) =>
      a.atUnixSeconds - b.atUnixSeconds ||
      compareStrings(a.orderId, b.orderId) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.uid, b.uid),
  );
  return finish(events, generatedAt);
}
