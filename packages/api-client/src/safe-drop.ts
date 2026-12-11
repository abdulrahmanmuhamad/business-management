import { isSafeDropInstant, parseSafeDropCreate } from "@bm/domain";
import { ApiClientError, type BusinessApiClient, clientId, commandKey, type ReplyDecoder } from "./transport.js";

export interface OriginalSafeDrop {
  readonly tenantId: string;
  readonly locationId: string;
  readonly key: string;
  readonly bodyJson: string;
  readonly confirmLarge: boolean;
}
export interface PreparedSafeDrop { readonly intentId: string; readonly command: OriginalSafeDrop }

/** Uses the same parser and exact minor-unit strings as the canonical server.
 * This captures intent; it cannot grant permission or commit financial history. */
export function originalSafeDrop(input: {
  readonly tenantId: string; readonly locationId: string; readonly key: string;
  readonly body: unknown; readonly confirmLarge?: boolean;
}): OriginalSafeDrop {
  const bodyJson = JSON.stringify(input.body);
  if (bodyJson === undefined || parseSafeDropCreate(JSON.parse(bodyJson)) === null) throw new TypeError("Safe Drop fields are invalid.");
  return Object.freeze({ tenantId: clientId(input.tenantId), locationId: clientId(input.locationId),
    key: commandKey(input.key), bodyJson, confirmLarge: input.confirmLarge === true });
}
export class CommandNotSentError extends Error {
  readonly commandSent = false;
  readonly outcome = "not_a_save" as const;
  constructor(readonly status: number, readonly code: string) {
    super("The original intent could not be prepared. The financial command was not sent.");
    this.name = "CommandNotSentError";
  }
}
function snapshot(command: OriginalSafeDrop): OriginalSafeDrop {
  return originalSafeDrop({ tenantId: command.tenantId, locationId: command.locationId, key: command.key,
    body: JSON.parse(command.bodyJson), confirmLarge: command.confirmLarge });
}
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Missing receipt.");
  return value as Record<string, unknown>;
}

/** No automatic retry. Preparation must be acknowledged before the canonical
 * command is sent. Lost responses leave its server-side original intent open. */
export async function prepareSafeDrop(client: BusinessApiClient, command: OriginalSafeDrop, signal?: AbortSignal): Promise<PreparedSafeDrop> {
  const captured = snapshot(command);
  let id: string;
  try { id = await client.call("prepareIntent", { body: { location_id: captured.locationId, kind: "operations.safe-drop", method: "POST",
    path: `/api/v1/locations/${captured.locationId}/safe-drops`, body: JSON.parse(captured.bodyJson), idempotency_key: captured.key,
    confirm_large: captured.confirmLarge }, ...(signal === undefined ? {} : { signal }) }, value => {
      const row = record(value);
      if (typeof row.id !== "string" || row.recorded === false || row.state !== "prepared" || !isSafeDropInstant(row.created_at)) throw new TypeError("Missing active protected intent.");
      return clientId(row.id);
    }); } catch (error) {
      throw new CommandNotSentError(error instanceof ApiClientError ? error.status : 0, error instanceof ApiClientError ? error.code : "NOT_PREPARED");
    }
  const prepared = Object.freeze({ intentId: id, command: captured });
  phases.set(prepared, { client, phase: "ready", uncertain: false });
  return prepared;
}

export class OriginalCommandUncertainError extends ApiClientError {
  override readonly outcome = "unknown" as const;
  constructor(attempt: ApiClientError) {
    super(attempt.status, attempt.method, attempt.code, attempt.retryAfter);
    this.name = "OriginalCommandUncertainError";
    this.message = "The original command still needs confirmation.";
  }
}
const phases = new WeakMap<PreparedSafeDrop, { readonly client: BusinessApiClient; readonly phase: "ready" | "sending" | "terminal"; readonly uncertain: boolean }>();

async function resolve(client: BusinessApiClient, id: string, outcome: "confirmed" | "refused", status: number | null): Promise<boolean> {
  try {
    return await client.call("resolveIntent", { parameters: { intentId: id }, body: { outcome, status } }, value => {
      const row = record(value); if (row.id !== id || row.state !== outcome) throw new TypeError("Receipt not confirmed."); return true;
    });
  } catch { return false; }
}

/** Reuse this same prepared object to recover. Never rebuild it from current UI
 * selection, replace its key, or regard a missing answer as a rejected save. */
export async function sendPreparedSafeDrop<T>(client: BusinessApiClient, prepared: PreparedSafeDrop, decode: ReplyDecoder<T>, signal?: AbortSignal): Promise<{
  readonly value: T; readonly recoveryReceipt: "recorded" | "pending";
}> {
  const state = phases.get(prepared);
  if (state === undefined || state.client !== client) throw new CommandNotSentError(409, "INTENT_NOT_PREPARED");
  if (state.phase !== "ready") throw new CommandNotSentError(409, state.phase === "sending" ? "COMMAND_IN_PROGRESS" : "COMMAND_FINISHED");
  const command = prepared.command, intentId = prepared.intentId;
  clientId(intentId);
  let value: T;
  phases.set(prepared, { client, phase: "sending", uncertain: state.uncertain });
  try {
    value = await client.call("createSafeDrop", { parameters: { locationId: command.locationId }, body: JSON.parse(command.bodyJson), key: command.key, confirmLarge: command.confirmLarge,
      ...(signal === undefined ? {} : { signal }) }, decode);
  } catch (error) {
    if (error instanceof ApiClientError && error.outcome === "refused" && !state.uncertain) {
      phases.set(prepared, { client, phase: "terminal", uncertain: false });
      await resolve(client, intentId, "refused", error.status);
    } else phases.set(prepared, { client, phase: "ready", uncertain: true });
    if (state.uncertain && error instanceof ApiClientError && error.outcome === "refused") throw new OriginalCommandUncertainError(error);
    throw error;
  }
  phases.set(prepared, { client, phase: "terminal", uncertain: false });
  return { value, recoveryReceipt: await resolve(client, intentId, "confirmed", 201) ? "recorded" : "pending" };
}
