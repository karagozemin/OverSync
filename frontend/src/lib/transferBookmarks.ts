/**
 * Account-scoped bookmarks for the transfer history.
 *
 * A bookmark is a public reference: the coordinator order id, nothing else. Details are always
 * resolved from the loaded history at render time, never stored, so a bookmark cannot carry stale
 * amounts or status. The stored value is a versioned, bounded list per account and network.
 * Everything here is pure except `loadStore` / `saveStore`, which take the storage as an argument.
 */

export const BOOKMARKS_STORAGE_KEY = 'oversync_transfer_bookmarks_v1';
export const BOOKMARKS_VERSION = 1;
/** Pins one account can hold on one network. */
export const MAX_BOOKMARKS_PER_SCOPE = 25;
/** Account scopes kept in storage; the least recently written one is dropped past this. */
export const MAX_SCOPES = 20;

export type BookmarkNetwork = 'testnet' | 'mainnet';

export interface BookmarkScope {
  network: BookmarkNetwork;
  ethAddress?: string;
  stellarAddress?: string;
}

/** `scopeKey` -> pinned order ids, newest pin first. */
export interface BookmarkStore {
  version: typeof BOOKMARKS_VERSION;
  scopes: Record<string, string[]>;
}

export type PinResult = 'pinned' | 'already_pinned' | 'full' | 'invalid_id' | 'no_account';

/** Order ids are opaque public references; anything outside this shape is never stored. */
const ORDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function isValidBookmarkId(id: unknown): id is string {
  return typeof id === 'string' && ORDER_ID_PATTERN.test(id);
}

export function emptyStore(): BookmarkStore {
  return { version: BOOKMARKS_VERSION, scopes: {} };
}

/**
 * One key per network and account. Ethereum addresses are case-insensitive and lowercased;
 * Stellar addresses are case-sensitive. Returns `null` with no account connected: nothing can
 * be pinned then, and nothing is shown.
 */
export function scopeKey(scope: BookmarkScope): string | null {
  const eth = scope.ethAddress?.trim().toLowerCase() ?? '';
  const stellar = scope.stellarAddress?.trim() ?? '';
  if (!eth && !stellar) return null;
  return `${scope.network}|eth:${eth}|xlm:${stellar}`;
}

/** Reads a stored value defensively: anything unexpected becomes an empty store, never a throw. */
export function parseStore(raw: string | null | undefined): BookmarkStore {
  if (!raw) return emptyStore();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyStore();
  }
  if (!parsed || typeof parsed !== 'object') return emptyStore();
  const record = parsed as Record<string, unknown>;
  if (record.version !== BOOKMARKS_VERSION) return emptyStore();
  const scopes = record.scopes;
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) return emptyStore();

  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(scopes as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const ids: string[] = [];
    for (const id of value) {
      if (isValidBookmarkId(id) && !ids.includes(id)) ids.push(id);
      if (ids.length >= MAX_BOOKMARKS_PER_SCOPE) break;
    }
    if (ids.length > 0) out[key] = ids;
  }
  const keys = Object.keys(out);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SCOPES))) delete out[key];
  return { version: BOOKMARKS_VERSION, scopes: out };
}

export function serializeStore(store: BookmarkStore): string {
  return JSON.stringify(store);
}

export function getBookmarks(store: BookmarkStore, key: string | null): string[] {
  if (key === null) return [];
  return store.scopes[key] ?? [];
}

/** Pins `id` in one scope. Pure: returns the next store and what happened. */
export function pinBookmark(
  store: BookmarkStore,
  key: string | null,
  id: string
): { store: BookmarkStore; result: PinResult } {
  if (key === null) return { store, result: 'no_account' };
  if (!isValidBookmarkId(id)) return { store, result: 'invalid_id' };
  const current = store.scopes[key] ?? [];
  if (current.includes(id)) return { store, result: 'already_pinned' };
  if (current.length >= MAX_BOOKMARKS_PER_SCOPE) return { store, result: 'full' };

  // Rewrite the scope last so insertion order doubles as "least recently written first".
  const scopes = { ...store.scopes };
  delete scopes[key];
  scopes[key] = [id, ...current];
  const keys = Object.keys(scopes);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_SCOPES))) delete scopes[stale];
  return { store: { version: BOOKMARKS_VERSION, scopes }, result: 'pinned' };
}

export function unpinBookmark(store: BookmarkStore, key: string | null, id: string): BookmarkStore {
  if (key === null) return store;
  const current = store.scopes[key];
  if (!current || !current.includes(id)) return store;
  const scopes = { ...store.scopes };
  const next = current.filter((existing) => existing !== id);
  if (next.length === 0) delete scopes[key];
  else scopes[key] = next;
  return { version: BOOKMARKS_VERSION, scopes };
}

export interface ResolvedBookmark<T> {
  id: string;
  /** The loaded row for this id, or `null` when it is not in the loaded history. */
  row: T | null;
}

/**
 * Resolves pinned ids against the loaded rows, in pin order and independent of any list filter.
 * An id with no loaded row (removed, or on a page that is not loaded) stays visible as `null`
 * so the user can unpin it.
 */
export function resolveBookmarks<T extends { id: string }>(
  ids: readonly string[],
  rows: readonly T[]
): ResolvedBookmark<T>[] {
  const byId = new Map<string, T>();
  for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
  return ids.map((id) => ({ id, row: byId.get(id) ?? null }));
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // reading `localStorage` can itself throw (blocked storage)
  }
}

/** `persistent` is false when the browser would not give us storage at all. */
export function loadStore(storage: StorageLike | null = defaultStorage()): {
  store: BookmarkStore;
  persistent: boolean;
} {
  if (!storage) return { store: emptyStore(), persistent: false };
  try {
    return { store: parseStore(storage.getItem(BOOKMARKS_STORAGE_KEY)), persistent: true };
  } catch {
    return { store: emptyStore(), persistent: false };
  }
}

/** Returns false when the write was refused (quota, blocked storage). Never throws. */
export function saveStore(store: BookmarkStore, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(BOOKMARKS_STORAGE_KEY, serializeStore(store));
    return true;
  } catch {
    return false;
  }
}
