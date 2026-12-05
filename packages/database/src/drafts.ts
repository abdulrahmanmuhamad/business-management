import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/** FX-07 (migration 237): the author's own online drafts and prepared submission intents. */
async function call<T>(pool: DatabasePool, statement: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T }>(statement, [...values]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("No result.");
    return value;
  });
}

export interface DraftScope { readonly sessionId: string; readonly locationId: string; readonly kind: string; readonly scope: string }
export interface SavedDraft { readonly id: string; readonly revision: number; readonly saved_at: string; readonly expires_at: string }
export interface StoredDraft extends SavedDraft { readonly data: Readonly<Record<string, string | boolean>> }

export function saveFormDraft(pool: DatabasePool, input: DraftScope & { readonly data: Readonly<Record<string, string | boolean>>; readonly expectedRevision: number }): Promise<SavedDraft> {
  return call(pool, "SELECT bm.form_draft_save($1,$2,$3,$4,$5::jsonb,$6) AS result", [input.sessionId, input.locationId, input.kind, input.scope, JSON.stringify(input.data), input.expectedRevision]);
}
export function readFormDraft(pool: DatabasePool, input: DraftScope): Promise<{ readonly draft: StoredDraft | null }> {
  return call(pool, "SELECT bm.form_draft_read($1,$2,$3,$4) AS result", [input.sessionId, input.locationId, input.kind, input.scope]);
}
export function discardFormDraft(pool: DatabasePool, input: DraftScope & { readonly expectedRevision: number | null }): Promise<{ readonly discarded: boolean }> {
  return call(pool, "SELECT bm.form_draft_discard($1,$2,$3,$4,$5) AS result", [input.sessionId, input.locationId, input.kind, input.scope, input.expectedRevision]);
}

export interface IntentInput {
  readonly sessionId: string; readonly locationId: string; readonly kind: string; readonly method: string; readonly path: string;
  readonly body: unknown; readonly idempotencyKey: string; readonly confirmLarge: boolean;
}
export function prepareSubmissionIntent(pool: DatabasePool, input: IntentInput): Promise<{ readonly id: string; readonly state: string; readonly created_at: string }> {
  return call(pool, "SELECT bm.submission_intent_prepare($1,$2,$3,$4,$5,$6::jsonb,$7,$8) AS result",
    [input.sessionId, input.locationId, input.kind, input.method, input.path, JSON.stringify(input.body), input.idempotencyKey, input.confirmLarge]);
}
export function resolveSubmissionIntent(pool: DatabasePool, input: { readonly sessionId: string; readonly id: string; readonly outcome: "confirmed" | "refused" | "dismissed"; readonly status: number | null }): Promise<{ readonly id: string; readonly state: string }> {
  return call(pool, "SELECT bm.submission_intent_resolve($1,$2,$3,$4) AS result", [input.sessionId, input.id, input.outcome, input.status]);
}
export interface OpenIntent {
  readonly id: string; readonly location_id: string; readonly location_name: string; readonly form_kind: string; readonly method: string;
  readonly path: string; readonly body: unknown; readonly idempotency_key: string; readonly confirm_large: boolean; readonly created_at: string;
}
export function openSubmissionIntents(pool: DatabasePool, sessionId: string): Promise<{ readonly items: readonly OpenIntent[] }> {
  return call(pool, "SELECT bm.submission_intents_open($1) AS result", [sessionId]);
}
