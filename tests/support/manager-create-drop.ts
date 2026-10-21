import type { DatabasePool } from "@bm/database";

const owned = new WeakMap<DatabasePool, Set<string>>();
function validate(name: string): void {
  if (!/^bm015_create_[0-9a-f]{16}$/u.test(name)) throw new Error("Not an exact disposable manager-create database.");
}

export async function createManagerDisposableDatabase(admin: DatabasePool, name: string): Promise<void> {
  validate(name);
  if ((await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount !== 0) {
    throw new Error("Generated manager-create database already exists; refusing ownership.");
  }
  await admin.query(`CREATE DATABASE "${name}"`);
  const names = owned.get(admin) ?? new Set<string>();
  names.add(name); owned.set(admin, names);
}

/** Only this owned ordinary DROP receives the explicitly authorized 30s budget. */
export async function dropManagerDisposableDatabase(admin: DatabasePool, name: string): Promise<void> {
  validate(name);
  if (!owned.get(admin)?.has(name)) throw new Error("Manager-create database was not created by this fixture.");
  const client = await admin.connect();
  const ended = new Promise<void>(resolve => { client.once("end", resolve); });
  const errors: unknown[] = [];
  try {
    const identity = await client.query<{ owns: boolean; source: string; backends: number }>(
      `SELECT pg_get_userbyid(datdba)=current_user AS owns, current_database() AS source,
        (SELECT count(*)::int FROM pg_stat_activity WHERE datname=$1) AS backends
       FROM pg_database WHERE datname=$1`, [name]);
    if (identity.rows[0]?.owns !== true || identity.rows[0]?.source === name) {
      throw new Error("Manager-create database identity/ownership is not valid for administrative deletion.");
    }
    if (identity.rows[0].backends !== 0) throw new Error("Exact manager-create database still has backends.");
    // Session-local settings cannot leak into ordinary queries: this checkout is
    // physically destroyed below, including on a server or driver error.
    await client.query("SET statement_timeout='30s'; SET lock_timeout='30s'");
    // pg 8.23 supports per-query query_timeout; its QueryConfig declaration omits
    // the field. A structurally typed config preserves the supported runtime API.
    const deletion = { text: `DROP DATABASE "${name}"`, query_timeout: 30_000 };
    await client.query(deletion);
  } catch (error) { errors.push(error); }
  try {
    if ((await client.query("SELECT 1 FROM pg_database WHERE datname=$1", [name])).rowCount !== 0) {
      throw new Error("Exact test database remains after manager-create cleanup.");
    }
    owned.get(admin)?.delete(name);
  } catch (error) { errors.push(error); }
  try { client.release(true); }
  catch (error) { errors.push(error); await client.end().catch(closeError => { errors.push(closeError); }); }
  await ended;
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Manager-create administrative deletion failed.");
}
