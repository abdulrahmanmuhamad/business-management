"use client";
import { useEffect, useState } from "react";
import type { SupportAuthority } from './support-authority';
import { announceChange } from './refresh-signal';

export type ApiState = { readonly tone: "idle" | "success" | "error"; readonly message: string };
export type ApiRecord = Record<string, unknown>;
export type PageResult<T extends ApiRecord = ApiRecord> = {
  readonly items?: readonly T[];
  readonly next_cursor?: string | null;
  readonly [key: string]: unknown;
};

export const idleState: ApiState = { tone: "idle", message: "" };
const uncertainCommands = new Map<string, string>();

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "ApiRequestError"; }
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
  const response = await fetch(path, { cache: "no-store", ...(notificationContext?{headers:{'x-bm-notification-context':notificationContext}}:{}), ...(authority ? { signal: authority.signal } : {}) });
  authority?.response(path, response.status);
  const payload = await response.json().catch(() => ({}));
  authority?.assertActive();
  if (!response.ok) {
    const message = typeof payload.message === "string" ? payload.message : `Request failed with ${response.status}.`;
    throw new ApiRequestError(message, response.status);
  }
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

export async function apiSend<T = unknown>(path: string, method: "POST" | "PATCH" | "PUT" | "DELETE", body: unknown, key: string, authority?: SupportAuthority,notificationContext?:string): Promise<T> {
  authority?.assertActive();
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
  try {
    response = await fetch(path, {
      method,
      headers: { "content-type": "application/json; charset=utf-8", "idempotency-key": retryKey,...(notificationContext?{'x-bm-notification-context':notificationContext}:{}), ...(sendLargeConfirmation?{'x-bm-confirm-large-amount':'yes'}:{}) },
      body: serialized,
      ...(authority ? { signal: authority.signal } : {})
    });
  } catch (error) {
    throw error;
  }
  authority?.response(path, response.status);
  const payload = await response.json().catch(() => ({}));
  authority?.assertActive();
  if (!response.ok) {
    if (response.status < 500) commands.delete(command);
    const message = typeof payload.message === "string" ? payload.message : `Request failed with ${response.status}.`;
    throw new ApiRequestError(message, response.status);
  }
  commands.delete(command);
  // Setup boxes show who changed them last (owner, 18 Nov 2026); they reload after any saved change.
  if (typeof window !== "undefined") window.dispatchEvent(new Event(savedChangeEvent));
  // Audit UXN-03: every live view on this page and in other tabs checks again after a committed save.
  announceChange();
  return payload as T;
}
export const savedChangeEvent = "bm:saved-change";

export async function uploadEvidenceContent(path: string, file: File, key: string): Promise<unknown> {
  const response = await fetch(path, {
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "idempotency-key": key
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
