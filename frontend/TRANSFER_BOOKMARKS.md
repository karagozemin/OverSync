# Pinned transfers

Pin a transfer in the history to keep it at the top of the list, whatever the filter or page.

- **Scoped to the account and network.** A pin belongs to the network (testnet or mainnet) and the
  connected Ethereum and Stellar addresses. Switching accounts shows only that account's pins,
  immediately, even through quick switches. Ethereum addresses are compared case-insensitively.
- **Only the order id is stored**, in `localStorage` under `oversync_transfer_bookmarks_v1` as
  `{ "version": 1, "scopes": { "<scope>": ["<order id>", ...] } }`. Amounts and status are read from
  the loaded history each time, so a pin never shows stale details. Ids must match
  `[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}`; anything else is not stored.
- **Bounded.** At most 25 pins per account and network (the 26th is refused with a message) and 20
  accounts in storage (the least recently written is dropped).
- **Pinning twice does nothing.** The result is `already_pinned` and the list is unchanged.
- **Pinned section ignores the list filter** and shows every pin that is in the loaded history.
  A pin whose order is not loaded (removed, or on a page not loaded) stays visible with an Unpin
  button.
- **Unreadable data is ignored**, not fatal. Wrong version, invalid JSON or invalid ids give an
  empty list. If the browser blocks `localStorage`, pins work for the session and the page says they
  will be lost on reload.
- **Keyboard.** Pin and Unpin are native buttons (`aria-pressed`, accessible name includes the
  shortened order id), reachable with Tab and activated with Enter or Space.

## Reproducible example

Save as `frontend/example.ts` and run it from the repository root with a TypeScript runner already
in the workspace, for example `pnpm --filter @oversync/relayer exec tsx ../frontend/example.ts`:

```ts
import {
  emptyStore, pinBookmark, unpinBookmark, getBookmarks, scopeKey, resolveBookmarks, parseStore, serializeStore,
} from './src/lib/transferBookmarks';

const alice = scopeKey({ network: 'testnet', ethAddress: '0xAbCdEf0000000000000000000000000000000001' });
const bob = scopeKey({ network: 'testnet', ethAddress: '0xAbCdEf0000000000000000000000000000000002' });

let store = emptyStore();
for (const id of ['order_1', 'order_2', 'order_2']) {
  const out = pinBookmark(store, alice, id);
  store = out.store;
  console.log(`alice pins ${id}:`, out.result);
}
store = pinBookmark(store, bob, 'order_3').store;
console.log('alice sees:', getBookmarks(store, alice));
console.log('bob sees:  ', getBookmarks(store, bob));

// After a reload: read back what was saved.
store = parseStore(serializeStore(store));
console.log('after reload, alice sees:', getBookmarks(store, alice));

// The loaded history no longer holds order_1 (removed, or on an unloaded page).
const loaded = [{ id: 'order_2', status: 'completed' }];
console.log('resolved:', JSON.stringify(resolveBookmarks(getBookmarks(store, alice), loaded)));

store = unpinBookmark(store, alice, 'order_1');
console.log('after unpinning the missing one:', getBookmarks(store, alice));
```

Expected output:

```
alice pins order_1: pinned
alice pins order_2: pinned
alice pins order_2: already_pinned
alice sees: [ 'order_2', 'order_1' ]
bob sees:   [ 'order_3' ]
after reload, alice sees: [ 'order_2', 'order_1' ]
resolved: [{"id":"order_2","row":{"id":"order_2","status":"completed"}},{"id":"order_1","row":null}]
after unpinning the missing one: [ 'order_2' ]
```

Tests:

```
pnpm --filter @oversync/frontend exec vitest run src/lib/transferBookmarks.test.ts src/hooks/useTransferBookmarks.test.tsx src/components/PinnedTransfers.test.tsx
```
