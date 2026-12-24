import { describe, expect, it } from 'vitest';
import {
  BOOKMARKS_STORAGE_KEY,
  MAX_BOOKMARKS_PER_SCOPE,
  MAX_SCOPES,
  emptyStore,
  getBookmarks,
  isValidBookmarkId,
  loadStore,
  parseStore,
  pinBookmark,
  resolveBookmarks,
  saveStore,
  scopeKey,
  serializeStore,
  unpinBookmark,
  type BookmarkStore,
  type StorageLike,
} from './transferBookmarks';

const ETH_A = '0xAbCdEf0000000000000000000000000000000001';
const ETH_B = '0xAbCdEf0000000000000000000000000000000002';
const XLM_A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

function memoryStorage(initial: string | null = null) {
  let value = initial;
  const storage: StorageLike & { dump: () => string | null } = {
    getItem: () => value,
    setItem: (_key, next) => {
      value = next;
    },
    dump: () => value,
  };
  return storage;
}

function pinAll(store: BookmarkStore, key: string, ids: string[]): BookmarkStore {
  return ids.reduce((s, id) => pinBookmark(s, key, id).store, store);
}

describe('scopeKey', () => {
  it('is null with no account connected', () => {
    expect(scopeKey({ network: 'testnet' })).toBeNull();
    expect(scopeKey({ network: 'testnet', ethAddress: ' ', stellarAddress: '' })).toBeNull();
  });

  it('separates network and account, treating Ethereum addresses case-insensitively', () => {
    const base = scopeKey({ network: 'testnet', ethAddress: ETH_A })!;
    expect(scopeKey({ network: 'testnet', ethAddress: ETH_A.toLowerCase() })).toBe(base);
    expect(scopeKey({ network: 'mainnet', ethAddress: ETH_A })).not.toBe(base);
    expect(scopeKey({ network: 'testnet', ethAddress: ETH_B })).not.toBe(base);
    expect(scopeKey({ network: 'testnet', ethAddress: ETH_A, stellarAddress: XLM_A })).not.toBe(base);
  });

  it('keeps Stellar addresses case-sensitive', () => {
    expect(scopeKey({ network: 'testnet', stellarAddress: XLM_A })).not.toBe(
      scopeKey({ network: 'testnet', stellarAddress: XLM_A.toLowerCase() })
    );
  });
});

describe('pinBookmark / unpinBookmark', () => {
  const key = 'testnet|eth:a|xlm:';

  it('pins newest first and unpins', () => {
    const store = pinAll(emptyStore(), key, ['order_1', 'order_2', 'order_3']);
    expect(getBookmarks(store, key)).toEqual(['order_3', 'order_2', 'order_1']);
    expect(getBookmarks(unpinBookmark(store, key, 'order_2'), key)).toEqual(['order_3', 'order_1']);
  });

  it('a duplicate pin changes nothing and says so', () => {
    const once = pinBookmark(emptyStore(), key, 'order_1');
    expect(once.result).toBe('pinned');
    const twice = pinBookmark(once.store, key, 'order_1');
    expect(twice.result).toBe('already_pinned');
    expect(twice.store).toBe(once.store);
    expect(getBookmarks(twice.store, key)).toEqual(['order_1']);
  });

  it('unpinning something that is not pinned returns the same store', () => {
    const store = pinAll(emptyStore(), key, ['order_1']);
    expect(unpinBookmark(store, key, 'order_9')).toBe(store);
  });

  it('removes the scope when its last pin goes', () => {
    const store = unpinBookmark(pinAll(emptyStore(), key, ['order_1']), key, 'order_1');
    expect(store.scopes).toEqual({});
  });

  it('is bounded: the 26th pin is refused and the list is untouched', () => {
    const ids = Array.from({ length: MAX_BOOKMARKS_PER_SCOPE }, (_, i) => `order_${i}`);
    const full = pinAll(emptyStore(), key, ids);
    const refused = pinBookmark(full, key, 'order_extra');
    expect(refused.result).toBe('full');
    expect(refused.store).toBe(full);
    expect(getBookmarks(full, key)).toHaveLength(MAX_BOOKMARKS_PER_SCOPE);
  });

  it('refuses ids that are not plain public references', () => {
    for (const id of ['', ' ', 'a b', '../x', 'x'.repeat(129), '<script>', 'order\n1']) {
      expect(isValidBookmarkId(id)).toBe(false);
      expect(pinBookmark(emptyStore(), key, id).result).toBe('invalid_id');
    }
    expect(isValidBookmarkId('0x' + 'ab'.repeat(32))).toBe(true);
  });

  it('cannot pin without an account', () => {
    expect(pinBookmark(emptyStore(), null, 'order_1').result).toBe('no_account');
  });

  it('keeps accounts apart', () => {
    const a = scopeKey({ network: 'testnet', ethAddress: ETH_A })!;
    const b = scopeKey({ network: 'testnet', ethAddress: ETH_B })!;
    let store = pinAll(emptyStore(), a, ['order_1', 'order_2']);
    store = pinBookmark(store, b, 'order_3').store;
    expect(getBookmarks(store, a)).toEqual(['order_2', 'order_1']);
    expect(getBookmarks(store, b)).toEqual(['order_3']);
    store = unpinBookmark(store, a, 'order_3'); // not pinned under A: no effect on B
    expect(getBookmarks(store, b)).toEqual(['order_3']);
  });

  it('drops the least recently written scope past MAX_SCOPES', () => {
    let store = emptyStore();
    for (let i = 0; i <= MAX_SCOPES; i++) store = pinBookmark(store, `testnet|eth:${i}|xlm:`, 'order_1').store;
    expect(Object.keys(store.scopes)).toHaveLength(MAX_SCOPES);
    expect(getBookmarks(store, 'testnet|eth:0|xlm:')).toEqual([]);
    expect(getBookmarks(store, `testnet|eth:${MAX_SCOPES}|xlm:`)).toEqual(['order_1']);
  });
});

describe('storage round trip and reload', () => {
  const key = 'testnet|eth:a|xlm:';

  it('survives serialize -> parse', () => {
    const store = pinAll(emptyStore(), key, ['order_1', 'order_2']);
    expect(parseStore(serializeStore(store))).toEqual(store);
  });

  it('a reload reads back what was saved', () => {
    const storage = memoryStorage();
    expect(saveStore(pinAll(emptyStore(), key, ['order_1']), storage)).toBe(true);
    const reloaded = loadStore(storage);
    expect(reloaded.persistent).toBe(true);
    expect(getBookmarks(reloaded.store, key)).toEqual(['order_1']);
    expect(JSON.parse(storage.dump()!).version).toBe(1);
  });

  it('treats unreadable, foreign or wrong-version data as empty without throwing', () => {
    for (const raw of [null, '', 'not json', '[]', '"x"', '{}', '{"version":2,"scopes":{"k":["order_1"]}}', '{"version":1}', '{"version":1,"scopes":[]}']) {
      expect(parseStore(raw)).toEqual(emptyStore());
    }
  });

  it('keeps only valid, unique ids and caps what it reads', () => {
    const many = Array.from({ length: 40 }, (_, i) => `order_${i}`);
    const raw = JSON.stringify({
      version: 1,
      scopes: { good: ['order_1', 'order_1', 'bad id', 7, null, 'order_2'], many, notAList: 'order_1', empty: [] },
    });
    const store = parseStore(raw);
    expect(store.scopes.good).toEqual(['order_1', 'order_2']);
    expect(store.scopes.many).toHaveLength(MAX_BOOKMARKS_PER_SCOPE);
    expect('notAList' in store.scopes).toBe(false);
    expect('empty' in store.scopes).toBe(false);
  });

  it('reports unavailable storage instead of throwing', () => {
    const blocked: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(loadStore(blocked)).toEqual({ store: emptyStore(), persistent: false });
    expect(loadStore(null)).toEqual({ store: emptyStore(), persistent: false });
    expect(saveStore(emptyStore(), blocked)).toBe(false);
    expect(saveStore(emptyStore(), null)).toBe(false);
    expect(BOOKMARKS_STORAGE_KEY).toBe('oversync_transfer_bookmarks_v1');
  });
});

describe('resolveBookmarks', () => {
  const rows = [
    { id: 'order_1', status: 'completed' },
    { id: 'order_2', status: 'pending' },
    { id: 'order_3', status: 'cancelled' },
  ];

  it('resolves pins in pin order from every loaded row, whatever list filter is active', () => {
    // The caller passes the full loaded list, not the filtered one.
    const resolved = resolveBookmarks(['order_3', 'order_1'], rows);
    expect(resolved.map((r) => [r.id, r.row?.status])).toEqual([
      ['order_3', 'cancelled'],
      ['order_1', 'completed'],
    ]);
  });

  it('keeps a pin whose order was removed, as a null row, so it can be unpinned', () => {
    const resolved = resolveBookmarks(['order_9', 'order_2'], rows);
    expect(resolved[0]).toEqual({ id: 'order_9', row: null });
    expect(resolved[1].row?.status).toBe('pending');
  });

  it('uses the first row when an id appears twice', () => {
    const resolved = resolveBookmarks(['order_1'], [...rows, { id: 'order_1', status: 'failed' }]);
    expect(resolved[0].row?.status).toBe('completed');
  });
});
