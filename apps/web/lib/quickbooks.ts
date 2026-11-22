import {
  beginQuickbooksSend, databaseErrorCode, databaseErrorConstraint, endQuickbooksSend, noteQuickbooksExport, noteQuickbooksPlan, quickbooksPlanShown, readQuickbooksExport,
  readQuickbooksKeys, readQuickbooksSource, saveQuickbooksEntry, saveQuickbooksTokens, type QbRevoke
} from "@bm/database";
import {
  buildJournal, changeOnly, connectionApi, journalCsv, openQuickbooks, QuickbooksError, QuickbooksNeedsApproval, quickbooksEndpoints, resolveEntries, revokeToken,
  sendMonth, type QbSettings, type QbSource, type ResolvedEntry
} from "@bm/integrations";
import { policyPool } from "./server-context";

/** QuickBooks Online for the web app (owner, 21 Nov 2026; migration 172). */

/** The key that encrypts the Intuit secret and the company tokens (the worker gets the same value). */
export function quickbooksSecret(): string {
  const s = process.env.QUICKBOOKS_KEY_SECRET ?? process.env.BETTER_AUTH_SECRET;
  if (s === undefined || s.length < 16) throw new Error("The QuickBooks encryption secret is missing.");
  return s;
}
export const quickbooksUrls = () => quickbooksEndpoints(process.env);
export function appOrigin(): string {
  const o = process.env.BETTER_AUTH_URL ?? "http://localhost:3100";
  return new URL(o).origin;
}
export const redirectUri = () => `${appOrigin()}/api/v1/quickbooks/callback`;
/** The addresses the owner pastes into Intuit's developer portal. */
export const intuitAddresses = () => [
  { label: "Redirect URI", url: redirectUri() },
  { label: "Launch URL", url: `${appOrigin()}/accountant/quickbooks` },
  { label: "Disconnect URL", url: `${appOrigin()}/quickbooks/disconnected` },
  { label: "Privacy policy", url: `${appOrigin()}/legal/privacy` },
  { label: "End-user license (terms)", url: `${appOrigin()}/legal/terms` }
];

export const monthEnd = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
export const monthName = (month: string) => new Date(`${month.slice(0, 7)}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

export interface SourceWithSettings extends QbSource { readonly settings: QbSettings | null; readonly month: { readonly over: boolean; readonly closed: boolean } }
export async function monthSource(sessionId: string, locationId: string, month: string): Promise<SourceWithSettings> {
  return await readQuickbooksSource(policyPool(), sessionId, locationId, month, monthEnd(month)) as unknown as SourceWithSettings;
}
export const settingsOf = (s: SourceWithSettings): QbSettings => s.settings ?? { entry_per: "day", accounts: {} };

/** Tells QuickBooks to forget the given connections (best effort). */
export async function revokeAll(items: readonly (Partial<QbRevoke> | null | undefined)[]): Promise<void> {
  for (const r of items) {
    if (!r?.refresh_enc || !r.client_id || !r.client_secret_enc) continue;
    try {
      await revokeToken(fetch, quickbooksUrls(), r.client_id, openQuickbooks(quickbooksSecret(), r.client_secret_enc), openQuickbooks(quickbooksSecret(), r.refresh_enc));
    } catch { /* the connection is already gone here */ }
  }
}

/** The API client for a location's company, for the signed-in accountant. */
export async function accountantApi(sessionId: string, locationId: string) {
  const keys = await readQuickbooksKeys(policyPool(), sessionId, locationId);
  if (keys === null || keys.status !== "active") throw new QuickbooksError("This location is not connected to QuickBooks.", 409, "refused");
  return { keys, api: await connectionApi(fetch, quickbooksUrls(), quickbooksSecret(), keys, t => saveQuickbooksTokens(policyPool(), sessionId, keys.connection_id, t)) };
}

/**
 * "Send" / "Send the change": the month's entries to QuickBooks, from the snapshot taken when the send started.
 * A send that would change or delete entries already booked writes nothing and returns the list; it runs when he sends
 * again with that list's hash (and the database confirms he was shown exactly it).
 */
export async function sendForAccountant(sessionId: string, locationId: string, month: string, kind: "month" | "change", approvedPlanHash?: string) {
  const begun = await beginQuickbooksSend(policyPool(), sessionId, locationId, month, kind);
  try {
    const source = begun.source as unknown as SourceWithSettings;
    const { api } = await accountantApi(sessionId, locationId);
    const approved = approvedPlanHash !== undefined && await quickbooksPlanShown(policyPool(), sessionId, locationId, month, approvedPlanHash) ? approvedPlanHash : undefined;
    const result = await sendMonth(api, source, settingsOf(source), begun.entries, (key, qbId, sync, hash, doc) =>
      saveQuickbooksEntry(policyPool(), { sessionId, locationId, connectionId: begun.connection_id, month, key, qbId, sync, hash, doc }), approved);
    if (approved !== undefined && result.updated + result.deleted > 0) await noteQuickbooksPlan(policyPool(), sessionId, locationId, begun.send_id, approved, false);
    const counts = { created: result.created, updated: result.updated, deleted: result.deleted, unchanged: result.unchanged, entries: result.entries, notes: [...result.notes] };
    await endQuickbooksSend(policyPool(), sessionId, locationId, begun.send_id, true, counts, null);
    return { ...counts, needs_approval: false as const };
  } catch (error) {
    if (error instanceof QuickbooksNeedsApproval) {
      await noteQuickbooksPlan(policyPool(), sessionId, locationId, begun.send_id, error.plan.hash, true);
      await endQuickbooksSend(policyPool(), sessionId, locationId, begun.send_id, false, { plan: error.plan }, error.message);
      return { needs_approval: true as const, plan: error.plan, plan_hash: error.plan.hash };
    }
    await endQuickbooksSend(policyPool(), sessionId, locationId, begun.send_id, false, {}, failureText(error)).catch(() => undefined);
    throw error;
  }
}

/** The journal-entry file for a location and month (or only the change since his last file). */
export async function fileForAccountant(sessionId: string, locationId: string, month: string, change: boolean) {
  const source = await monthSource(sessionId, locationId, month);
  // An imported file must not leave employee pay out without saying so (migration 173).
  if (source.payroll_left_out === true) {
    throw new QuickbooksError(`${source.location}: this month has Employee pay payouts and your access does not include Employee pay, so the file would be incomplete. Ask the owner to turn on Employee pay for you.`, 409, "refused");
  }
  const settings = settingsOf(source), journal = buildJournal(source, settings);
  if (journal.needed.length > 0) throw new QuickbooksError(`Type your account names first: ${journal.needed.map(n => n.label).join(", ")}.`, 422, "refused");
  const resolved = resolveEntries(journal.entries, key => ({ name: settings.accounts[key]?.name.trim() ?? "", id: null }));
  const snapshot = Object.fromEntries(resolved.map(e => [e.key, e]));
  let out: ResolvedEntry[] = resolved;
  if (change) {
    const before = await readQuickbooksExport(policyPool(), sessionId, locationId, month);
    if (before === null) throw new QuickbooksError("Download the month's file first.", 409, "refused");
    out = changeOnly(before.entries as Record<string, ResolvedEntry>, resolved);
  }
  await noteQuickbooksExport(policyPool(), sessionId, locationId, month, change ? "change" : "month", snapshot);
  return { csv: journalCsv(out), entries: out.length, location: source.location, notes: journal.notes };
}

/** A plain sentence for anything that went wrong. */
export function failureText(error: unknown): string {
  if (error instanceof QuickbooksError) return error.message;
  const code = databaseErrorCode(error), constraint = databaseErrorConstraint(error);
  if (code === "BM403") return "Your access does not include this.";
  if (code === "BM404") return "That location is not yours to see.";
  if (constraint === "qb_paused") return "Change-only files are paused for now. Sending to QuickBooks and the full month's file still work.";
  if (constraint === "qb_company_not_approved") return "The owner has not approved this QuickBooks company yet. Ask the owner to approve it in Settings → QuickBooks.";
  if (constraint === "qb_payroll_hidden") return "This month has Employee pay payouts your access does not include, so it would be incomplete in QuickBooks. Ask the owner to turn on Employee pay for you.";
  if (constraint === "qb_company_changed") return "The connected company changed. Look again and approve the company shown.";
  if (constraint === "qb_month_open") return "This month is not closed yet. It can be sent once it is closed (36 hours after its last day).";
  if (constraint === "qb_month_reopened") return "This month is reopened. Send it after the owner closes it again.";
  if (constraint === "qb_busy") return "This month is being sent already. Try again in a few minutes.";
  if (constraint === "qb_not_connected") return "This location is not connected to QuickBooks.";
  if (constraint === "qb_app_missing") return "The owner has not set up QuickBooks yet (Settings → QuickBooks).";
  if (constraint === "qb_app_changed") return "The owner changed the QuickBooks keys. Connect again.";
  if (constraint === "qb_state") return "The QuickBooks sign-in took too long. Try Connect again.";
  if (code === "BM422") return "Something in the request was not right. Refresh the page and try again.";
  if (code === "BM409") return "That cannot be done right now. Refresh the page.";
  return "QuickBooks could not be reached. Try again in a moment.";
}
export function failureStatus(error: unknown): number {
  if (error instanceof QuickbooksError) return error.kind === "unavailable" ? 503 : error.status === 422 ? 422 : 409;
  const code = databaseErrorCode(error);
  return code === "BM403" ? 403 : code === "BM404" ? 404 : code === "BM409" ? 409 : code === "BM422" ? 422 : 503;
}
