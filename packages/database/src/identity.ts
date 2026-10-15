import { randomUUID } from "node:crypto";
import type { DatabasePool } from "./pool.js";

export type IdentityStatus = "active" | "suspended" | "disabled";

export interface IdentityInput {
  readonly id?: string;
  readonly email: string;
  readonly name: string;
  readonly emailVerified?: boolean;
}

export async function provisionIdentity(pool: DatabasePool, input: IdentityInput): Promise<string> {
  const id = input.id ?? randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO bm_auth.users (id, email, name, email_verified)
       VALUES ($1, lower($2), $3, $4)`,
      [id, input.email, input.name, input.emailVerified ?? false]
    );
    await client.query(
      `INSERT INTO bm_auth.security_events (id, subject_user_id, action, details)
       VALUES ($1, $2, 'identity.provisioned', $3::jsonb)`,
      [randomUUID(), id, JSON.stringify({ email_verified: input.emailVerified ?? false })]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return id;
}

export async function setIdentityStatus(
  pool: DatabasePool,
  actorUserId: string,
  subjectUserId: string,
  status: IdentityStatus
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE bm_auth.users SET status = $2, updated_at = transaction_timestamp()
       WHERE id = $1 AND status IS DISTINCT FROM $2 RETURNING id`,
      [subjectUserId, status]
    );
    if (updated.rowCount !== 1) throw new Error("Identity was not found or already has that status.");
    if (status !== "active") await client.query("DELETE FROM bm_auth.sessions WHERE user_id = $1", [subjectUserId]);
    await client.query(
      `INSERT INTO bm_auth.security_events (id, actor_user_id, subject_user_id, action, details)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [randomUUID(), actorUserId, subjectUserId, `identity.${status}`, JSON.stringify({ status })]
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Explicit self-session security revocation, including accepted PNC captures.
 * Ordinary Better Auth sign-out does not call this entry point.
 */
export async function revokeSession(
  pool: DatabasePool,
  actorUserId: string,
  sessionToken: string
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const selected = await client.query<{ id: string; user_id: string }>(
      "SELECT id,user_id FROM bm_auth.sessions WHERE token = $1 FOR UPDATE",
      [sessionToken]
    );
    const subject = selected.rows[0]?.user_id;
    if (subject !== undefined) {
      if (subject !== actorUserId) throw new Error("Session security revocation requires the actual session owner.");
      // The database trigger records the durable invalidation under the same
      // commit lock as workers, before deletion; neither half can commit alone.
      await client.query(
        `INSERT INTO bm_auth.security_events (id, actor_user_id, subject_user_id, action, details)
         VALUES ($1, $2, $2, 'session.queued_captures_invalidated', $3::jsonb)`,
        [randomUUID(), subject, JSON.stringify({ session_id: selected.rows[0]?.id })]
      );
      await client.query("DELETE FROM bm_auth.sessions WHERE token = $1", [sessionToken]);
      await client.query(
        `INSERT INTO bm_auth.security_events (id, actor_user_id, subject_user_id, action)
         VALUES ($1, $2, $3, 'session.revoked')`,
        [randomUUID(), actorUserId, subject]
      );
    }
    await client.query("COMMIT");
    return subject !== undefined;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
