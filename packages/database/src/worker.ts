import type { DatabasePool, TenantClient } from "./pool.js";
import { withWorkerTransaction } from "./pool.js";

export interface WorkerRunResult {
  readonly status: "idle" | "processed" | "retryable" | "quarantined";
  readonly eventId?: string;
  readonly error?: string;
}
interface FoundationEvent {
  readonly event_id: string;
  readonly event_type: string;
  readonly schema_version: number;
  readonly payload: unknown;
  readonly attempt_count: number;
  readonly max_attempts: number;
}
// Trusted transactional dependency; never supplied by a job payload.
export type FoundationDeliveryHandler = (
  client: TenantClient, tenantId: string, event: FoundationEvent
) => Promise<void>;

const applyFoundationEffect: FoundationDeliveryHandler = async (client, tenantId, event) => {
  await client.query(
    `INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
     VALUES ($1, 'foundation-worker', $2, $3::jsonb)
     ON CONFLICT DO NOTHING`,
    [tenantId, event.event_id, JSON.stringify({ handled: true, payload: event.payload })]
  );
};

export async function processOneFoundationDelivery(
  pool: DatabasePool,
  tenantId: string,
  handle: FoundationDeliveryHandler = applyFoundationEffect
): Promise<WorkerRunResult> {
  return withWorkerTransaction(pool, tenantId, "foundation-worker", async (client) => {
    const claimed = await client.query<FoundationEvent>(
      `SELECT delivery.event_id, event.event_type, event.schema_version, event.payload,
              delivery.attempt_count, delivery.max_attempts
         FROM bm.outbox_deliveries AS delivery
         JOIN bm.outbox_events AS event
           ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
        WHERE delivery.tenant_id = $1
          AND delivery.consumer = 'foundation-worker'
          AND delivery.status IN ('pending', 'retryable')
          AND delivery.available_at <= transaction_timestamp()
        ORDER BY delivery.available_at, event.occurred_at, event.id
        FOR UPDATE OF delivery SKIP LOCKED
        LIMIT 1`,
      [tenantId]
    );
    const event = claimed.rows[0];
    if (event === undefined) return { status: "idle" };

    // Claim and effect share a transaction; a process crash rolls both back.
    // There is no committed processing lease to recover.
    await client.query(
      `UPDATE bm.outbox_deliveries
          SET status = 'processing', attempt_count = attempt_count + 1,
              locked_at = transaction_timestamp()
        WHERE tenant_id = $1 AND event_id = $2 AND consumer = 'foundation-worker'`,
      [tenantId, event.event_id]
    );
    const supported = event.event_type === "internal.foundation.test.v1" && event.schema_version === 1;
    let failure = supported ? undefined : "Unsupported foundation event type or schema version.";
    await client.query("SAVEPOINT foundation_effect");
    if (supported) {
      try {
        await handle(client, tenantId, event);
      } catch (error) {
        // Recover SQL transaction state and undo all partial handler effects.
        await client.query("ROLLBACK TO SAVEPOINT foundation_effect");
        failure = error instanceof Error ? error.message.slice(0, 1000) : "Foundation handler failed.";
      }
    }
    await client.query("RELEASE SAVEPOINT foundation_effect");

    if (failure !== undefined) {
      const attempt = event.attempt_count + 1;
      const status = !supported || attempt >= event.max_attempts ? "quarantined" : "retryable";
      const delaySeconds = Math.min(60, 2 ** (attempt - 1));
      await client.query(
        `UPDATE bm.outbox_deliveries
            SET status = $3, last_error = $4, failed_at = transaction_timestamp(), locked_at = NULL,
                available_at = transaction_timestamp() + $5 * interval '1 second',
                quarantined_at = CASE WHEN $3 = 'quarantined' THEN transaction_timestamp() ELSE NULL END
          WHERE tenant_id = $1 AND event_id = $2 AND consumer = 'foundation-worker'`,
        [tenantId, event.event_id, status, failure, delaySeconds]
      );
      return { status, eventId: event.event_id, error: failure };
    }
    await client.query(
      `UPDATE bm.outbox_deliveries
          SET status = 'processed', processed_at = transaction_timestamp(), locked_at = NULL
        WHERE tenant_id = $1 AND event_id = $2 AND consumer = 'foundation-worker'`,
      [tenantId, event.event_id]
    );
    return { status: "processed", eventId: event.event_id };
  });
}
