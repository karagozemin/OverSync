/**
 * Coordinator shutdown lifecycle test with fake resources — issue #505.
 */
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { PostgresDatabase } from "../src/persistence/db.js";
import {
  createShutdown,
  installShutdownHandlers,
  type ShutdownResources
} from "../src/shutdown.js";

function setup(overrides: Partial<ShutdownResources> & { serverClosesAfterMs?: number | null } = {}) {
  const events: string[] = [];
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const exit = vi.fn();
  const { serverClosesAfterMs = 0, ...rest } = overrides;

  const server = {
    close: vi.fn((cb: (err?: Error) => void) => {
      events.push("server.close");
      if (serverClosesAfterMs !== null) {
        setTimeout(() => {
          events.push("server.closed");
          cb();
        }, serverClosesAfterMs);
      }
    }),
    closeIdleConnections: vi.fn(() => events.push("server.closeIdleConnections")),
    closeAllConnections: vi.fn(() => events.push("server.closeAllConnections"))
  };
  const listeners = [
    { stop: vi.fn(() => void events.push("listener.eth.stop")) },
    { stop: vi.fn(() => void events.push("listener.soroban.stop")) }
  ];
  const closeDatabase = vi.fn(() => void events.push("database.close"));

  const shutdown = createShutdown({
    log,
    listeners,
    server,
    closeDatabase,
    deadlineMs: 200,
    exit,
    ...rest
  });
  return { shutdown, events, log, exit, server, listeners, closeDatabase };
}

describe("coordinator shutdown", () => {
  it("stops listeners, then HTTP, then closes the database, and exits 0", async () => {
    const { shutdown, events, exit } = setup();
    await expect(shutdown("SIGTERM")).resolves.toBe("clean");

    expect(events).toEqual([
      "listener.eth.stop",
      "listener.soroban.stop",
      "server.close",
      "server.closeIdleConnections",
      "server.closed",
      "database.close"
    ]);
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("does not close the database until in-flight HTTP requests have drained", async () => {
    const { shutdown, events, closeDatabase } = setup({ serverClosesAfterMs: 50 });
    const done = shutdown("SIGINT");
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toContain("server.close");
    expect(events).not.toContain("server.closed");
    expect(closeDatabase).not.toHaveBeenCalled();
    await done;
    expect(events.indexOf("server.closed")).toBeLessThan(events.indexOf("database.close"));
  });

  it("handles repeated signals once", async () => {
    const { shutdown, server, closeDatabase, exit, listeners, log } = setup();
    const first = shutdown("SIGTERM");
    const second = shutdown("SIGINT");
    const third = shutdown("SIGTERM");
    await Promise.all([first, second, third]);

    expect(server.close).toHaveBeenCalledOnce();
    expect(closeDatabase).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
    for (const listener of listeners) expect(listener.stop).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith({ signal: "SIGINT" }, "shutdown already in progress");
  });

  it("gives up at the deadline, cuts connections, still closes the database and exits 1", async () => {
    const { shutdown, events, exit, log } = setup({ serverClosesAfterMs: null, deadlineMs: 30 });
    await expect(shutdown("SIGTERM")).resolves.toBe("deadline");

    expect(events).toEqual([
      "listener.eth.stop",
      "listener.soroban.stop",
      "server.close",
      "server.closeIdleConnections",
      "server.closeAllConnections",
      "database.close"
    ]);
    expect(log.warn).toHaveBeenCalledWith({ deadlineMs: 30 }, "shutdown deadline exceeded, closing connections");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("keeps going when a listener fails to stop, and exits 1", async () => {
    const failing = { stop: vi.fn(() => { throw new Error("boom"); }) };
    const ok = { stop: vi.fn() };
    const { shutdown, server, closeDatabase, exit } = setup({ listeners: [failing, ok] });
    await expect(shutdown("SIGTERM")).resolves.toBe("failed");

    expect(ok.stop).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
    expect(closeDatabase).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits 1 when closing the database fails", async () => {
    const closeDatabase = vi.fn(() => { throw new Error("locked"); });
    const { shutdown, exit, log } = setup({ closeDatabase });
    await expect(shutdown("SIGTERM")).resolves.toBe("failed");
    expect(log.error).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("exits 1 when the HTTP server reports a close error", async () => {
    const server = {
      close: vi.fn((cb: (err?: Error) => void) => cb(new Error("not running")))
    };
    const { shutdown, closeDatabase, exit } = setup({ server });
    await expect(shutdown("SIGTERM")).resolves.toBe("failed");
    expect(closeDatabase).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("shutdown deadline covers the whole sequence", () => {
  it("does not wait past the deadline for a database that never closes", async () => {
    vi.useFakeTimers();
    try {
      const closeDatabase = vi.fn(() => new Promise<void>(() => {}));
      const { shutdown, exit, log } = setup({ closeDatabase, deadlineMs: 1_000 });
      const done = shutdown("SIGTERM");

      await vi.advanceTimersByTimeAsync(999);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      await expect(done).resolves.toBe("deadline");
      expect(exit).toHaveBeenCalledWith(1);
      expect(closeDatabase).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith({ deadlineMs: 1_000 }, "database did not close before the deadline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishes within the deadline when both HTTP and the database hang", async () => {
    vi.useFakeTimers();
    try {
      const closeDatabase = vi.fn(() => new Promise<void>(() => {}));
      const { shutdown, exit, server } = setup({
        closeDatabase,
        serverClosesAfterMs: null,
        deadlineMs: 1_000
      });
      const done = shutdown("SIGTERM");

      // 20% of the deadline is reserved for the database.
      await vi.advanceTimersByTimeAsync(800);
      expect(server.closeAllConnections).toHaveBeenCalledOnce();
      expect(closeDatabase).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(200);

      await expect(done).resolves.toBe("deadline");
      expect(exit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the database once when HTTP drains after the deadline", async () => {
    vi.useFakeTimers();
    try {
      const { shutdown, closeDatabase, exit, events } = setup({
        serverClosesAfterMs: 5_000,
        deadlineMs: 1_000
      });
      const done = shutdown("SIGTERM");
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(done).resolves.toBe("deadline");

      // The late drain must not close the database a second time.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(events).toContain("server.closed");
      expect(closeDatabase).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still stops accepting HTTP before closing the database when a listener hangs", async () => {
    const hung = { stop: vi.fn(() => new Promise<void>(() => {})) };
    const { shutdown, events, server } = setup({ listeners: [hung], deadlineMs: 50 });
    await expect(shutdown("SIGTERM")).resolves.toBe("deadline");

    expect(server.close).toHaveBeenCalledOnce();
    expect(events.indexOf("server.close")).toBeLessThan(events.indexOf("database.close"));
  });
});

describe("Postgres shutdown", () => {
  const fakePool = () => ({ end: vi.fn().mockResolvedValue(undefined) });

  it("ends the connection pool after HTTP has drained", async () => {
    const pool = fakePool();
    const db = new PostgresDatabase(pool as unknown as Pool);
    const { shutdown, events, exit } = setup({
      closeDatabase: () => {
        events.push("pool.end");
        return db.close();
      }
    });

    await expect(shutdown("SIGTERM")).resolves.toBe("clean");
    expect(pool.end).toHaveBeenCalledOnce();
    expect(events.indexOf("server.closed")).toBeLessThan(events.indexOf("pool.end"));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("ends the pool only once however often close is called", async () => {
    const pool = fakePool();
    const db = new PostgresDatabase(pool as unknown as Pool);
    await Promise.all([db.close(), db.close()]);
    await db.close();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("exits 1 when ending the pool fails", async () => {
    const pool = { end: vi.fn().mockRejectedValue(new Error("terminated")) };
    const db = new PostgresDatabase(pool as unknown as Pool);
    const { shutdown, exit } = setup({ closeDatabase: () => db.close() });

    await expect(shutdown("SIGTERM")).resolves.toBe("failed");
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("installShutdownHandlers", () => {
  it("registers SIGINT and SIGTERM once and routes them to the shutdown routine", () => {
    const proc = new EventEmitter();
    const shutdown = vi.fn().mockResolvedValue("clean");
    installShutdownHandlers(proc as unknown as NodeJS.Process, shutdown);

    expect(proc.listenerCount("SIGINT")).toBe(1);
    expect(proc.listenerCount("SIGTERM")).toBe(1);

    proc.emit("SIGTERM");
    proc.emit("SIGTERM");
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledWith("SIGTERM");
    expect(proc.listenerCount("SIGTERM")).toBe(0);
  });
});
