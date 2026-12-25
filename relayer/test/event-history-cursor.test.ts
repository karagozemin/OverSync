import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventHistoryManager, encodeEventHistoryCursor } from "../src/event-history.js";
import { EventType, type EventMessage } from "../src/event-handlers.js";

const dirs: string[] = [];

function makeManager(indexingEnabled: boolean): EventHistoryManager {
  const dir = mkdtempSync(resolve(tmpdir(), "oversync-events-"));
  dirs.push(dir);
  return new EventHistoryManager({
    indexingEnabled,
    storageDirectory: dir,
    maxMemoryEvents: 100
  });
}

function event(eventId: string, timestamp: number, orderHash: string): EventMessage {
  return {
    eventId,
    eventType: EventType.OrderCreated,
    timestamp,
    data: {},
    metadata: { orderHash, chainId: 1 }
  };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

for (const indexingEnabled of [false, true]) {
  describe(`event history cursor pagination (indexing=${indexingEnabled})`, () => {
    it("handles equal timestamps, insertions, filter changes and an empty final page", () => {
      const history = makeManager(indexingEnabled);
      history.addEvent(event("b", 100, "a"));
      history.addEvent(event("a", 100, "a"));
      history.addEvent(event("c", 99, "a"));
      history.addEvent(event("z", 101, "b"));

      const firstQuery = {
        eventTypes: [EventType.OrderCreated],
        orderHashes: ["a"],
        chainIds: [1],
        limit: 2,
        cursorMode: true
      };
      const first = history.queryEvents(firstQuery);
      expect(first.events.map(e => e.eventId)).toEqual(["b", "a"]);
      expect(first.pagination.nextCursor).toBeTruthy();

      history.addEvent(event("d", 102, "a"));
      const second = history.queryEvents({
        ...firstQuery,
        cursor: first.pagination.nextCursor!
      });
      expect(second.events.map(e => e.eventId)).toEqual(["c"]);
      expect(second.pagination.hasMore).toBe(false);
      expect(second.pagination.nextCursor).toBeNull();

      const mismatch = history.queryEvents({
        ...firstQuery,
        orderHashes: ["b"],
        cursor: first.pagination.nextCursor!
      });
      expect(mismatch.cursorOutcome?.ok).toBe(false);

      const final = history.queryEvents({
        ...firstQuery,
        cursor: encodeEventHistoryCursor(98, "zz", firstQuery)
      });
      expect(final.events).toEqual([]);
      expect(final.pagination.hasMore).toBe(false);
    });
  });
}
