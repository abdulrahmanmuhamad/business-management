import { createServer } from "node:http";
import { createDatabasePool, databaseIsReady, processOneFoundationDelivery } from "@bm/database";

const port = Number.parseInt(process.env.WORKER_PORT ?? "3001", 10);
const pollInterval = Number.parseInt(process.env.WORKER_POLL_INTERVAL_MS ?? "250", 10);
const tenantId = process.env.WORKER_TENANT_ID;
const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl === undefined ? undefined : createDatabasePool(databaseUrl);
let lastFailure: string | undefined;
let polling = false;

async function poll(): Promise<void> {
  if (polling || pool === undefined || tenantId === undefined) return;
  polling = true;
  try {
    const result = await processOneFoundationDelivery(pool, tenantId);
    lastFailure = result.status === "failed" ? result.error : undefined;
  } catch (error) {
    lastFailure = error instanceof Error ? error.message : String(error);
  } finally {
    polling = false;
  }
}

const interval = setInterval(() => void poll(), pollInterval);
interval.unref();

const server = createServer(async (request, response) => {
  response.setHeader("content-type", "application/json; charset=utf-8");
  if (request.url === "/health") {
    response.statusCode = 200;
    response.end(JSON.stringify({ service: "worker", status: "alive" }));
    return;
  }
  if (request.url === "/ready") {
    const databaseReady = pool !== undefined && (await databaseIsReady(pool));
    const ready = databaseReady && lastFailure === undefined;
    response.statusCode = ready ? 200 : 503;
    response.end(
      JSON.stringify({
        service: "worker",
        status: ready ? "ready" : "unavailable",
        database: databaseReady ? "ready" : "unavailable",
        lastFailure: lastFailure ?? null
      })
    );
    return;
  }
  response.statusCode = 404;
  response.end(JSON.stringify({ error: "not_found" }));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`BM worker listening on http://127.0.0.1:${port}`);
});

async function shutdown(): Promise<void> {
  clearInterval(interval);
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error !== undefined) rejectClose(error);
      else resolveClose();
    });
  });
  await pool?.end();
}

function requestShutdown(): void {
  void shutdown().finally(() => process.exit(0));
}

process.once("SIGINT", requestShutdown);
process.once("SIGTERM", requestShutdown);
