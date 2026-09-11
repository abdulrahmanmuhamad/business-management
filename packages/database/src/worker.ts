import type { DatabasePool } from "./pool.js";
import { withTenantTransaction } from "./pool.js";

export interface WorkerRunResult {
  readonly status: "idle" | "processed" | "failed";
  readonly eventId?: string;
  readonly error?: string;
}

export async function processOneFoundationDelivery(
  pool: DatabasePool,
  tenantId: string
): Promise<WorkerRunResult> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const claimed = await client.query<{
      event_id: string;
      event_type: string;
      payload: unknown;
    }>(
      `SELECT delivery.event_id, event.event_type, event.payload
         FROM bm.outbox_deliveries AS delivery
         JOIN bm.outbox_events AS event
           ON event.tenant_id = delivery.tenant_id AND event.id = delivery.event_id
        WHERE delivery.tenant_id = $1
          AND delivery.consumer = 'foundation-worker'
          AND delivery.status IN ('pending', 'failed')
          AND delivery.available_at <= transaction_timestamp()
        ORDER BY event.occurred_at, event.id
        FOR UPDATE OF delivery SKIP LOCKED
        LIMIT 1`,
      [tenantId]
    );
    const event = claimed.rows[0];
    if (event === undefined) return { status: "idle" };

    await client.query(
      `UPDATE bm.outbox_deliveries
          SET status = 'processing', attempt_count = attempt_count + 1,
              locked_at = transaction_timestamp(), last_error = NULL
        WHERE tenant_id = $1 AND event_id = $2 AND consumer = 'foundation-worker'`,
      [tenantId, event.event_id]
    );

    if (event.event_type !== "internal.foundation.test.v1") {
      const error = `Unsupported foundation event type: ${event.event_type}`;
      await client.query(
        `UPDATE bm.outbox_deliveries
            SET status = 'failed', last_error = $3
          WHERE tenant_id = $1 AND event_id = $2 AND consumer = 'foundation-worker'`,
        [tenantId, event.event_id, error]
      );
      return { status: "failed", eventId: event.event_id, error };
    }

    await client.query(
      `INSERT INTO bm.consumer_effects (tenant_id, consumer, event_id, effect)
       VALUES ($1, 'foundation-worker', $2, $3::jsonb)
       ON CONFLICT DO NOTHING`,
      [tenantId, event.event_id, JSON.stringify({ handled: true, payload: event.payload })]
    );
    await client.query(
      `UPDATE bm.outbox_deliveries
          SET status = 'processed', processed_at = transaction_timestamp()
        WHERE tenant_id = $1 AND event_id = $2 AND consumer = 'foundation-worker'`,
      [tenantId, event.event_id]
    );
    return { status: "processed", eventId: event.event_id };
  });
}

