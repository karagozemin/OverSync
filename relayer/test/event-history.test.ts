import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventType, type EventMessage } from "../src/event-handlers.js";
import { EventHistoryManager } from "../src/event-history.js";

let dir: string;
const managers: EventHistoryManager[] = [];

function makeManager(config: Record<string, unknown> = {}): EventHistoryManager {
  const manager = new EventHistoryManager({
    storageDirectory: dir,
    maxMemoryEvents: 100,
    ...config
  });
  managers.push(manager);
  return manager;
}

function event(id: string, overrides: Partial<EventMessage> = {}): EventMessage {
  return {
    eventId: id,
    eventType: EventType.OrderCreated,
    timestamp: 1_700_000_000_000,
    data: {},
    metadata: { orderHash: `hash-${id}`, resolver: "resolver-1", chainId: 1 },
    ...overrides
  };
}

function ids(manager: EventHistoryManager, query: Parameters<EventHistoryManager["queryEvents"]>[0]) {
  return manager
    .queryEvents({ sortBy: "timestamp", sortOrder: "asc", limit: 100, ...query })
    .events.map((e) => e.eventId)
    .sort();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oversync-event-history-"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("event index reconciliation (#544)", () => {
  it("keeps indexes consistent when rotation persists the oldest events", () => {
    const manager = makeManager({ maxMemoryEvents: 4 });
    for (const id of ["a", "b", "c", "d", "e"]) manager.addEvent(event(id));

    // Adding the 5th event rotates the oldest half (a, b) to disk.
    const report = manager.checkIndexConsistency();
    expect(report.consistent).toBe(true);
    expect(report.retainedEvents).toBe(3);
    expect(ids(manager, { orderHashes: ["hash-a"] })).toEqual([]);
    expect(ids(manager, { orderHashes: ["hash-e"] })).toEqual(["e"]);
    expect(ids(manager, { eventTypes: [EventType.OrderCreated] })).toEqual(["c", "d", "e"]);
    // A filter matching nothing must not widen to the whole retained set.
    expect(ids(manager, { resolvers: ["nobody"] })).toEqual([]);
  });

  it("reports missing, stale, and duplicated entries with bounded ID samples", () => {
    const manager = makeManager();
    const a = event("a");
    const b = event("b");
    manager.addEvent(a);
    manager.addEvent(b);

    const index = (manager as unknown as { eventIndex: Record<string, Map<unknown, EventMessage[]>> })
      .eventIndex;
    // Missing: drop b from the order-hash index.
    index.byOrderHash.set("hash-b", []);
    // Stale: a ghost event that was never retained.
    index.byEventType.get(EventType.OrderCreated)!.push(event("ghost"));
    // Duplicated: second copy of a under its resolver.
    index.byResolver.get("resolver-1")!.push(a);

    const report = manager.checkIndexConsistency({ maxReportedIds: 1 });
    expect(report.consistent).toBe(false);
    expect(report.missing.count).toBe(1);
    expect(report.missing.eventIds).toEqual(["b"]);
    expect(report.stale.count).toBe(1);
    expect(report.stale.eventIds).toEqual(["ghost"]);
    expect(report.duplicated.count).toBe(1);
    expect(report.duplicated.eventIds).toEqual(["a"]);

    expect(() => manager.checkIndexConsistency({ maxReportedIds: 0 })).toThrow(RangeError);
  });

  it("rebuilds on explicit request, leaves persisted events unchanged, then no-ops", () => {
    const manager = makeManager({ maxMemoryEvents: 4 });
    const events = ["a", "b", "c", "d", "e"].map((id) => event(id));
    for (const e of events) manager.addEvent(e);
    const persistedBefore = readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), "utf8")]);

    // Controlled drift: lose c from one index, resurrect rotated-out a in another.
    const index = (manager as unknown as { eventIndex: Record<string, Map<unknown, EventMessage[]>> })
      .eventIndex;
    index.byOrderHash.set("hash-c", []);
    index.byResolver.get("resolver-1")!.push(events[0]);

    // Filtered queries disagree with the retained set before repair.
    expect(ids(manager, { orderHashes: ["hash-c"] })).toEqual([]);
    expect(manager.checkIndexConsistency().consistent).toBe(false);

    const result = manager.rebuildEventIndexes();
    expect(result.repaired).toBe(true);
    expect(result.after.consistent).toBe(true);
    expect(result.after.missing.count).toBe(0);
    expect(result.after.stale.count).toBe(0);
    expect(result.after.duplicated.count).toBe(0);

    // Indexed queries now match a direct (indexing-disabled) view of the
    // same retained set.
    const direct = makeManager({ indexingEnabled: false });
    for (const e of events.slice(2)) direct.addEvent(e);
    for (const query of [
      { orderHashes: ["hash-c"] },
      { resolvers: ["resolver-1"] },
      { chainIds: [1] },
      { eventTypes: [EventType.OrderCreated] },
      { timeRange: { start: 0, end: 1_800_000_000_000 } }
    ]) {
      expect(ids(manager, query)).toEqual(ids(direct, query));
    }
    expect(ids(manager, { orderHashes: ["hash-a"] })).toEqual([]);

    // Persisted files untouched by repair; repeated repair is a no-op.
    const persistedAfter = readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), "utf8")]);
    expect(persistedAfter).toEqual(persistedBefore);
    const again = manager.rebuildEventIndexes();
    expect(again.repaired).toBe(false);
    expect(again.after.consistent).toBe(true);
  });

  it("keeps indexing-disabled mode functional", () => {
    const manager = makeManager({ indexingEnabled: false, maxMemoryEvents: 2 });
    for (const id of ["a", "b", "c"]) manager.addEvent(event(id));

    const report = manager.checkIndexConsistency();
    expect(report.indexingEnabled).toBe(false);
    expect(report.consistent).toBe(true);
    expect(manager.rebuildEventIndexes().repaired).toBe(false);
    expect(ids(manager, { orderHashes: ["hash-c"] })).toEqual(["c"]);
    expect(ids(manager, { eventTypes: [EventType.OrderFilled] })).toEqual([]);
  });
});
