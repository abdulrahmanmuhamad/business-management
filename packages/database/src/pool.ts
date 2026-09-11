import pg from "pg";

export type DatabasePool = pg.Pool;
export type TenantClient = pg.PoolClient;

export function createDatabasePool(connectionString: string): DatabasePool {
  if (connectionString.length === 0) throw new Error("A database connection string is required.");
  return new pg.Pool({ connectionString, max: 10 });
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
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_app");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

