import type { DatabasePool } from "@bm/database";

// Migration 282: a person's own time record must be on their own clock. These put a clock in the past, as if Clock in had
// been pressed then; nothing in the product can do that.
type Queryable = Pick<DatabasePool, "connect">;
async function asExecutor(pool: Queryable, sql: string, values: readonly unknown[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
    const result = await client.query(sql, [...values]);
    if (result.rowCount !== 1) throw new Error(`Own clock fixture changed ${String(result.rowCount)} rows.`);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

/** A finished clock over a whole published shift or temporary coverage (migration role pool). */
export function clockedWhole(pool: Queryable, sourceId: string): Promise<void> {
  return asExecutor(pool, `INSERT INTO bm.work_clocks (tenant_id,id,location_id,membership_id,employee_location_assignment_id,kind,source_id,
      source_starts_at,source_ends_at,pressed_at,started_at,stopped_at,status)
    SELECT s.tenant_id,gen_random_uuid(),s.location_id,e.employee_membership_id,e.id,s.kind,s.id,s.a,s.b,s.a,s.a,s.b,'finished'
      FROM (SELECT tenant_id,location_id,id,employee_location_assignment_id AS rel,'shift' AS kind,resolved_start_at AS a,resolved_end_at AS b FROM bm.shift_assignments
            UNION ALL SELECT tenant_id,location_id,id,employee_location_assignment_id,'coverage',starts_at,ends_at FROM bm.temporary_coverage_grants) s
      JOIN bm.employee_location_assignments e ON e.tenant_id=s.tenant_id AND e.id=s.rel
     WHERE s.id=$1`, [sourceId]);
}
/** Moves an open clock's press (and start) back to a moment. */
export function pressedAt(pool: Queryable, clockId: string, at: string): Promise<void> {
  return asExecutor(pool, "UPDATE bm.work_clocks SET pressed_at=$2::timestamptz,started_at=$2::timestamptz WHERE id=$1 AND status='open'", [clockId, at]);
}
