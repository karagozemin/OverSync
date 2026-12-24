/**
 * The one and only pagination codec for `GET /api/orders/history`.
 *
 * The coordinator mints and validates cursors. The frontend treats the value
 * as opaque and only ever echoes back what this module produced. That is the
 * whole point: if the history component and the query layer each decide what
 * "the next page" is, an off-by-one hides a fill or renders it twice.
 *
 * A cursor is a keyset, not an offset. It names the exact last row of the
 * previous page, so a row inserted between two requests can never shift the
 * window the way `OFFSET` does.
 */
import { isDirection, type Direction } from "../../persistence/orders-repo.js";

/** Version 2 added the snapshot boundary (`s`), direction filter (`d`) and date range (`f`, `t`). */
export const CURSOR_VERSION = 2;

/**
 * Version 1 predates them all, so every such cursor came from an unfiltered page
 * without a snapshot. It is still accepted, but only for an unfiltered request.
 */
const LEGACY_CURSOR_VERSION = 1;

/** `public_id` is 16 random bytes rendered as lowercase hex. */
const PUBLIC_ID = /^[0-9a-f]{32}$/;

const NETWORK = /^(testnet|mainnet)$/;

export interface HistoryCursor {
  /** Unix seconds of the last row on the previous page. */
  createdAt: number;
  /** `public_id` of that same row — the tiebreaker within `createdAt`. */
  publicId: string;
  /** The address this page of history belongs to. */
  user: string;
  /** The network this page of history belongs to. */
  network: string;
  /** Highest matching database order id visible on the initial page. */
  snapshotId?: number;
  /** The direction filter of this page of history; absent when unfiltered. */
  direction?: Direction;
  /** Inclusive lower bound (Unix seconds) of the filtered range, when set. */
  from?: number;
  /** Exclusive upper bound (Unix seconds) of the filtered range, when set. */
  to?: number;
}

/** The request a cursor is being checked against. */
export interface CursorScope {
  user: string;
  network: string;
  /** Absent when the request asks for both directions. */
  direction?: Direction;
  from?: number;
  to?: number;
}

export type CursorRejection =
  | "malformed"
  | "unsupported_version"
  | "user_mismatch"
  | "network_mismatch"
  | "direction_mismatch"
  | "filter_mismatch";

export type CursorValidation =
  | { ok: true; cursor: HistoryCursor }
  | { ok: false; reason: CursorRejection; message: string };

/** Addresses are compared case-insensitively (Stellar keys are uppercase). */
function normaliseUser(user: string): string {
  return user.trim().toLowerCase();
}

function normaliseNetwork(network: string): string {
  return network.trim().toLowerCase();
}

/**
 * Serialise a keyset into the opaque token handed to clients.
 *
 * `base64url` keeps the token URL-safe without percent-encoding, so the
 * frontend can drop it straight into a `URLSearchParams`.
 */
export function encodeHistoryCursor(cursor: HistoryCursor): string {
  // Version 2 as soon as there is anything a version 1 cursor cannot carry.
  const version =
    cursor.snapshotId === undefined &&
    cursor.direction === undefined &&
    cursor.from === undefined &&
    cursor.to === undefined
      ? LEGACY_CURSOR_VERSION
      : CURSOR_VERSION;
  const payload: Record<string, unknown> = {
    v: version,
    c: Math.trunc(cursor.createdAt),
    p: cursor.publicId.toLowerCase(),
    u: normaliseUser(cursor.user),
    n: normaliseNetwork(cursor.network),
    ...(cursor.snapshotId === undefined ? {} : { s: cursor.snapshotId }),
    // Always present in version 2, so "unfiltered" is stated rather than inferred.
    ...(version === CURSOR_VERSION ? { d: cursor.direction ?? null } : {})
  };
  if (cursor.from !== undefined) payload.f = Math.trunc(cursor.from);
  if (cursor.to !== undefined) payload.t = Math.trunc(cursor.to);
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Parse an opaque token back into a keyset, or `null` if it is not a cursor
 * this coordinator ever issued. Never throws.
 */
export function decodeHistoryCursor(raw: unknown): HistoryCursor | null {
  if (typeof raw !== "string" || raw.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;

  const { v, c, p, u, n, s, d, f, t } = parsed as Record<string, unknown>;
  if (v === LEGACY_CURSOR_VERSION) {
    // Version 1 never carried a snapshot or a filter; one that does was not issued here.
    if (s !== undefined || d !== undefined || f !== undefined || t !== undefined) return null;
  } else if (v !== CURSOR_VERSION || (d !== null && !isDirection(d))) {
    return null;
  }
  if (s !== undefined && (typeof s !== "number" || !Number.isSafeInteger(s) || s < 1)) return null;
  if (typeof c !== "number" || !Number.isInteger(c) || c < 0) return null;
  if (typeof p !== "string" || !PUBLIC_ID.test(p)) return null;
  if (typeof u !== "string" || u.length === 0) return null;
  if (typeof n !== "string" || !NETWORK.test(n)) return null;
  if (f !== undefined && (typeof f !== "number" || !Number.isInteger(f) || f < 0)) return null;
  if (t !== undefined && (typeof t !== "number" || !Number.isInteger(t) || t < 0)) return null;

  const cursor: HistoryCursor = {
    createdAt: c,
    publicId: p,
    user: u,
    network: n,
    ...(typeof s === "number" ? { snapshotId: s } : {}),
    ...(isDirection(d) ? { direction: d } : {})
  };
  if (f !== undefined) cursor.from = f;
  if (t !== undefined) cursor.to = t;
  return cursor;
}

/**
 * Decode a cursor *and* check it against the request it was sent with.
 *
 * A cursor is only meaningful to the user, network and direction filter it was
 * minted for. Replaying someone else's cursor would page through their orders,
 * replaying a testnet cursor against mainnet would silently skip a page, and
 * changing the direction midstream would skip every newer matching order.
 */
export function validateHistoryCursor(raw: unknown, scope: CursorScope): CursorValidation {
  const cursor = decodeHistoryCursor(raw);
  if (!cursor) {
    return {
      ok: false,
      reason: "malformed",
      message: "Cursor is not a valid pagination token"
    };
  }
  if (cursor.network !== normaliseNetwork(scope.network)) {
    return {
      ok: false,
      reason: "network_mismatch",
      message: "Cursor was issued for a different network"
    };
  }
  if (cursor.user !== normaliseUser(scope.user)) {
    return {
      ok: false,
      reason: "user_mismatch",
      message: "Cursor was issued for a different user"
    };
  }
  if (cursor.direction !== scope.direction) {
    return {
      ok: false,
      reason: "direction_mismatch",
      message: "Cursor was issued for a different direction filter"
    };
  }
  if (cursor.from !== scope.from || cursor.to !== scope.to) {
    return {
      ok: false,
      reason: "filter_mismatch",
      message: "Cursor was issued for a different date range"
    };
  }
  return { ok: true, cursor };
}

export function validateCursor(cursor: { offset: number; createdAt: number }): boolean {
  if (typeof cursor.offset !== "number" || typeof cursor.createdAt !== "number") return false;
  if (isNaN(cursor.offset) || isNaN(cursor.createdAt)) return false;
  if (cursor.offset < 0) return false;
  return true;
}