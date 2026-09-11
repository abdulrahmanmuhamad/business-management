import { createServer } from "node:http";
import { createDatabasePool, processOneFoundationDelivery, withTenantTransaction } from "@bm/database";
import type { WorkerConfig } from "./config.js";

export function createWorkerRuntime(config: WorkerConfig) {
  const pool = config.enabled ? createDatabasePool(config.databaseUrl) : undefined;
  let lastFailure: string | undefined;
  let polling: Promise<void> | undefined;
  let stopped = false;

  async function consume(): Promise<void> {
    if (!config.enabled || pool === undefined) return;
    try {
      const result = await processOneFoundationDelivery(pool, config.tenantId);
      if (result.status === "retryable" || result.status === "quarantined") lastFailure = result.status;
      else if (result.status === "processed") lastFailure = undefined;
    } catch {
      lastFailure = "poll_failed";
    }
  }
  function poll(): Promise<void> {
    if (stopped || !config.enabled) return Promise.resolve();
    polling ??= consume().finally(() => { polling = undefined; });
    return polling;
  }
  const interval = config.enabled ? setInterval(() => void poll(), config.pollInterval) : undefined;
  interval?.unref();

  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json; charset=utf-8");
    if (request.url === "/health") {
      response.statusCode = 200;
      response.end(JSON.stringify({ service: "worker", status: "alive" }));
      return;
    }
    if (request.url === "/ready") {
      let scopeReady = false;
      if (config.enabled && pool !== undefined) {
        try {
          scopeReady = await withTenantTransaction(pool, config.tenantId, async (client) =>
            (await client.query("SELECT id FROM bm.tenants WHERE id = $1", [config.tenantId])).rowCount === 1
          );
        } catch { /* Database or configured scope unavailable. */ }
      }
      const ready = config.enabled && scopeReady && lastFailure === undefined;
      response.statusCode = ready ? 200 : 503;
      response.end(JSON.stringify({
        service: "worker",
        status: !config.enabled ? "disabled" : ready ? "ready" : "unavailable",
        processing: !config.enabled ? "disabled" : ready ? "ready" : "unavailable",
        database: !config.enabled ? "not_checked" : scopeReady ? "ready" : "unavailable",
        lastFailure: lastFailure ?? null
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not_found" }));
  });

  async function close(): Promise<void> {
    stopped = true;
    clearInterval(interval);
    await polling;
    if (server.listening) {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => { if (error) rejectClose(error); else resolveClose(); });
      });
    }
    await pool?.end();
  }
  return { server, poll, close };
}
