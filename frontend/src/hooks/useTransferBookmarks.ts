import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getBookmarks,
  loadStore,
  pinBookmark,
  saveStore,
  scopeKey,
  unpinBookmark,
  type BookmarkScope,
  type BookmarkStore,
  type PinResult,
  type StorageLike,
} from '../lib/transferBookmarks';

export interface TransferBookmarks {
  /** Pinned order ids for the current account and network, newest pin first. */
  ids: string[];
  isPinned: (id: string) => boolean;
  pin: (id: string) => PinResult;
  unpin: (id: string) => void;
  /** False when the browser refused storage: pins work for this session only. */
  persistent: boolean;
  /** Last pin that was refused (for example the list is full), else `null`. */
  notice: PinResult | null;
}

/**
 * Pinned transfers for the connected account on one network.
 *
 * The list shown is derived from the current scope on every render, so switching account (even
 * several times in a row) can never show another account's pins. Writes go through a functional
 * state update keyed by the scope the click happened in.
 */
export function useTransferBookmarks(
  scope: BookmarkScope,
  storage?: StorageLike | null
): TransferBookmarks {
  const key = scopeKey(scope);
  const [loaded] = useState(() => loadStore(storage));
  const [store, setStore] = useState<BookmarkStore>(loaded.store);
  const [persistent, setPersistent] = useState(loaded.persistent);
  const [notice, setNotice] = useState<PinResult | null>(null);
  const keyRef = useRef(key);
  keyRef.current = key;
  const storeRef = useRef(store);
  storeRef.current = store;
  const firstWrite = useRef(true);

  useEffect(() => {
    if (firstWrite.current) {
      firstWrite.current = false;
      return;
    }
    setPersistent(saveStore(store, storage));
  }, [store, storage]);

  // A refused pin message belongs to the account it was shown for.
  useEffect(() => {
    setNotice(null);
  }, [key]);

  const ids = useMemo(() => getBookmarks(store, key), [store, key]);

  const pin = useCallback((id: string): PinResult => {
    const outcome = pinBookmark(storeRef.current, keyRef.current, id);
    if (outcome.result === 'pinned') {
      storeRef.current = outcome.store;
      setStore(outcome.store);
      setNotice(null);
    } else if (outcome.result === 'full' || outcome.result === 'invalid_id') {
      setNotice(outcome.result);
    }
    return outcome.result;
  }, []);

  const unpin = useCallback((id: string) => {
    const next = unpinBookmark(storeRef.current, keyRef.current, id);
    if (next !== storeRef.current) {
      storeRef.current = next;
      setStore(next);
    }
    setNotice(null);
  }, []);

  const isPinned = useCallback((id: string) => ids.includes(id), [ids]);

  return { ids, isPinned, pin, unpin, persistent, notice };
}
