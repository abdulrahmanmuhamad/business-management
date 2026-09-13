import type { DatabasePool, TenantClient } from "./pool.js";
import { withWorkerTransaction } from "./pool.js";

export interface WorkerRunResult {
  readonly status: "idle" | "processed" | "retryable" | "quarantined";
  readonly eventId?: string;
  readonly error?: string;
}
interface FoundationEvent {
  readonly tenant_id: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly schema_version: number;
  readonly payload: unknown;
  readonly lease_token: string;
  readonly worker_principal: string;
}
// Trusted transactional dependency; never supplied by a job payload.
export type FoundationDeliveryHandler = (
  client: TenantClient, tenantId: string, event: FoundationEvent
) => Promise<void>;

const applyFoundationEffect: FoundationDeliveryHandler = async (client, tenantId, event) => {
  void client;
  void tenantId;
  void event;
};

export async function processOneFoundationDelivery(
  pool: DatabasePool,
  handle: FoundationDeliveryHandler = applyFoundationEffect
): Promise<WorkerRunResult> {
  return withWorkerTransaction(pool, async (client) => {
    const claimed = await client.query<{ result: (
      { readonly status: "idle" } |
      { readonly status: "quarantined"; readonly event_id: string; readonly error: string } |
      ({ readonly status: "claimed" } & FoundationEvent)
    ) }>(
      "SELECT bm.queue_claim_next_foundation_delivery() AS result"
    );
    const event = claimed.rows[0]?.result;
    if (event === undefined || event.status === "idle") return { status: "idle" };
    if (event.status === "quarantined") {
      return { status: "quarantined", eventId: event.event_id, error: event.error };
    }

    const supported = event.event_type === "internal.foundation.test.v1" && event.schema_version === 1;
    let failure = supported ? undefined : "Unsupported foundation event type or schema version.";
    await client.query("SAVEPOINT foundation_effect");
    if (supported) {
      try {
        await handle(client, event.tenant_id, event);
      } catch (error) {
        // Recover SQL transaction state and undo all partial handler effects.
        await client.query("ROLLBACK TO SAVEPOINT foundation_effect");
        failure = error instanceof Error ? error.message.slice(0, 1000) : "Foundation handler failed.";
      }
    }
    await client.query("RELEASE SAVEPOINT foundation_effect");

    if (failure !== undefined) {
      const settled = await client.query<{ status: "retryable" | "quarantined" | null }>(
        "SELECT bm.queue_settle_foundation_delivery_failure($1, $2, $3) AS status",
        [event.event_id, event.lease_token, failure.replaceAll(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 1000)]
      );
      const status = settled.rows[0]?.status;
      if (status !== "retryable" && status !== "quarantined") {
        throw new Error("Foundation delivery capability is no longer active.");
      }
      return { status, eventId: event.event_id, error: failure };
    }
    const settled = await client.query<{ settled: boolean }>(
      "SELECT bm.queue_settle_foundation_delivery_success($1, $2) AS settled",
      [event.event_id, event.lease_token]
    );
    if (settled.rows[0]?.settled !== true) throw new Error("Foundation delivery capability is no longer active.");
    return { status: "processed", eventId: event.event_id };
  });
}
