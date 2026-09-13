export type WorkerConfig = {
  readonly port: number;
  readonly pollInterval: number;
} & (
  | { readonly enabled: false }
  | { readonly enabled: true; readonly tenantId: string; readonly databaseUrl: string }
);

export function parseWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  if (env.WORKER_ENABLED !== "true" && env.WORKER_ENABLED !== "false") {
    throw new Error("WORKER_ENABLED must explicitly be true or false.");
  }
  function integer(name: string, fallback: string, maximum: number): number {
    const value = env[name] ?? fallback;
    if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > maximum) {
      throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
    }
    return Number(value);
  }
  const common = {
    port: integer("WORKER_PORT", "3001", 65535),
    pollInterval: integer("WORKER_POLL_INTERVAL_MS", "250", 60000)
  };
  if (env.WORKER_ENABLED === "false") return { ...common, enabled: false };
  const tenantId = env.WORKER_TENANT_ID;
  if (tenantId === undefined || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(tenantId)) {
    throw new Error("WORKER_TENANT_ID must be a valid UUID when WORKER_ENABLED=true.");
  }
  const databaseUrl = env.WORKER_DATABASE_URL;
  try {
    if (databaseUrl === undefined || !["postgres:", "postgresql:"].includes(new URL(databaseUrl).protocol)) {
      throw new Error("invalid database URL");
    }
  } catch {
    throw new Error("WORKER_DATABASE_URL must be a PostgreSQL URL when WORKER_ENABLED=true.");
  }
  return { ...common, enabled: true, tenantId, databaseUrl };
}
