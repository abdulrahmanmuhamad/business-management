import { createDatabasePool, type DatabasePool } from "@bm/database";

const disconnects = new WeakMap<DatabasePool, Set<Promise<void>>>();

/** Track physical disconnects before the first query, using pg's client end event. */
export function createOwnedDatabasePool(url: string): DatabasePool {
  const pool = createDatabasePool(url);
  const pending = new Set<Promise<void>>();
  disconnects.set(pool, pending);
  pool.on("connect", client => {
    const ended = new Promise<void>(resolve => { client.once("end", resolve); });
    pending.add(ended);
    void ended.then(() => { pending.delete(ended); });
  });
  return pool;
}

/** pg-pool removes clients before their sockets finish closing. Await both. */
export async function endOwnedDatabasePool(pool: DatabasePool): Promise<void> {
  await pool.end();
  await awaitOwnedPoolDisconnects(pool);
}

export async function awaitOwnedPoolDisconnects(pool: DatabasePool): Promise<void> {
  const pending = disconnects.get(pool);
  if (pending === undefined) throw new Error("Database pool was not tracked from creation.");
  await Promise.all([...pending]);
}
