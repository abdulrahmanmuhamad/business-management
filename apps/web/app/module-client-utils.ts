"use client";
import { markFieldErrors, submittingForm } from "./field-errors-client";
import { currentSubmission } from "./form-session";
import { useEffect, useState } from "react";
import type { SupportAuthority } from './support-authority';
import { announceChange } from './refresh-signal';
import { composeMessage, errorFamily, retryAfterSeconds, saveOutcome, type ErrorFamily, type SaveOutcome } from './api-errors';

export type ApiState = { readonly tone: "idle" | "success" | "error"; readonly message: string };
export type ApiRecord = Record<string, unknown>;
export type PageResult<T extends ApiRecord = ApiRecord> = {
  readonly items?: readonly T[];
  readonly next_cursor?: string | null;
  readonly [key: string]: unknown;
};

export const idleState: ApiState = { tone: "idle", message: "" };
const uncertainCommands = new Map<string, string>();

export interface ApiErrorDetails {
  /** Server error code (INVALID_FIELDS, STATE_CONFLICT, MONTH_CLOSED, …) when the reply had one. */
  readonly code?: string | undefined;
  /** The attempt reference (x-bm-request-id) for this network attempt. Not the financial command key. */
  readonly requestId?: string | undefined;
  readonly retryAfterSeconds?: number | undefined;
  /** Per-field messages when the server returned them (`fields: { name: message }`). */
  readonly fieldErrors?: Readonly<Record<string, string>> | undefined;
  readonly method?: string | undefined;
  /** For a save: the idempotency key that a retry must reuse. */
  readonly idempotencyKey?: string | undefined;
  /** The server's own message, before the next step and reference were added. */
  readonly serverMessage?: string | undefined;
}

/**
 * FX-02: additive. `new ApiRequestError(message, status)` and `.message` / `.status` behave as before; the details are
 * optional. status 0 means no answer arrived (transport failure).
 */
export class ApiRequestError extends Error {
  readonly details: ApiErrorDetails;
  constructor(message: string, readonly status: number, details: ApiErrorDetails = {}) { super(message); this.name = "ApiRequestError"; this.details = details; }
  get code(): string | undefined { return this.details.code; }
  get requestId(): string | undefined { return this.details.requestId; }
  get family(): ErrorFamily { return errorFamily({ status: this.status, code: this.details.code }); }
  /** A save that may have been committed ("unknown") versus one the server definitely refused. */
  get outcome(): SaveOutcome { return saveOutcome({ status: this.status, method: this.details.method }); }
}

/**
 * FX-02: no answer arrived (connection dropped, server unreachable). It stays a TypeError, exactly like the browser's
 * own fetch failure, so every existing caller keeps classifying it as an uncertain outcome (never as a refusal); it
 * additionally carries the attempt reference, the method and the idempotency key that a retry must reuse.
 */
export class ApiTransportError extends TypeError {
  readonly details: ApiErrorDetails;
  readonly status = 0;
  constructor(message: string, details: ApiErrorDetails) { super(message); this.name = "ApiTransportError"; this.details = details; }
  get requestId(): string | undefined { return this.details.requestId; }
  get family(): ErrorFamily { return "transport"; }
  get outcome(): SaveOutcome { return saveOutcome({ status: 0, method: this.details.method }); }
}

/** A new attempt reference for one network attempt (sent as x-bm-request-id; echoed by the server). */
export function attemptId(): string { return globalThis.crypto.randomUUID(); }

function fieldErrorsOf(payload: unknown): Readonly<Record<string, string>> | undefined {
  const fields = (payload as { fields?: unknown } | null)?.fields;
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return undefined;
  const entries = Object.entries(fields as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string" && /^[A-Za-z0-9_.]{1,64}$/u.test(entry[0]));
  return entries.length === 0 ? undefined : Object.fromEntries(entries.slice(0, 50));
}

/** FX-02 / OP-04: the last few failed attempts on this page, so "Report a problem" can attach their references. */
export const recentProblems: { reference: string; status: number; idempotencyKey?: string | undefined }[] = [];
function rememberProblem(reference: string, status: number, idempotencyKey?: string) {
  recentProblems.unshift({ reference, status, idempotencyKey });
  recentProblems.splice(5);
}

function replyError(response: Response, payload: Record<string, unknown>, method: string, requestId: string, idempotencyKey?: string): ApiRequestError {
  const serverMessage = typeof payload.message === "string" ? payload.message : `Request failed with ${response.status}.`;
  const code = typeof payload.code === "string" ? payload.code : undefined;
  const echoed = response.headers.get("x-bm-request-id");
  const reference = echoed !== null && /^[0-9a-f-]{36}$/u.test(echoed) ? echoed : requestId;
  const retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
  const facts = { status: response.status, code, retryAfterSeconds: retryAfter, method };
  if (response.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("bm:signed-out"));
  if (response.status >= 409 || response.status === 0) rememberProblem(reference, response.status, idempotencyKey);
  const fieldErrors = fieldErrorsOf(payload);
  // FX-02: a refused write marks the named fields on the form that was submitted and focuses the first one.
  if (method !== "GET" && fieldErrors !== undefined) markFieldErrors(submittingForm(), fieldErrors);
  return new ApiRequestError(composeMessage(serverMessage, facts, reference), response.status,
    { code, requestId: reference, retryAfterSeconds: retryAfter, fieldErrors, method, serverMessage, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) });
}

function transportError(error: unknown, method: string, requestId: string, idempotencyKey?: string): unknown {
  // An abort (support access ended, page left) is not a transport failure; keep it as it was.
  if (error instanceof DOMException && error.name === "AbortError") return error;
  if (!(error instanceof TypeError)) return error;
  const facts = { status: 0, method };
  // The browser's own wording ("Failed to fetch", "Load failed") stays first, as before; the next step follows it.
  rememberProblem(requestId, 0, idempotencyKey);
  const original = error.message.trim();
  const serverMessage = original === "" ? (saveOutcome(facts) === "unknown" ? "No answer from the server." : "Could not reach the server.") : /[.!?]$/u.test(original) ? original : `${original}.`;
  return new ApiTransportError(composeMessage(serverMessage, facts, requestId), { requestId, method, serverMessage, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) });
}

/** FX-02: the field problems a refused write named, by request field name ({} when there are none). */
export function serverFieldErrors(error: unknown): Readonly<Record<string, string>> {
  return error instanceof ApiRequestError ? error.details.fieldErrors ?? {} : {};
}

export function idempotencyKey(prefix: string): string {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

export function toInstant(value: string): string | null {
  if (value.trim() === "") return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Calendar date "now" in the given IANA timezone (the location's), else the device's local date. Never UTC. */
export function today(timezone?: string, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      ...(timezone === undefined || timezone === "" ? {} : { timeZone: timezone }),
      calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(now);
  } catch {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }
}

/** The location's IANA time zone once loaded (undefined until then, or when unreadable). */
export function useLocationTimezone(locationId: string): string | undefined {
  const [loaded, setLoaded] = useState<{ readonly id: string; readonly zone: string } | null>(null);
  useEffect(() => {
    if (locationId === "") return;
    let live = true;
    void apiGet<{ timezone?: unknown }>(`/api/v1/locations/${locationId}/about`).then(
      about => { if (live && typeof about.timezone === "string") setLoaded({ id: locationId, zone: about.timezone }); },
      () => undefined);
    return () => { live = false; };
  }, [locationId]);
  return loaded?.id === locationId ? loaded.zone : undefined;
}

export function moneyMinorUnits(decimal: string): string | null {
  // People type "$1,250.00"; accept a leading dollar sign and thousands commas.
  const trimmed = decimal.trim().replace(/^\$\s*/u, "").replace(/,(?=\d{3}(?:\D|$))/gu, "");
  const match = /^(0|[1-9]\d{0,15})(?:\.(\d{0,2}))?$/u.exec(trimmed);
  if (match === null) return null;
  const dollars = match[1] ?? "0";
  const cents = (match[2] ?? "").padEnd(2, "0");
  const combined = `${dollars}${cents}`.replace(/^0+(?=\d)/u, "");
  return combined === "0" ? null : combined;
}

export function quantityText(value: string): string | null {
  const trimmed = value.trim();
  return /^(0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/u.test(trimmed) ? trimmed : null;
}

export function displayMoney(value: unknown): string {
  const money = value as { readonly currency?: unknown; readonly minor_units?: unknown } | null;
  if (money == null || typeof money.currency !== "string" || typeof money.minor_units !== "string") return "Restricted";
  const sign = money.minor_units.startsWith("-") ? "-" : "";
  const raw = sign === "" ? money.minor_units : money.minor_units.slice(1);
  const padded = raw.padStart(3, "0");
  return `${sign}${money.currency} ${groupThousands(padded.slice(0, -2))}.${padded.slice(-2)}`;
}

/** "1234567" -> "1,234,567" without converting to a number (amounts can exceed 2^53). */
export function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
}

/**
 * Dollars typed by a person ("$1,234.5", "-20", "0") to exact cents as a string, or null when it is not an amount.
 * Unlike moneyMinorUnits it allows zero and negative values, for totals copied from a printed report.
 */
export function dollarsToMinorUnits(text: string): string | null {
  const cleaned = text.trim().replace(/^\$/u, "").replace(/^(-)\$/u, "$1").replace(/,/gu, "");
  const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/u.exec(cleaned);
  if (match === null) return null;
  const digits = `${match[2]}${(match[3] ?? "").padEnd(2, "0")}`.replace(/^0+(?=\d)/u, "");
  return digits === "0" ? "0" : `${match[1] ?? ""}${digits}`;
}

/** Exact cents to the plain dollars text used in an input ("-123456" -> "-1234.56"). */
export function minorUnitsToDollars(minor: string): string {
  const sign = minor.startsWith("-") ? "-" : "";
  const padded = (sign ? minor.slice(1) : minor).padStart(3, "0");
  return `${sign}${padded.slice(0, -2)}.${padded.slice(-2)}`;
}

export function shortId(value: unknown): string {
  return typeof value === "string" && value.length >= 8 ? value.slice(0, 8) : "unknown";
}

export function displayDateTime(value: unknown): string {
  if (typeof value !== "string") return "";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString() : value;
}

export function valueOf(record: ApiRecord, key: string): string {
  const value = record[key];
  if (value === null || value === undefined) return "";
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : JSON.stringify(value);
}

export async function apiGet<T = unknown>(path: string, authority?: SupportAuthority,notificationContext?:string): Promise<T> {
  authority?.assertActive();
  const requestId = attemptId();
  let response: Response;
  try {
    response = await fetch(path, { cache: "no-store", headers: { "x-bm-request-id": requestId, ...(notificationContext?{'x-bm-notification-context':notificationContext}:{}) }, ...(authority ? { signal: authority.signal } : {}) });
  } catch (error) { throw transportError(error, "GET", requestId); }
  authority?.response(path, response.status);
  const payload = await response.json().catch(() => ({}));
  authority?.assertActive();
  if (!response.ok) throw replyError(response, payload as Record<string, unknown>, "GET", requestId);
  return payload as T;
}

export const LARGE_AMOUNT_MINOR_UNITS = 200000n;
const limitText = (minor: bigint) => `$${(Number(minor) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
let largeAmountConfirmationPending = false;

/**
 * Amounts above $2,000 need a manager, partner or owner to confirm. Returns false (with a message) when this
 * person cannot confirm or declines; otherwise arms the next apiSend with the confirmation header.
 */
export async function confirmLargeAmount(minorUnits: string, canConfirm: boolean, limitMinorUnits: bigint = LARGE_AMOUNT_MINOR_UNITS, ask?: (message: string) => Promise<boolean>): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!/^[1-9][0-9]{0,18}$/u.test(minorUnits) || BigInt(minorUnits) <= limitMinorUnits) return { ok: true };
  if (!canConfirm) return { ok: false, message: `This amount is above ${limitText(limitMinorUnits)}. Ask a manager or the owner to enter or confirm it.` };
  const proceed = ask ? await ask(`This amount is above ${limitText(limitMinorUnits)}. Confirm that it is correct and save it?`) : false;
  if (!proceed) return { ok: false, message: "Large amount not saved. Check the amount, then confirm to save." };
  largeAmountConfirmationPending = true;
  return { ok: true };
}

/** The location's saved large-amount limit in minor units (the default when it cannot be read). */
export async function loadLargeLimit(locationId: string): Promise<bigint> {
  try {
    const value = await apiGet<{ large_amount_minor_units?: unknown }>(`/api/v1/locations/${locationId}/amount-limit`);
    return typeof value.large_amount_minor_units === "string" && /^[1-9][0-9]{0,15}$/u.test(value.large_amount_minor_units)
      ? BigInt(value.large_amount_minor_units) : LARGE_AMOUNT_MINOR_UNITS;
  } catch { return LARGE_AMOUNT_MINOR_UNITS; }
}

/**
 * FX-07: a financial save that must be recoverable after a lost response or a reload. Before the command is sent, its
 * exact method, path, body and key are recorded server-side as a prepared intent (a preparation, not a commit). If that
 * record cannot be made, nothing is sent. Afterwards the intent is marked confirmed or refused; an unknown outcome stays
 * open, and the recovery panel re-sends the SAME command with the SAME key.
 */
export interface SendOptions { readonly intent?: { readonly kind: string; readonly locationId: string } }
/**
 * FX-07: send options that record the original command for a location-scoped write, taking the location from the
 * write's own path (`/api/v1/locations/<id>/...`). A path without one gets no intent (the write is sent as before).
 */
/** FX-07: send options for a write whose location is known from its record. No valid id: no intent (sent as before). */
export function intentAt(kind: string, locationId: unknown): SendOptions | undefined {
  return typeof locationId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(locationId) ? { intent: { kind, locationId } } : undefined;
}
export function intentFor(kind: string, path: string): SendOptions | undefined {
  const match = /\/api\/v1\/locations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/iu.exec(path);
  return match?.[1] === undefined ? undefined : { intent: { kind, locationId: match[1] } };
}

/**
 * The outcome of a finished save is recorded in the background. A next save in the SAME scope (author + location +
 * form) waits for that record first, so the database's one-unresolved-save rule (migration 240) never mistakes a save
 * that has already been confirmed or refused for one still in doubt. Bounded: after 5 s the next preparation goes ahead
 * and the server answers for itself.
 */
const resolving = new Map<string, Promise<void>>();
const scopeOf = (intent: NonNullable<SendOptions["intent"]>) => `${intent.locationId}\0${intent.kind}`;

async function prepareIntent(intent: NonNullable<SendOptions["intent"]>, method: string, path: string, body: unknown, key: string, confirmLarge: boolean): Promise<string> {
  const earlier = resolving.get(scopeOf(intent));
  if (earlier !== undefined) await Promise.race([earlier, new Promise((resolve) => setTimeout(resolve, 5000))]);
  const requestId = attemptId();
  let response: Response;
  try {
    response = await fetch("/api/v1/me/submission-intents", { method: "POST", headers: { "content-type": "application/json; charset=utf-8", "x-bm-request-id": requestId },
      body: JSON.stringify({ location_id: intent.locationId, kind: intent.kind, method, path, body, idempotency_key: key, confirm_large: confirmLarge }) });
  } catch {
    throw new ApiRequestError("Not sent: the app could not reach the server, so nothing was saved. Check your connection and try again.", 0, { requestId, method: "GET", serverMessage: "Not sent." });
  }
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  // FX-07 (7 Dec 2026): a save is never sent without its recovery record. Any refusal, or an answer without a record,
  // stops it here with nothing sent, so a lost answer can always be finished from "Saves to check".
  if (response.ok && typeof payload.id === "string" && payload.recorded !== false) return payload.id;
  const reason = response.status === 404 ? "this save cannot be protected for you at this location"
    : response.status === 400 || response.status === 422 || response.ok ? "this form could not be prepared. Reload the page and try again"
    : typeof payload.message === "string" ? payload.message : "the save could not be prepared";
  // Answered as a refusal of this save (409), never as lost access to the page: the form keeps its typing and its message.
  const asRefusal = response.ok || [400, 404, 422].includes(response.status);
  throw replyError(asRefusal ? new Response(null, { status: 409 }) : response,
    { ...payload, code: asRefusal ? "NOT_PREPARED" : payload.code, message: `Not sent: ${reason}. Nothing was saved.` }, "GET", requestId);
}

/** Record the original command's answer on its intent. Best effort: an intent left open is checked again from the recovery panel. */
export function resolveIntent(id: string, outcome: "confirmed" | "refused" | "dismissed", status: number | null, intent?: NonNullable<SendOptions["intent"]>): Promise<void> {
  const done = fetch(`/api/v1/me/submission-intents/${id}`, { method: "PATCH", headers: { "content-type": "application/json; charset=utf-8", "x-bm-request-id": attemptId() },
    body: JSON.stringify({ outcome, status }) }).then(() => undefined, () => undefined);
  if (intent !== undefined) {
    const scope = scopeOf(intent);
    resolving.set(scope, done);
    void done.then(() => { if (resolving.get(scope) === done) resolving.delete(scope); });
  }
  return done;
}
export const intentOpenedEvent = "bm:intent-open";

export async function apiSend<T = unknown>(path: string, method: "POST" | "PATCH" | "PUT" | "DELETE", body: unknown, key: string, authority?: SupportAuthority,notificationContext?:string, options?: SendOptions): Promise<T> {
  authority?.assertActive();
  // FX-06: the kept-form submission this save belongs to (if any), so only that form forgets its typing on success.
  const submission = currentSubmission();
  const serialized = JSON.stringify(body);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${method}\0${path}\0${serialized}${notificationContext?`\0${notificationContext}`:''}`));
  const command = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  authority?.assertActive();
  const commands = authority?.uncertainCommands ?? uncertainCommands;
  const retryKey = commands.get(command) ?? key;
  commands.set(command, retryKey);
  let response: Response;
  const sendLargeConfirmation = largeAmountConfirmationPending;
  largeAmountConfirmationPending = false;
  // FX-07: the original command is recorded before it is sent (never under a support session).
  const intentId = options?.intent !== undefined && authority === undefined ? await prepareIntent(options.intent, method, path, body, retryKey, sendLargeConfirmation) : null;
  // FX-02: each attempt has its own reference; the idempotency key stays the same for the same submission.
  let requestId = attemptId();
  let payload: unknown;
  // Review H1: a refused money or access change asks for the passkey once, then the same request goes again.
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(path, {
        method,
        headers: { "content-type": "application/json; charset=utf-8", "idempotency-key": retryKey, "x-bm-request-id": requestId,...(notificationContext?{'x-bm-notification-context':notificationContext}:{}), ...(sendLargeConfirmation?{'x-bm-confirm-large-amount':'yes'}:{}) },
        body: serialized,
        ...(authority ? { signal: authority.signal } : {})
      });
    } catch (error) {
      // No answer: the outcome is unknown. The key stays reserved for this exact submission (never a new one).
      if (intentId !== null && typeof window !== "undefined") window.dispatchEvent(new Event(intentOpenedEvent));
      throw transportError(error, method, requestId, retryKey);
    }
    authority?.response(path, response.status);
    payload = await response.json().catch(() => ({}));
    authority?.assertActive();
    if (attempt > 0 || authority !== undefined || !passkeyRequired(response.status, payload)) break;
    const confirmed = await confirmWithPasskey();
    if (!confirmed.ok) {
      commands.delete(command);
      if (intentId !== null) void resolveIntent(intentId, "refused", response.status, options?.intent);
      throw new ApiRequestError(confirmed.message, 403, { requestId, method, serverMessage: confirmed.message, idempotencyKey: retryKey });
    }
    requestId = attemptId();
  }
  if (!response.ok) {
    if (response.status < 500) commands.delete(command);
    if (intentId !== null) {
      // Recorded in the background: the form's own error handling must not wait for it.
      if (response.status < 500) void resolveIntent(intentId, "refused", response.status, options?.intent);
      else if (typeof window !== "undefined") window.dispatchEvent(new Event(intentOpenedEvent));
    }
    throw replyError(response, payload as Record<string, unknown>, method, requestId, retryKey);
  }
  commands.delete(command);
  // Recorded in the background: the form resets for the next entry at once (hosted run 47501263719 showed a late reset
  // wiping the next entry's choice while this waited).
  if (intentId !== null) void resolveIntent(intentId, "confirmed", response.status, options?.intent);
  // Setup boxes show who changed them last (owner, 18 Nov 2026); they reload after any saved change.
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(savedChangeEvent, { detail: { submission } }));
  // Audit UXN-03: every live view on this page and in other tabs checks again after a committed save.
  announceChange();
  return payload as T;
}
export const savedChangeEvent = "bm:saved-change";

/** Review H1: the server's "confirm with your passkey" refusal (403 PASSKEY_REQUIRED). */
export function passkeyRequired(status: number, payload: unknown): boolean {
  if (status !== 403 || payload === null || typeof payload !== "object") return false;
  const reply = payload as { code?: unknown; error?: unknown };
  return reply.code === "PASSKEY_REQUIRED" || reply.error === "passkey_required";
}

export const PASSKEY_MISSING_MESSAGE = "This change needs your passkey (fingerprint or face). If this device has no passkey for your account yet, add one in Account, Security, then try again.";

/** Signs in again with a passkey (the same account), so the next request counts as confirmed for 10 minutes. */
export async function confirmWithPasskey(): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const { authClient } = await import("../lib/auth-client");
    const before = await authClient.getSession().catch(() => null);
    const signed = await authClient.signIn.passkey();
    if (signed.error !== null) return { ok: false, message: PASSKEY_MISSING_MESSAGE };
    const was = before?.data?.user?.id, now = (signed.data as { user?: { id?: unknown } } | null)?.user?.id;
    if (was !== undefined && now !== undefined && was !== now) {
      if (typeof window !== "undefined") window.setTimeout(() => window.location.reload(), 1500);
      return { ok: false, message: "That passkey belongs to another account, so nothing was saved. The page will reload signed in as that account." };
    }
    return { ok: true };
  } catch {
    return { ok: false, message: PASSKEY_MISSING_MESSAGE };
  }
}

export async function uploadEvidenceContent(path: string, file: File, key: string): Promise<unknown> {
  const response = await fetch(path, {
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "idempotency-key": key,
      "x-bm-request-id": attemptId()
    },
    body: file
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof payload.message === "string" ? payload.message : `Upload failed with ${response.status}.`;
    throw new Error(message);
  }
  return payload;
}

export async function sha256Hex(file: File): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
