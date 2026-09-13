import { createHash } from "node:crypto";
import { IdempotencyConflictError } from "@bm/domain";
import type { TenantClient } from "./pool.js";

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)])
    );
  }
  return value;
}

export function hashCommandPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(payload))).digest("hex");
}

export async function executeIdempotentCommand<T>(
  client: TenantClient,
  command: {
    readonly tenantId: string;
    readonly actorId: string;
    readonly operation: string;
    readonly idempotencyKey: string;
    readonly payload: unknown;
  },
  execute: () => Promise<T>
): Promise<T> {
  const requestHash = hashCommandPayload(command.payload);
  const claim = await client.query(
    `INSERT INTO bm.idempotency_records
      (tenant_id, actor_id, operation, idempotency_key, request_hash, status)
     VALUES ($1, $2, $3, $4, $5, 'in_progress')
     ON CONFLICT DO NOTHING RETURNING idempotency_key`,
    [command.tenantId, command.actorId, command.operation, command.idempotencyKey, requestHash]
  );

  if (claim.rowCount === 0) {
    const existing = await client.query<{ request_hash: string; response: T | null }>(
      `SELECT request_hash, response FROM bm.idempotency_records
       WHERE tenant_id = $1 AND actor_id = $2 AND operation = $3 AND idempotency_key = $4
       FOR UPDATE`,
      [command.tenantId, command.actorId, command.operation, command.idempotencyKey]
    );
    const record = existing.rows[0];
    if (record === undefined || record.request_hash !== requestHash) throw new IdempotencyConflictError();
    if (record.response === null) throw new Error("Idempotent command is still in progress.");
    return record.response;
  }

  const response = await execute();
  await client.query(
    `UPDATE bm.idempotency_records
     SET status = 'completed', response = $5::jsonb, completed_at = transaction_timestamp()
     WHERE tenant_id = $1 AND actor_id = $2 AND operation = $3 AND idempotency_key = $4`,
    [command.tenantId, command.actorId, command.operation, command.idempotencyKey, JSON.stringify(response)]
  );
  return response;
}
