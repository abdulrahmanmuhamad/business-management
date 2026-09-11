import pg from "pg";

export type DatabasePool = pg.Pool;
export type TenantClient = pg.PoolClient;

export function databaseErrorCode(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error &&
      typeof error.code === "string" && /^[A-Z0-9_]{2,40}$/u.test(error.code)) return error.code;
  return "UNKNOWN";
}

export function createDatabasePool(
  connectionString: string, onIdleError?: (error: Error) => void
): DatabasePool {
  if (connectionString.length === 0) throw new Error("A database connection string is required.");
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 2000, query_timeout: 5000 });
  // pg removes the failed idle client itself. Never throw/release it again here.
  // Raw messages can contain database/user details; log bounded diagnostic codes.
  pool.on("error", (error) => {
    console.error("BM database idle pool error", { code: databaseErrorCode(error) });
    onIdleError?.(error);
  });
  return pool;
}

export async function databaseIsReady(pool: DatabasePool): Promise<boolean> {
  try {
    const result = await pool.query<{ ready: number }>("SELECT 1 AS ready");
    return result.rows[0]?.ready === 1;
  } catch {
    return false;
  }
}

export async function withTenantTransaction<T>(
  pool: DatabasePool,
  tenantId: string,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  let connectionFailure: Error | undefined;
  // pg's idle pool listener is removed while a client is checked out. Socket
  // errors also emit on that client, independently of rejecting its query.
  const onError = (error: Error): void => {
    discard = true;
    connectionFailure = error;
    console.error("BM database transaction connection error", { code: databaseErrorCode(error) });
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_app");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await callback(client);
    if (connectionFailure !== undefined) throw connectionFailure;
    await client.query("COMMIT");
    if (connectionFailure !== undefined) throw connectionFailure;
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
    client.off("error", onError);
  }
}
