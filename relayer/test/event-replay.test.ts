import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    mkdirSync: vi.fn(actual.mkdirSync)
  };
});
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventType } from "../src/event-handlers.js";
import {
  DEFAULT_MAX_REPLAY_FIXTURES,
  ReplayInputError,
  ReplayPersistenceBlockedError,
  createReplayDependencies,
  replayEventFixtures
} from "../src/event-replay.js";
import { EventHistoryManager } from "../src/event-history.js";

const T = 1_700_000_000;

function fixture(over: Record<string, unknown> = {}) {
  return {
    eventId: "evt-1",
    eventType: EventType.OrderCreated,
    timestamp: T,
    data: { orderHash: "0xorder1", amount: "100" },
    metadata: { orderHash: "0xorder1", chainId: 1 },
    ...over
  };
}

const cleanupDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("replayEventFixtures", () => {
  it("emits valid fixtures in stable input order and keeps history in memory", () => {
    const result = replayEventFixtures([
      fixture({ eventId: "evt-1", timestamp: T }),
      fixture({
        eventId: "evt-2",
        eventType: EventType.OrderFilled,
        timestamp: T + 5,
        metadata: { orderHash: "0xorder1" }
      }),
      fixture({
        eventId: "evt-3",
        eventType: EventType.SecretShared,
        timestamp: T + 5
      })
    ]);

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.operations).toEqual([
      {
        index: 0,
        eventId: "evt-1",
        eventType: EventType.OrderCreated,
        action: "emit_event",
        orderHash: "0xorder1"
      },
      {
        index: 1,
        eventId: "evt-2",
        eventType: EventType.OrderFilled,
        action: "emit_event",
        orderHash: "0xorder1"
      },
      {
        index: 2,
        eventId: "evt-3",
        eventType: EventType.SecretShared,
        action: "emit_event",
        orderHash: "0xorder1"
      }
    ]);
    expect(result.counts).toEqual({ processed: 3, skipped: 0, errors: 0 });
    expect(result.historySize).toBe(3);
  });

  it("handles reordered events by skipping the backwards fixture with its index", () => {
    const result = replayEventFixtures([
      fixture({ eventId: "evt-1", timestamp: T + 10 }),
      fixture({ eventId: "evt-2", timestamp: T + 20 }),
      fixture({ eventId: "evt-3", timestamp: T + 15 })
    ]);

    expect(result.ok).toBe(true);
    expect(result.operations.map((op) => op.eventId)).toEqual(["evt-1", "evt-2"]);
    expect(result.skipped).toEqual([
      {
        index: 2,
        eventId: "evt-3",
        eventType: EventType.OrderCreated,
        reason: "out_of_order",
        message: `Timestamp ${T + 15} is earlier than the last accepted timestamp ${T + 20}`
      }
    ]);
    expect(result.errors).toEqual([]);
    expect(result.historySize).toBe(2);
  });

  it("skips duplicate delivery exactly once and does not emit it twice", () => {
    const result = replayEventFixtures([
      fixture({ eventId: "evt-1", timestamp: T }),
      fixture({ eventId: "evt-1", timestamp: T + 1 }),
      fixture({ eventId: "evt-2", timestamp: T + 2 })
    ]);

    expect(result.ok).toBe(true);
    expect(result.operations.map((op) => op.eventId)).toEqual(["evt-1", "evt-2"]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({
      index: 1,
      eventId: "evt-1",
      reason: "duplicate_event_id"
    });
    expect(result.historySize).toBe(2);
  });

  it("reports malformed fixtures with indexed errors and continues", () => {
    const result = replayEventFixtures([
      fixture({ eventId: "good-1", timestamp: T }),
      null,
      fixture({ eventId: "no-type", eventType: "not_an_event", timestamp: T + 1 }),
      fixture({ eventId: "bad-time", timestamp: Number.NaN }),
      fixture({ eventId: "bad-data", data: "oops", timestamp: T + 2 }),
      fixture({ eventId: "bad-meta", metadata: { chainId: "one" }, timestamp: T + 3 }),
      fixture({ eventId: "good-2", eventType: EventType.OrderCancelled, timestamp: T + 4 })
    ]);

    expect(result.ok).toBe(false);
    expect(result.operations.map((op) => op.eventId)).toEqual(["good-1", "good-2"]);
    expect(result.errors.map((error) => [error.index, error.code])).toEqual([
      [1, "malformed_fixture"],
      [2, "unknown_event_type"],
      [3, "invalid_timestamp"],
      [4, "invalid_data"],
      [5, "invalid_metadata"]
    ]);
    expect(result.skipped.map((entry) => entry.index)).toEqual([1, 2, 3, 4, 5]);
    expect(result.counts).toEqual({ processed: 2, skipped: 5, errors: 5 });
    expect(result.historySize).toBe(2);
  });

  it("caps fixture size and validates options", () => {
    const fixtures = Array.from({ length: DEFAULT_MAX_REPLAY_FIXTURES + 1 }, (_, i) =>
      fixture({ eventId: `evt-${i}`, timestamp: T + i })
    );

    expect(() => replayEventFixtures(fixtures)).toThrowError(
      /at most 500 fixtures/i
    );
    try {
      replayEventFixtures(fixtures);
    } catch (error) {
      expect(error).toBeInstanceOf(ReplayInputError);
      expect((error as ReplayInputError).code).toBe("fixture_limit_exceeded");
    }

    expect(() => replayEventFixtures("not an array")).toThrowError(
      /must be an array/i
    );
    expect(() => replayEventFixtures([], { maxFixtures: 0 })).toThrowError(
      /maxFixtures must be an integer/i
    );
    expect(() => replayEventFixtures([], { maxFixtures: 5001 })).toThrowError(
      /maxFixtures must be an integer/i
    );
    expect(replayEventFixtures([], { maxFixtures: 1 })).toMatchObject({
      ok: true,
      totalFixtures: 0,
      operations: [],
      skipped: [],
      errors: []
    });
  });

  it("injects isolated in-memory dependencies and performs zero external writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-isolation-"));
    cleanupDirs.push(dir);
    const fixtureFile = join(dir, "fixtures.json");
    const fixtures = [
      fixture({ eventId: "evt-1", timestamp: T }),
      fixture({ eventId: "evt-1", timestamp: T + 1 })
    ];
    // Write the input fixture file before installing write spies.
    fs.writeFileSync(fixtureFile, JSON.stringify(fixtures), "utf8");
    const baseline = readFileSync(fixtureFile, "utf8");

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("network must not be used in replay"));
    vi.mocked(fs.writeFileSync).mockClear();
    vi.mocked(fs.mkdirSync).mockClear();

    const result = replayEventFixtures(fixtures);

    expect(result.ok).toBe(true);
    expect(result.counts.processed).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.mkdirSync)).not.toHaveBeenCalled();
    expect(readFileSync(fixtureFile, "utf8")).toBe(baseline);
    expect(existsSync(join(process.cwd(), ".replay-persistence-disabled"))).toBe(false);

    const first = createReplayDependencies();
    const second = createReplayDependencies();
    expect(first.eventManager).not.toBe(second.eventManager);
    expect(first.eventHistory).not.toBe(second.eventHistory);
    expect(() => first.eventHistory.exportEvents({})).toThrowError(
      ReplayPersistenceBlockedError
    );
    expect(() => first.eventHistory.archiveOldEvents()).toThrowError(
      ReplayPersistenceBlockedError
    );
    expect(
      () =>
        new EventHistoryManager({
          persistenceEnabled: false,
          silent: true,
          storageDirectory: join(dir, "never-created")
        })
    ).not.toThrow();
    expect(existsSync(join(dir, "never-created"))).toBe(false);
  });
});
