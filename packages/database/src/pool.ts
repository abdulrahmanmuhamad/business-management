import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

export type DatabasePool = pg.Pool;
export type TenantClient = pg.PoolClient;

export interface DatabaseDeadline {
  readonly absoluteMilliseconds: number;
  readonly now?: () => number;
}

export type DeadlineQuery = <Row extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  values?: readonly unknown[]
) => Promise<pg.QueryResult<Row>>;

export class DatabaseDeadlineExceededError extends Error {
  public constructor(phase: string) {
    super(`Database deadline exceeded during ${phase}.`);
    this.name = "DatabaseDeadlineExceededError";
  }
}

const databaseDeadlineContext = new AsyncLocalStorage<DatabaseDeadline>();
// A pg client read timeout does not cancel PostgreSQL's running statement.
// Bound the server first, within the existing five-second client budget, so
// abandoned work cannot hold connections/locks until a worker lease expires.
const defaultQueryTimeoutMilliseconds = 5000;
const serverQueryTimeoutMilliseconds = defaultQueryTimeoutMilliseconds - 25;

export function withDatabaseDeadline<T>(deadline: DatabaseDeadline, callback: () => Promise<T>): Promise<T> {
  return databaseDeadlineContext.run(deadline, callback);
}

export function deadlineAwareDatabasePool(pool: DatabasePool): DatabasePool {
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "query") return Reflect.get(target, property, receiver) as unknown;
      return <Row extends pg.QueryResultRow = pg.QueryResultRow>(
        textOrConfig: string | pg.QueryConfig, values?: readonly unknown[]
      ): Promise<pg.QueryResult<Row>> => {
        const deadline = databaseDeadlineContext.getStore();
        if (deadline === undefined) {
          return target.query<Row>(textOrConfig as string, values === undefined ? undefined : [...values]);
        }
        const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
        const parameters = typeof textOrConfig === "string" ? values : textOrConfig.values;
        return withDatabaseDeadlineClient(target, deadline, (query) => query<Row>(text, parameters));
      };
    }
  }) as DatabasePool;
}

function deadlineNow(deadline: DatabaseDeadline): number {
  return (deadline.now ?? (() => performance.now()))();
}

function deadlineRemaining(deadline: DatabaseDeadline, phase: string): number {
  const remaining = Math.floor(deadline.absoluteMilliseconds - deadlineNow(deadline));
  if (remaining < 1) throw new DatabaseDeadlineExceededError(phase);
  return remaining;
}

function isNodePostgresClientQueryTimeout(error: unknown): boolean {
  // node-postgres 8.x emits a plain Error with this exact internal marker for
  // query_timeout. PostgreSQL server errors are classified by SQLSTATE below,
  // never by their localized/human-readable message.
  return error instanceof Error && error.constructor === Error && error.message === "Query read timeout" &&
    databaseErrorCode(error) === "UNKNOWN";
}

function isUnsafeDeadlineFailure(error: unknown): boolean {
  return error instanceof DatabaseDeadlineExceededError || databaseErrorCode(error) === "57014" ||
    isNodePostgresClientQueryTimeout(error);
}

async function acquireDeadlineClient(pool: DatabasePool, deadline: DatabaseDeadline): Promise<TenantClient> {
  const remaining = deadlineRemaining(deadline, "pool acquisition");
  const configuredAcquisitionTimeout = Number(pool.options.connectionTimeoutMillis) || remaining;
  const originalAcquisitionTimeout = pool.options.connectionTimeoutMillis;
  let acquisition: Promise<TenantClient>;
  try {
    // Pool reads this option synchronously while creating either a connection
    // attempt or a pending checkout timer. Restore it before yielding so an
    // unrelated request never inherits this request's remaining budget.
    pool.options.connectionTimeoutMillis = Math.max(1, Math.min(configuredAcquisitionTimeout, remaining));
    acquisition = pool.connect();
  } finally {
    pool.options.connectionTimeoutMillis = originalAcquisitionTimeout;
  }
  const client = await acquisition;
  if (deadlineNow(deadline) >= deadline.absoluteMilliseconds) {
    client.release(true);
    throw new DatabaseDeadlineExceededError("pool acquisition");
  }
  return client;
}

export async function withDatabaseDeadlineClient<T>(
  pool: DatabasePool,
  deadline: DatabaseDeadline,
  callback: (query: DeadlineQuery) => Promise<T>
): Promise<T> {
  const client = await acquireDeadlineClient(pool, deadline);
  let discard = false;
  const onError = (error: Error): void => {
    discard = true;
    console.error("BM database deadline connection error", { code: databaseErrorCode(error) });
  };
  client.on("error", onError);
  const query: DeadlineQuery = async <Row extends pg.QueryResultRow>(text: string, values?: readonly unknown[]) => {
    try {
      const timeout = deadlineRemaining(deadline, "query");
      const result = await client.query({
        text, values: values === undefined ? undefined : [...values], query_timeout: timeout
      } as pg.QueryConfig & { readonly query_timeout: number });
      return result as pg.QueryResult<Row>;
    } catch (error) {
      if (isUnsafeDeadlineFailure(error) || deadlineNow(deadline) >= deadline.absoluteMilliseconds) discard = true;
      throw error;
    }
  };
  try {
    return await callback(query);
  } finally {
    client.off("error", onError);
    client.release(discard);
  }
}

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

/**
 * Review H1 (21 Dec 2026, migration 279): bank, pay, payroll, access, limit and invitation changes (and cash transfers
 * above the large-amount limit) need a passkey sign-in within the last 10 minutes. The database refuses with BM403 and
 * constraint passkey_step_up; routes answer 403 PASSKEY_REQUIRED and the page asks for the passkey, then sends again.
 */
export const PASSKEY_STEP_UP_MESSAGE = "Confirm with your passkey to make this change.";
export function isPasskeyStepUp(error: unknown): boolean {
  return databaseErrorCode(error) === "BM403" && databaseErrorConstraint(error) === "passkey_step_up";
}

/**
 * Station fixes PR 15: keep idle database connections for 5 minutes instead of pg's default 10 seconds. Postgres
 * plans each function the first times it runs on a connection; a closed connection throws those plans away. Measured
 * on staging (25 Nov 2026): all-stations Home took 1.48 s after 20 s without requests and 0.60 s when connections were
 * warm, and most people come back to a page after more than 10 s.
 */
export const idleConnectionMilliseconds = 300_000;

export function createDatabasePool(
  connectionString: string, onIdleError?: (error: Error) => void
): DatabasePool {
  if (connectionString.length === 0) throw new Error("A database connection string is required.");
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 2000, idleTimeoutMillis: idleConnectionMilliseconds,
    query_timeout: defaultQueryTimeoutMilliseconds,
    options: `-c statement_timeout=${serverQueryTimeoutMilliseconds}` });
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
    idleTimeoutMillis: idleConnectionMilliseconds,
    query_timeout: defaultQueryTimeoutMilliseconds,
    options: `-c search_path=bm_auth,public -c statement_timeout=${serverQueryTimeoutMilliseconds}`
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
    // One round trip to open the transaction as bm_app (PR 5); same statements, same order.
    await client.query("BEGIN; SET LOCAL ROLE bm_app");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await callback(client);
    if (connectionFailure !== undefined) throw connectionFailure;
    await client.query("COMMIT");
    if (connectionFailure !== undefined) throw connectionFailure;
    return result;
  } catch (error) {
    if (isUnsafeDeadlineFailure(error)) discard = true;
    if (!discard) await client.query("ROLLBACK").catch(() => { discard = true; });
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
  statementTimeout?: number | DatabaseDeadline
): Promise<T> {
  const deadline = statementTimeout === undefined ? undefined : typeof statementTimeout === "number"
    ? { absoluteMilliseconds: performance.now() + statementTimeout }
    : statementTimeout;
  const client = deadline === undefined ? await pool.connect() : await acquireDeadlineClient(pool, deadline);
  let discard = false;
  const onError = (error: Error): void => {
    discard = true;
    console.error("BM database application transaction connection error", {
      code: databaseErrorCode(error)
    });
  };
  client.on("error", onError);
  const query = async <Row extends pg.QueryResultRow = pg.QueryResultRow>(
    phase: string, text: string, values?: readonly unknown[]
  ): Promise<pg.QueryResult<Row>> => {
    try {
      if (deadline === undefined) return client.query<Row>(text, values === undefined ? undefined : [...values]);
      const timeout = deadlineRemaining(deadline, phase);
      const result = await client.query({
        text, values: values === undefined ? undefined : [...values], query_timeout: timeout
      } as pg.QueryConfig & { readonly query_timeout: number });
      return result as pg.QueryResult<Row>;
    } catch (error) {
      if (phase === "COMMIT" || phase === "ROLLBACK" || isUnsafeDeadlineFailure(error) ||
          (deadline !== undefined && deadlineNow(deadline) >= deadline.absoluteMilliseconds)) discard = true;
      throw error;
    }
  };
  const callbackClient = deadline === undefined ? client : new Proxy(client, {
    get(target, property, receiver) {
      if (property === "query") {
        return <Row extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: readonly unknown[]) =>
          query<Row>("application query", text, values);
      }
      return Reflect.get(target, property, receiver) as unknown;
    }
  });
  try {
    if (deadline !== undefined) {
      await query("BEGIN", "BEGIN");
      const boundedTimeout = deadlineRemaining(deadline, "statement timeout configuration");
      const serverTimeout = Math.max(1, boundedTimeout - Math.min(25, Math.floor(boundedTimeout / 2)));
      await query("statement timeout configuration", "SELECT set_config('statement_timeout', $1, true)", [`${serverTimeout}ms`]);
      await query("application role configuration", "SET LOCAL ROLE bm_app");
    } else {
      // One round trip to open the transaction as bm_app (PR 5): every read in the app goes through here.
      await query("BEGIN", "BEGIN; SET LOCAL ROLE bm_app");
    }
    const result = await callback(callbackClient);
    await query("COMMIT", "COMMIT");
    return result;
  } catch (error) {
    if (isUnsafeDeadlineFailure(error) ||
        (deadline !== undefined && deadlineNow(deadline) >= deadline.absoluteMilliseconds)) discard = true;
    if (!discard) await query("ROLLBACK", "ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.off("error", onError);
    client.release(discard);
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
    if (isUnsafeDeadlineFailure(error)) discard = true;
    if (!discard) await client.query("ROLLBACK").catch(() => { discard = true; });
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
    if (isUnsafeDeadlineFailure(error)) discard = true;
    if (!discard) await client.query("ROLLBACK").catch(() => { discard = true; });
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
    await client.query("BEGIN; SET LOCAL ROLE bm_app");
    // Actor and tenant in one statement (PR 5); the same settings as two.
    if (context.tenantId !== undefined) {
      await client.query("SELECT set_config('app.actor_id', $1, true), set_config('app.tenant_id', $2, true)", [context.actorId, context.tenantId]);
    } else {
      await client.query("SELECT set_config('app.actor_id', $1, true)", [context.actorId]);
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
    if (isUnsafeDeadlineFailure(error)) discard = true;
    if (!discard) await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
    client.off("error", onError);
  }
}
