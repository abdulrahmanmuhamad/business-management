import { authenticatedContext } from "../../../../../lib/server-context";
import { failureStatus, failureText } from "../../../../../lib/quickbooks";

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const monthPattern = /^\d{4}-(0[1-9]|1[0-2])-01$/u;
export const noStore = { "cache-control": "no-store, private", "x-content-type-options": "nosniff" } as const;
export const reply = (status: number, body: object) => Response.json(body, { status, headers: noStore });
export const fail = (error: unknown) => reply(failureStatus(error), { message: failureText(error) });

/** The signed-in session id, or null. */
export async function sessionOf(): Promise<string | null> {
  const current = await authenticatedContext();
  return current === null ? null : current.session.session.id;
}

export async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return null;
  const text = await request.text();
  if (text.length > 200_000) return null;
  try { const v = JSON.parse(text) as unknown; return typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
}
