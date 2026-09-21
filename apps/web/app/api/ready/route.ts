import { createDatabasePool, databaseIsReady } from "@bm/database";

let databasePool: ReturnType<typeof createDatabasePool> | undefined;

export async function GET() {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) {
    return Response.json(
      { service: "web", status: "unavailable", database: "not_configured" },
      { status: 503 }
    );
  }
  databasePool ??= createDatabasePool(databaseUrl);
  const ready = await databaseIsReady(databasePool);
  const generation = process.env.BM_DEMO_GENERATION_TOKEN;
  return Response.json(
    { service: "web", status: ready ? "ready" : "unavailable", database: ready ? "ready" : "unavailable" },
    { status: ready ? 200 : 503, ...(generation ? { headers: { "x-bm-demo-generation": generation } } : {}) }
  );
}
