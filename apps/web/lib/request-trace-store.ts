import { createDatabasePool, recordRequestTrace, type DatabasePool } from "@bm/database";
import type { TraceRecord } from "./request-trace";

/**
 * FX-02: writes kept attempt traces to bm.request_traces without ever delaying or failing a request. A dedicated
 * pool, one write at a time, a bounded queue (oldest dropped first, and the drop is counted in the log), and errors
 * swallowed after one redacted log line.
 */
const limit = 200;
const queue: TraceRecord[] = [];
let pool: DatabasePool | null = null, running = false, dropped = 0;

function tracePool(): DatabasePool | null {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return null;
  pool ??= createDatabasePool(url); // one write at a time, so it holds at most one connection
  return pool;
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const target = tracePool();
      if (target === null) { queue.length = 0; return; }
      try { await recordRequestTrace(target, next); }
      catch (error) { process.stdout.write(`${JSON.stringify({ kind: "bm.request_trace_failed", code: (error as { code?: unknown }).code ?? "unknown" })}\n`); }
    }
  } finally { running = false; }
}

export function recordRequestTraceLater(record: TraceRecord): void {
  if (queue.length >= limit) { queue.shift(); dropped += 1; if (dropped % 50 === 1) process.stdout.write(`${JSON.stringify({ kind: "bm.request_trace_dropped", dropped })}\n`); }
  queue.push(record);
  void drain();
}

export { recordRequestTraceLater as recordRequestTrace };
