import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useTransferBookmarks } from './useTransferBookmarks';
import { MAX_BOOKMARKS_PER_SCOPE, type BookmarkScope, type StorageLike } from '../lib/transferBookmarks';

const ETH_A = '0xAbCdEf0000000000000000000000000000000001';
const ETH_B = '0xAbCdEf0000000000000000000000000000000002';
const A: BookmarkScope = { network: 'testnet', ethAddress: ETH_A };
const B: BookmarkScope = { network: 'testnet', ethAddress: ETH_B };

function memoryStorage(): StorageLike & { dump: () => string | null } {
  let value: string | null = null;
  return {
    getItem: () => value,
    setItem: (_k, v) => {
      value = v;
    },
    dump: () => value,
  };
}

describe('useTransferBookmarks', () => {
  it('keeps pins across a reload', () => {
    const storage = memoryStorage();
    const first = renderHook(() => useTransferBookmarks(A, storage));
    act(() => {
      first.result.current.pin('order_1');
      first.result.current.pin('order_2');
    });
    expect(first.result.current.ids).toEqual(['order_2', 'order_1']);
    first.unmount();

    const second = renderHook(() => useTransferBookmarks(A, storage));
    expect(second.result.current.ids).toEqual(['order_2', 'order_1']);
    expect(second.result.current.persistent).toBe(true);
  });

  it('ignores a duplicate pin', () => {
    const storage = memoryStorage();
    const { result } = renderHook(() => useTransferBookmarks(A, storage));
    let outcomes: string[] = [];
    act(() => {
      outcomes = [result.current.pin('order_1'), result.current.pin('order_1')];
    });
    expect(outcomes).toEqual(['pinned', 'already_pinned']);
    expect(result.current.ids).toEqual(['order_1']);
    expect(result.current.isPinned('order_1')).toBe(true);
  });

  it('shows only the current account, immediately, through rapid account switches', () => {
    const storage = memoryStorage();
    const { result, rerender } = renderHook(({ scope }) => useTransferBookmarks(scope, storage), {
      initialProps: { scope: A },
    });
    act(() => {
      result.current.pin('order_a');
    });
    rerender({ scope: B });
    expect(result.current.ids).toEqual([]);
    act(() => {
      result.current.pin('order_b');
    });

    const seen: string[][] = [];
    for (const scope of [A, B, A, B, A]) {
      rerender({ scope });
      seen.push(result.current.ids);
    }
    expect(seen).toEqual([['order_a'], ['order_b'], ['order_a'], ['order_b'], ['order_a']]);
  });

  it('saves each account separately', () => {
    const storage = memoryStorage();
    const { result, rerender } = renderHook(({ scope }) => useTransferBookmarks(scope, storage), {
      initialProps: { scope: A },
    });
    act(() => {
      result.current.pin('order_a');
    });
    rerender({ scope: B });
    act(() => {
      result.current.pin('order_b');
    });
    const saved = JSON.parse(storage.dump()!);
    expect(Object.values(saved.scopes)).toEqual([['order_a'], ['order_b']]);
  });

  it('unpins', () => {
    const storage = memoryStorage();
    const { result } = renderHook(() => useTransferBookmarks(A, storage));
    act(() => {
      result.current.pin('order_1');
    });
    act(() => {
      result.current.unpin('order_1');
    });
    expect(result.current.ids).toEqual([]);
    expect(JSON.parse(storage.dump()!).scopes).toEqual({});
  });

  it('cannot pin with no account connected', () => {
    const { result } = renderHook(() => useTransferBookmarks({ network: 'testnet' }, memoryStorage()));
    let outcome = '';
    act(() => {
      outcome = result.current.pin('order_1');
    });
    expect(outcome).toBe('no_account');
    expect(result.current.ids).toEqual([]);
  });

  it('refuses the pin past the bound, says why, and clears the message on another account', () => {
    const { result, rerender } = renderHook(({ scope }) => useTransferBookmarks(scope, memoryStorage()), {
      initialProps: { scope: A },
    });
    act(() => {
      for (let i = 0; i < MAX_BOOKMARKS_PER_SCOPE; i++) result.current.pin(`order_${i}`);
    });
    act(() => {
      result.current.pin('order_over');
    });
    expect(result.current.notice).toBe('full');
    expect(result.current.ids).toHaveLength(MAX_BOOKMARKS_PER_SCOPE);
    rerender({ scope: B });
    expect(result.current.notice).toBeNull();
  });

  it('works for the session when storage is unavailable, and says it is not saved', () => {
    const blocked: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
    };
    const { result } = renderHook(() => useTransferBookmarks(A, blocked));
    expect(result.current.persistent).toBe(false);
    act(() => {
      result.current.pin('order_1');
    });
    expect(result.current.ids).toEqual(['order_1']);
    expect(result.current.persistent).toBe(false);
  });

  it('reports a refused write (quota) after the pin still shows', () => {
    const quota: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const { result } = renderHook(() => useTransferBookmarks(A, quota));
    expect(result.current.persistent).toBe(true);
    act(() => {
      result.current.pin('order_1');
    });
    expect(result.current.ids).toEqual(['order_1']);
    expect(result.current.persistent).toBe(false);
  });
});
