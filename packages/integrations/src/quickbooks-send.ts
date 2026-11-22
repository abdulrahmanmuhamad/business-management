import {
  openQuickbooks, matchAccounts, QuickbooksApi, QuickbooksError, refreshTokens, sealQuickbooks, sendEntries,
  type QbEndpoints, type QbEnvironment, type SendCounts, type SentBefore
} from "./quickbooks-client.js";
import { buildJournal, qbLineDefs, resolveEntries, type QbSettings, type QbSource } from "./quickbooks-journal.js";

/** A connected company's keys as the database returns them (tokens and the app secret still encrypted). */
export interface QbConnectionKeys {
  readonly connection_id: string; readonly location_id: string; readonly environment: QbEnvironment; readonly realm_id: string;
  readonly access_enc: string; readonly refresh_enc: string; readonly access_expires_at: string | null;
  readonly client_id: string; readonly client_secret_enc: string;
}
export interface SavedTokens { readonly access_enc: string | null; readonly refresh_enc: string | null; readonly access_expires: Date | null; readonly refresh_expires: Date | null; readonly broken: string | null }

/** An API client for the company, refreshing the sign-in first when it is about to run out. */
export async function connectionApi(f: typeof fetch, e: QbEndpoints, secret: string, keys: QbConnectionKeys,
  saveTokens: (t: SavedTokens) => Promise<void>): Promise<QuickbooksApi> {
  let access = openQuickbooks(secret, keys.access_enc);
  const expires = keys.access_expires_at === null ? 0 : Date.parse(keys.access_expires_at);
  if (!(expires > Date.now() + 5 * 60_000)) {
    try {
      const t = await refreshTokens(f, e, keys.client_id, openQuickbooks(secret, keys.client_secret_enc), openQuickbooks(secret, keys.refresh_enc));
      await saveTokens({ access_enc: sealQuickbooks(secret, t.access), refresh_enc: sealQuickbooks(secret, t.refresh), access_expires: t.accessExpires, refresh_expires: t.refreshExpires, broken: null });
      access = t.access;
    } catch (error) {
      if (error instanceof QuickbooksError && error.kind === "auth") {
        await saveTokens({ access_enc: null, refresh_enc: null, access_expires: null, refresh_expires: null, broken: error.message });
      }
      throw error;
    }
  }
  return new QuickbooksApi(f, e.api(keys.environment), keys.realm_id, access);
}

const labelOf = (key: string, source: QbSource) =>
  qbLineDefs.find(d => d.key === key)?.label ?? source.vendors?.find(v => `vendor:${v.id}` === key)?.name ?? key;

/** Builds the month's entries, matches them to his accounts in that company and sends what changed. */
export async function sendMonth(api: QuickbooksApi, source: QbSource, settings: QbSettings, before: Readonly<Record<string, SentBefore>>,
  save: (key: string, qbId: string | null, sync: string, hash: string, doc: string | null) => Promise<void>, approvedPlan?: string):
  Promise<SendCounts & { entries: number; notes: readonly string[] }> {
  if (source.payroll_left_out === true) {
    throw new QuickbooksError("This month has Employee pay payouts your access does not include, so it would be incomplete in QuickBooks. Ask the owner to turn on Employee pay for you.", 409, "refused");
  }
  const journal = buildJournal(source, settings);
  if (journal.needed.length > 0) {
    throw new QuickbooksError(`Match these lines to your accounts first: ${journal.needed.map(n => n.label).join(", ")}.`, 422, "refused");
  }
  const keys = [...new Set(journal.entries.flatMap(e => e.lines.map(l => l.key)))];
  const { found, problems } = keys.length === 0 ? { found: new Map(), problems: [] as string[] } : matchAccounts(await api.accounts(), settings.accounts, keys);
  if (problems.length > 0) {
    throw new QuickbooksError(`These accounts were not found in QuickBooks, are inactive, or are Accounts Payable/Receivable: ${problems.map(k => labelOf(k, source)).join(", ")}.`, 422, "refused");
  }
  const resolved = resolveEntries(journal.entries, k => { const r = found.get(k); return { name: r?.fullName ?? "", id: r?.id ?? null }; });
  const counts = await sendEntries(api, resolved, before, save, approvedPlan);
  return { ...counts, entries: resolved.length, notes: journal.notes };
}
