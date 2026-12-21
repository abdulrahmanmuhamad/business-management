import pg from "pg";
import { databaseErrorCode } from "./pool.js";

/**
 * Security and performance review M3 (migration 278): a dedicated connection that LISTENs for `bm_worker_wake`, sent
 * when work is committed. It reconnects with back-off and never throws; while it is down the worker still polls on
 * its idle timer, so a lost signal only delays work by that interval.
 */
export interface WorkerWakeListener { close(): Promise<void> }

export function listenForWorkerWake(connectionString: string, onWake: () => void): WorkerWakeListener {
  if (connectionString.length === 0) throw new Error("A database connection string is required.");
  let closed = false, client: pg.Client | undefined, retry: ReturnType<typeof setTimeout> | undefined, failures = 0;
  const connect = async (): Promise<void> => {
    if (closed) return;
    const next = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, keepAlive: true });
    let lost = false;
    const reconnect = (error?: unknown) => {
      if (lost) return; // "error" and "end" can both arrive for one lost connection.
      lost = true;
      if (client === next) client = undefined;
      next.removeAllListeners();
      void next.end().catch(() => undefined);
      if (closed) return;
      failures += 1;
      if (error !== undefined && failures <= 3) console.error("BM worker wake listener lost", { code: databaseErrorCode(error) });
      retry = setTimeout(() => void connect(), Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 6)));
      retry.unref();
    };
    next.on("error", reconnect);
    next.on("end", () => reconnect());
    next.on("notification", (message) => { if (message.channel === "bm_worker_wake") onWake(); });
    try {
      await next.connect();
      await next.query("LISTEN bm_worker_wake");
      if (closed) { await next.end(); return; }
      client = next;
      failures = 0;
      onWake(); // Anything committed while the listener was down is picked up now.
    } catch (error) {
      reconnect(error);
    }
  };
  void connect();
  return {
    async close() {
      closed = true;
      clearTimeout(retry);
      const current = client;
      client = undefined;
      if (current !== undefined) { current.removeAllListeners(); await current.end().catch(() => undefined); }
    }
  };
}
