import { createHash, randomUUID } from "node:crypto";
import { IdempotencyConflictError, OptimisticConflictError } from "@bm/domain";
import type { DatabasePool, TenantClient } from "./pool.js";
import { withTenantTransaction } from "./pool.js";

export interface TenantFoundationInput {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly legalEntityId: string;
  readonly legalEntityName: string;
  readonly locationId: string;
  readonly locationName: string;
  readonly locationType: "gas_station" | "restaurant";
  readonly timezone: string;
  readonly currency: string;
  readonly currencyPrecision: number;
  readonly pncWindowCutoff: string;
  readonly businessDayCutoff: string;
}

export async function createTenantFoundation(
  pool: DatabasePool,
  input: TenantFoundationInput
): Promise<void> {
  if (input.locationType !== "gas_station" && input.locationType !== "restaurant") {
    throw new TypeError("Location type must be gas_station or restaurant.");
  }
  await withTenantTransaction(pool, input.tenantId, async (client) => {
    await client.query("INSERT INTO bm.tenants (id, name) VALUES ($1, $2)", [
      input.tenantId,
      input.tenantName
    ]);
    await client.query(
      "INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES ($1, $2, $3)",
      [input.tenantId, input.legalEntityId, input.legalEntityName]
    );
    await client.query(
      `INSERT INTO bm.locations
        (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
         currency_precision, pnc_window_cutoff, business_day_cutoff)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        input.tenantId,
        input.locationId,
        input.legalEntityId,
        input.locationName,
        input.locationType,
        input.timezone,
        input.currency,
        input.currencyPrecision,
        input.pncWindowCutoff,
        input.businessDayCutoff
      ]
    );
  });
}

export interface FoundationCounterCommand {
  readonly tenantId: string;
  readonly actorId: string;
  readonly locationId: string;
  readonly counterId: string;
  readonly name: string;
  readonly delta: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface FoundationCounterResult {
  readonly counterId: string;
  readonly value: string;
  readonly version: number;
  readonly auditId: string;
  readonly outboxEventId: string;
}

const operation = "foundation.counter.increment";

function hashCommand(command: FoundationCounterCommand): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        tenantId: command.tenantId,
        actorId: command.actorId,
        locationId: command.locationId,
        counterId: command.counterId,
        name: command.name,
        delta: command.delta,
        expectedVersion: command.expectedVersion
      })
    )
    .digest("hex");
}

export async function executeFoundationCounterCommand(
  pool: DatabasePool,
  command: FoundationCounterCommand
): Promise<FoundationCounterResult> {
  if (!/^-?\d+$/u.test(command.delta)) throw new TypeError("Counter delta must be an integer string.");
  const requestHash = hashCommand(command);

  return withTenantTransaction(pool, command.tenantId, async (client) => {
    const claim = await client.query(
      `INSERT INTO bm.idempotency_records
        (tenant_id, actor_id, operation, idempotency_key, request_hash, status)
       VALUES ($1, $2, $3, $4, $5, 'in_progress')
       ON CONFLICT DO NOTHING
       RETURNING idempotency_key`,
      [command.tenantId, command.actorId, operation, command.idempotencyKey, requestHash]
    );

    if (claim.rowCount === 0) {
      const existing = await client.query<{ request_hash: string; response: FoundationCounterResult | null }>(
        `SELECT request_hash, response
           FROM bm.idempotency_records
          WHERE tenant_id = $1 AND actor_id = $2 AND operation = $3 AND idempotency_key = $4`,
        [command.tenantId, command.actorId, operation, command.idempotencyKey]
      );
      const record = existing.rows[0];
      if (record === undefined || record.request_hash !== requestHash) {
        throw new IdempotencyConflictError();
      }
      if (record.response === null) throw new Error("Idempotent command is still in progress.");
      return record.response;
    }

    const current = await client.query<{ value: string; version: number; location_id: string }>(
      `SELECT value::text, version, location_id FROM bm.foundation_counters
        WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [command.tenantId, command.counterId]
    );
    const row = current.rows[0];
    if (row !== undefined && row.location_id !== command.locationId) {
      throw new Error("Foundation counter not found in the requested location.");
    }
    const actualVersion = row?.version ?? 0;
    if (actualVersion !== command.expectedVersion) {
      throw new OptimisticConflictError(command.expectedVersion, actualVersion);
    }

    const nextValue = (BigInt(row?.value ?? "0") + BigInt(command.delta)).toString();
    const nextVersion = actualVersion + 1;
    const persisted = row === undefined
      ? await client.query<{ location_id: string }>(
        `INSERT INTO bm.foundation_counters
          (tenant_id, id, location_id, name, value, version)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING location_id`,
        [command.tenantId, command.counterId, command.locationId, command.name, nextValue, nextVersion]
      )
      : await client.query<{ location_id: string }>(
        `UPDATE bm.foundation_counters
            SET value = $3, version = $4, updated_at = transaction_timestamp()
          WHERE tenant_id = $1 AND id = $2 AND location_id = $5
          RETURNING location_id`,
        [command.tenantId, command.counterId, nextValue, nextVersion, row.location_id]
      );
    const locationId = persisted.rows[0]?.location_id;
    if (locationId === undefined) throw new Error("Foundation counter mutation did not persist.");

    const auditId = randomUUID();
    const outboxEventId = randomUUID();
    const response: FoundationCounterResult = {
      counterId: command.counterId,
      value: nextValue,
      version: nextVersion,
      auditId,
      outboxEventId
    };
    await insertAuditAndOutbox(client, command, response, locationId);
    await client.query(
      `UPDATE bm.idempotency_records
          SET status = 'completed', response = $5::jsonb, completed_at = transaction_timestamp()
        WHERE tenant_id = $1 AND actor_id = $2 AND operation = $3 AND idempotency_key = $4`,
      [command.tenantId, command.actorId, operation, command.idempotencyKey, JSON.stringify(response)]
    );
    return response;
  });
}

async function insertAuditAndOutbox(
  client: TenantClient,
  command: FoundationCounterCommand,
  result: FoundationCounterResult,
  locationId: string
): Promise<void> {
  const details = {
    source: "bm-005-foundation-test",
    delta: command.delta,
    value: result.value
  };
  await client.query(
    `INSERT INTO bm.audit_events
      (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
     VALUES ($1, $2, $3, $4, 'incremented', 'foundation_counter', $5, $6, $7::jsonb)`,
    [
      command.tenantId,
      result.auditId,
      locationId,
      command.actorId,
      command.counterId,
      result.version,
      JSON.stringify(details)
    ]
  );
  await client.query(
    `INSERT INTO bm.outbox_events
      (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
       event_type, schema_version, payload)
     VALUES ($1, $2, $3, 'foundation_counter', $4, $5, 'internal.foundation.test.v1', 1, $6::jsonb)`,
    [
      command.tenantId,
      result.outboxEventId,
      locationId,
      command.counterId,
      result.version,
      JSON.stringify({ ...details, counter_id: command.counterId, version: result.version })
    ]
  );
  await client.query(
    `INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
     VALUES ($1, $2, 'foundation-worker')`,
    [command.tenantId, result.outboxEventId]
  );
}
