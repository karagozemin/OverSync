/**
 * Graceful coordinator shutdown (#505).
 *
 * On the first SIGTERM or SIGINT the coordinator:
 *   1. stops the chain listeners, so no new order transitions are started,
 *   2. stops accepting HTTP connections and waits for in-flight requests,
 *   3. only then closes persistence resources.
 * `deadlineMs` bounds the whole sequence, including the database close. Part of
 * it is reserved for that close: if steps 1 and 2 have not finished by then, the
 * remaining connections are cut and the database is closed in the time left.
 * Past the deadline the process exits with a failure code instead of hanging a
 * deploy restart. The database close is started exactly once.
 */

export interface ShutdownLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface ShutdownServer {
  close(callback: (err?: Error) => void): unknown;
  /** Present on Node's http.Server; frees idle keep-alive sockets so close() can finish. */
  closeIdleConnections?(): void;
  /** Present on Node's http.Server; used only once the deadline has passed. */
  closeAllConnections?(): void;
}

export interface ShutdownResources {
  log: ShutdownLogger;
  /** Chain listeners (or anything else that feeds order transitions). */
  listeners: Array<{ stop(): void | Promise<void> }>;
  server: ShutdownServer;
  /** Closes the database; called after the HTTP server has drained. */
  closeDatabase(): void | Promise<void>;
  /** Upper bound for the whole sequence, in milliseconds. */
  deadlineMs: number;
  exit(code: number): void;
}

export type ShutdownOutcome = "clean" | "failed" | "deadline";

/** Share of the deadline kept back for closing the database, capped. */
const DATABASE_RESERVE_SHARE = 0.2;
const MAX_DATABASE_RESERVE_MS = 2_000;

const TIMED_OUT = Symbol("timed-out");

/** Resolve with `work`, or with `TIMED_OUT` once `ms` have passed. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    // Deliberately ref'd: the deadline must fire even if nothing else keeps
    // the event loop alive. It is cleared as soon as `work` settles.
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build the shutdown routine. It runs at most once: later calls (a second
 * signal, or the same signal delivered twice) resolve to the first outcome.
 */
export function createShutdown(res: ShutdownResources): (signal: string) => Promise<ShutdownOutcome> {
  let running: Promise<ShutdownOutcome> | null = null;
  let serverClosing: Promise<boolean> | null = null;

  /** Refuse new HTTP requests; resolves once in-flight ones have finished. */
  const closeServer = (): Promise<boolean> => {
    serverClosing ??= new Promise<boolean>((resolve) => {
      res.server.close((err) => {
        if (err) res.log.error({ err }, "closing the HTTP server failed");
        resolve(!err);
      });
      res.server.closeIdleConnections?.();
    });
    return serverClosing;
  };

  const closeDatabase = async (): Promise<boolean> => {
    try {
      await res.closeDatabase();
      return true;
    } catch (err) {
      res.log.error({ err }, "closing the database failed");
      return false;
    }
  };

  const drain = async (): Promise<boolean> => {
    let ok = true;
    for (const listener of res.listeners) {
      try {
        await listener.stop();
      } catch (err) {
        ok = false;
        res.log.error({ err }, "stopping a listener failed");
      }
    }
    return (await closeServer()) && ok;
  };

  const run = async (signal: string): Promise<ShutdownOutcome> => {
    res.log.info({ signal, deadlineMs: res.deadlineMs }, "shutting down");

    const deadlineAt = Date.now() + res.deadlineMs;
    const reserveMs = Math.min(
      Math.ceil(res.deadlineMs * DATABASE_RESERVE_SHARE),
      MAX_DATABASE_RESERVE_MS
    );

    const drained = await within(drain(), res.deadlineMs - reserveMs);
    if (drained === TIMED_OUT) {
      res.log.warn({ deadlineMs: res.deadlineMs }, "shutdown deadline exceeded, closing connections");
      // A hung listener may have kept us from getting this far.
      void closeServer();
      res.server.closeAllConnections?.();
    }

    // The only place the database is closed, so it happens once.
    const closed = await within(closeDatabase(), deadlineAt - Date.now());
    if (closed === TIMED_OUT) {
      res.log.warn({ deadlineMs: res.deadlineMs }, "database did not close before the deadline");
    }

    if (drained === TIMED_OUT || closed === TIMED_OUT) {
      res.exit(1);
      return "deadline";
    }

    const clean = drained && closed;
    res.log.info({ clean }, "shutdown complete");
    res.exit(clean ? 0 : 1);
    return clean ? "clean" : "failed";
  };

  return (signal: string) => {
    if (running) {
      res.log.info({ signal }, "shutdown already in progress");
      return running;
    }
    running = run(signal);
    return running;
  };
}

/** Register the shutdown routine for SIGINT and SIGTERM, once each. */
export function installShutdownHandlers(
  proc: Pick<NodeJS.Process, "once">,
  shutdown: (signal: string) => Promise<unknown>
): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    proc.once(signal, () => void shutdown(signal));
  }
}
