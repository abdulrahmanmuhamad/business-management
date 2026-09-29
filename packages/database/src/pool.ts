import pg from "pg";

export type DatabasePool = pg.Pool;
export type TenantClient = pg.PoolClient;

export function databaseErrorCode(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error &&
      typeof error.code === "string" && /^[A-Z0-9_]{2,40}$/u.test(error.code)) return error.code;
  return "UNKNOWN";
}

export function databaseErrorConstraint(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "constraint" in error &&
      typeof error.constraint === "string" && /^[a-z0-9_]{1,100}$/u.test(error.constraint)) return error.constraint;
  return undefined;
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

export function createAuthDatabasePool(
  connectionString: string, onIdleError?: (error: Error) => void
): DatabasePool {
  if (connectionString.length === 0) throw new Error("A database connection string is required.");
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 2000,
    query_timeout: 5000,
    options: "-c search_path=bm_auth,public"
  });
  pool.on("error", (error) => {
    console.error("BM authentication database idle pool error", { code: databaseErrorCode(error) });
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

/**
 * Application-role transaction without caller-authored policy GUCs. Use for
 * fixed commands that resolve their principal from an authoritative server-side
 * authentication reference inside PostgreSQL.
 */
export async function withApplicationTransaction<T>(
  pool: DatabasePool,
  callback: (client: TenantClient) => Promise<T>,
  statementTimeoutMilliseconds?: number
): Promise<T> {
  const statementDeadline = statementTimeoutMilliseconds === undefined
    ? undefined : performance.now() + statementTimeoutMilliseconds;
  const client = await pool.connect();
  let discard = false;
  const onError = (error: Error): void => {
    discard = true;
    console.error("BM database application transaction connection error", {
      code: databaseErrorCode(error)
    });
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    if (statementDeadline !== undefined) {
      const boundedTimeout = Math.floor(statementDeadline - performance.now());
      if (boundedTimeout < 1) throw new Error("Database statement budget was exhausted before execution.");
      await client.query("SELECT set_config('statement_timeout', $1, true)", [`${boundedTimeout}ms`]);
    }
    await client.query("SET LOCAL ROLE bm_app");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
    client.off("error", onError);
  }
}

/**
 * Dedicated service boundary. The supplied pool must authenticate as a login
 * that can assume bm_worker; ordinary application logins are not members.
 */
export async function withWorkerTransaction<T>(
  pool: DatabasePool,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  const onError = (error: Error): void => {
    discard = true;
    console.error("BM database worker transaction connection error", { code: databaseErrorCode(error) });
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_worker");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
    client.off("error", onError);
  }
}

/**
 * Dedicated first-business bootstrap boundary. The supplied pool must
 * authenticate as a bootstrap login that can assume only bm_bootstrap_executor.
 */
export async function withBootstrapTransaction<T>(
  pool: DatabasePool,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  const onError = (error: Error): void => {
    discard = true;
    console.error("BM database bootstrap transaction connection error", { code: databaseErrorCode(error) });
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_bootstrap_executor");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
    client.off("error", onError);
  }
}

/** Business-facing evidence boundary; row policies recheck location authority. */
export async function withEvidenceActorTransaction<T>(
  pool: DatabasePool,
  actorId: string,
  tenantId: string,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  return withPolicyTransaction(pool, { actorId, tenantId }, async (client) => {
    const authorized = await client.query<{ authorized: boolean }>(
      "SELECT bm.evidence_actor_authorized($1, NULL) AS authorized",
      [tenantId]
    );
    // Tenant-wide evidence requires owner/partner authority. Location-scoped
    // actors are admitted by the per-row policy and can still use this boundary.
    if (authorized.rows[0]?.authorized !== true) {
      const membership = await client.query(
        `SELECT 1 FROM bm.tenant_memberships
         WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'`,
        [tenantId, actorId]
      );
      if (membership.rowCount !== 1) throw new Error("Active tenant membership is required for evidence access.");
    }
    return callback(client);
  });
}

export interface PolicyTransactionContext {
  readonly actorId: string;
  readonly tenantId?: string;
  readonly supportGrantId?: string;
}

export async function withPolicyTransaction<T>(
  pool: DatabasePool,
  context: PolicyTransactionContext,
  callback: (client: TenantClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  const onError = (error: Error): void => {
    discard = true;
    console.error("BM database policy transaction connection error", { code: databaseErrorCode(error) });
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE bm_app");
    await client.query("SELECT set_config('app.actor_id', $1, true)", [context.actorId]);
    if (context.tenantId !== undefined) {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.tenantId]);
    }
    if (context.supportGrantId !== undefined) {
      await client.query("SELECT set_config('app.support_grant_id', $1, true)", [context.supportGrantId]);
      const support = await client.query<{ mode: "READ_ONLY" | "FULL" }>(
        `SELECT support.mode FROM bm.support_grants AS support
         WHERE support.id = $1 AND support.tenant_id = bm.current_tenant_id()
           AND support.administrator_user_id = bm.current_actor_id()
           AND bm.is_active_platform_administrator(support.administrator_user_id)
           AND support.status = 'approved' AND support.scope_contract_version = 1
           AND support.starts_at <= statement_timestamp()
           AND statement_timestamp() < support.ends_at`,
        [context.supportGrantId]
      );
      if (support.rows[0] === undefined) throw new Error("Support grant is not active.");
      if (support.rows[0].mode === "READ_ONLY") await client.query("SET LOCAL transaction_read_only = on");
    }
    const result = await callback(client);
    if (context.supportGrantId !== undefined) {
      const stillActive = await client.query(
        `SELECT 1 FROM bm.support_grants AS support
         WHERE support.id = $1 AND support.tenant_id = bm.current_tenant_id()
           AND support.administrator_user_id = bm.current_actor_id() AND support.status = 'approved'
           AND support.scope_contract_version = 1
           AND bm.is_active_platform_administrator(support.administrator_user_id)
           AND support.starts_at <= statement_timestamp() AND statement_timestamp() < support.ends_at`,
        [context.supportGrantId]
      );
      if (stillActive.rowCount !== 1) throw new Error("Support grant expired or was revoked before commit.");
    }
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
    client.off("error", onError);
  }
}
