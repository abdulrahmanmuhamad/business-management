import pg from "pg";
import { databaseErrorCode } from "./pool.js";

/**
 * Security and performance review M3 (migration 278): a dedicated connection that LISTENs for `bm_worker_wake`, sent
 * when work is committed. It never retries on its own: the worker calls `ensure()` after each check that reached the
 * database, so during an outage the listener adds no connection attempts to the worker's own back-off. While it is
 * down (`listening` false) the worker keeps its one-a-second idle pace, so a lost signal costs at most a second.
 */
export interface WorkerWakeListener {
  readonly listening: boolean;
  ensure(): void;
  close(): Promise<void>;
}

export function listenForWorkerWake(connectionString: string, onWake: () => void): WorkerWakeListener {
  if (connectionString.length === 0) throw new Error("A database connection string is required.");
  let closed = false, connecting = false, client: pg.Client | undefined, failures = 0;
  const connect = async (): Promise<void> => {
    if (closed || connecting || client !== undefined) return;
    connecting = true;
    const next = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, keepAlive: true });
    let lost = false;
    const drop = (error?: unknown) => {
      if (lost) return; // "error" and "end" can both arrive for one lost connection.
      lost = true;
      if (client === next) client = undefined;
      next.removeAllListeners();
      next.on("error", () => undefined);
      void next.end().catch(() => undefined);
      failures += 1;
      if (error !== undefined && !closed && failures <= 3) console.error("BM worker wake listener lost", { code: databaseErrorCode(error) });
    };
    next.on("error", drop);
    next.on("end", () => drop());
    next.on("notification", (message) => { if (message.channel === "bm_worker_wake") onWake(); });
    try {
      await next.connect();
      await next.query("LISTEN bm_worker_wake");
      if (closed || lost) { drop(); return; }
      client = next;
      failures = 0;
      onWake(); // Anything committed while the listener was down is picked up now.
    } catch (error) {
      drop(error);
    } finally {
      connecting = false;
    }
  };
  return {
    get listening() { return client !== undefined; },
    ensure() { void connect(); },
    async close() {
      closed = true;
      const current = client;
      client = undefined;
      if (current !== undefined) { current.removeAllListeners(); current.on("error", () => undefined); await current.end().catch(() => undefined); }
    }
  };
}
