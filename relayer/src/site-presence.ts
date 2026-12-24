/**
 * Tracks frontend "someone is on the site" pings so background pollers
 * can stay in deep sleep when the app has zero visitors and zero orders.
 *
 * The module stores only the last ping time — no visitor identifiers. Time
 * is injectable for tests, and `getSitePresenceSnapshot()` returns a
 * read-only view (issue #570).
 */

import type { SitePresenceSnapshot } from './types.js';

const DEFAULT_VISITOR_TTL_MS = 5 * 60_000;

let lastVisitorAt = 0;
let visitorTtlMs = DEFAULT_VISITOR_TTL_MS;
let clock: () => number = () => Date.now();

export function configureSitePresence(ttlMs: number, options?: { now?: () => number }): void {
  visitorTtlMs = ttlMs;
  if (options?.now) {
    clock = options.now;
  } else if (options && 'now' in options) {
    clock = () => Date.now();
  }
}

/** Called by GET/POST /api/wake when the frontend loads or refreshes presence. */
export function markVisitorPresent(): boolean {
  lastVisitorAt = clock();
  return true;
}

export function hasRecentVisitor(): boolean {
  return lastVisitorAt > 0 && clock() - lastVisitorAt < visitorTtlMs;
}

/** Read-only snapshot of site presence state. Contains no identifiers. */
export function getSitePresenceSnapshot(): SitePresenceSnapshot {
  const present = hasRecentVisitor();
  return {
    hasRecentVisitor: present,
    lastVisitorAtMs: lastVisitorAt,
    ttlMs: visitorTtlMs,
    visitorPresent: present,
  };
}

/** Reset presence state and clock to defaults (test helper). */
export function resetSitePresence(): void {
  lastVisitorAt = 0;
  visitorTtlMs = DEFAULT_VISITOR_TTL_MS;
  clock = () => Date.now();
}
