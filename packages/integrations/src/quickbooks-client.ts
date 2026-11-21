import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { entryHash, type ResolvedEntry } from "./quickbooks-journal.js";

/**
 * QuickBooks Online over Intuit's OAuth 2.0 and Accounting API (owner, 21 Nov 2026). The business's own Intuit app keys
 * (saved by the owner) and each company's tokens are kept encrypted with a key derived from the server secret.
 */

// --- Encryption -----------------------------------------------------------------------------------------------------

function key(secret: string): Buffer {
  if (secret.length < 16) throw new Error("The QuickBooks encryption secret is missing.");
  return Buffer.from(hkdfSync("sha256", secret, "bm-quickbooks", "bm-quickbooks-v1", 32));
}
/** "v1.<base64url(iv | tag | ciphertext)>" */
export function sealQuickbooks(secret: string, plain: string): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}
export function openQuickbooks(secret: string, sealed: string): string {
  if (!sealed.startsWith("v1.")) throw new Error("Unknown QuickBooks key format.");
  const raw = Buffer.from(sealed.slice(3), "base64url");
  if (raw.length < 29) throw new Error("Damaged QuickBooks key.");
  const decipher = createDecipheriv("aes-256-gcm", key(secret), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

// --- Endpoints --------------------------------------------------------------------------------------------------------

export type QbEnvironment = "sandbox" | "production";
export interface QbEndpoints { readonly authorize: string; readonly token: string; readonly revoke: string; readonly api: (env: QbEnvironment) => string }

/**
 * Intuit's addresses. Tests may point everything at a local stand-in with QUICKBOOKS_TEST_ORIGIN, but only when
 * BM_ENV is development, test or ci.
 */
export function quickbooksEndpoints(env: Readonly<Record<string, string | undefined>>): QbEndpoints {
  const test = env.QUICKBOOKS_TEST_ORIGIN;
  if (test !== undefined && test !== "") {
    if (!["development", "test", "ci"].includes(env.BM_ENV ?? "") || !/^http:\/\/127\.0\.0\.1:\d{2,5}$/u.test(test)) {
      throw new Error("QUICKBOOKS_TEST_ORIGIN is only for local tests.");
    }
    return { authorize: `${test}/connect/oauth2`, token: `${test}/oauth2/v1/tokens/bearer`, revoke: `${test}/v2/oauth2/tokens/revoke`, api: () => test };
  }
  return {
    authorize: "https://appcenter.intuit.com/connect/oauth2",
    token: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    revoke: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke",
    api: e => e === "production" ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com"
  };
}

export class QuickbooksError extends Error {
  constructor(message: string, readonly status: number, readonly kind: "auth" | "refused" | "unavailable" | "not_found") { super(message); }
}

type Fetch = typeof fetch;
const timeout = () => AbortSignal.timeout(30_000);

// --- OAuth --------------------------------------------------------------------------------------------------------------

export function authorizeUrl(e: QbEndpoints, clientId: string, redirectUri: string, state: string): string {
  const u = new URL(e.authorize);
  u.search = new URLSearchParams({ client_id: clientId, response_type: "code", scope: "com.intuit.quickbooks.accounting", redirect_uri: redirectUri, state }).toString();
  return u.toString();
}

export interface QbTokens { readonly access: string; readonly refresh: string; readonly accessExpires: Date; readonly refreshExpires: Date | null }

async function tokenCall(f: Fetch, e: QbEndpoints, clientId: string, secret: string, body: Record<string, string>): Promise<QbTokens> {
  let res: Response;
  try {
    res = await f(e.token, { method: "POST", signal: timeout(), headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}` }, body: new URLSearchParams(body).toString() });
  } catch { throw new QuickbooksError("QuickBooks could not be reached.", 0, "unavailable"); }
  const json = await res.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; expires_in?: number; x_refresh_token_expires_in?: number; error?: string };
  if (!res.ok || typeof json.access_token !== "string" || typeof json.refresh_token !== "string") {
    const auth = res.status === 400 || res.status === 401;
    throw new QuickbooksError(json.error === "invalid_grant" ? "The QuickBooks sign-in expired. Connect again." : auth ? "QuickBooks refused the app keys." : "QuickBooks did not answer.",
      res.status, auth ? "auth" : "unavailable");
  }
  const now = Date.now();
  return { access: json.access_token, refresh: json.refresh_token, accessExpires: new Date(now + Math.max(60, Number(json.expires_in ?? 3600) - 120) * 1000),
    refreshExpires: json.x_refresh_token_expires_in ? new Date(now + Number(json.x_refresh_token_expires_in) * 1000) : null };
}
export const exchangeCode = (f: Fetch, e: QbEndpoints, clientId: string, secret: string, code: string, redirectUri: string) =>
  tokenCall(f, e, clientId, secret, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
export const refreshTokens = (f: Fetch, e: QbEndpoints, clientId: string, secret: string, refresh: string) =>
  tokenCall(f, e, clientId, secret, { grant_type: "refresh_token", refresh_token: refresh });

/** Tells QuickBooks to forget a connection. Best effort: a failure does not keep the company connected here. */
export async function revokeToken(f: Fetch, e: QbEndpoints, clientId: string, secret: string, token: string): Promise<boolean> {
  try {
    const res = await f(e.revoke, { method: "POST", signal: timeout(), headers: { accept: "application/json", "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}` }, body: JSON.stringify({ token }) });
    return res.ok;
  } catch { return false; }
}

// --- Accounting API -----------------------------------------------------------------------------------------------------

export interface QbAccountRow { readonly id: string; readonly name: string; readonly fullName: string; readonly type: string; readonly active: boolean }
interface QbFault { Fault?: { Error?: { Message?: string; Detail?: string; code?: string }[] } }

export class QuickbooksApi {
  constructor(private readonly f: Fetch, private readonly base: string, private readonly realm: string, private readonly token: string) {
    if (!/^\d{1,30}$/u.test(realm)) throw new Error("Invalid QuickBooks company.");
  }
  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, query: Record<string, string> = {}): Promise<T> {
    const u = new URL(`${this.base}/v3/company/${this.realm}/${path}`);
    u.search = new URLSearchParams({ minorversion: "75", ...query }).toString();
    let res: Response;
    try {
      res = await this.f(u, { method, signal: timeout(), headers: { accept: "application/json", authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new QuickbooksError("QuickBooks could not be reached.", 0, "unavailable"); }
    const json = await res.json().catch(() => ({})) as T & QbFault;
    const fault = json.Fault?.Error?.[0];
    if (res.ok && fault === undefined) return json;
    const text = [fault?.Message, fault?.Detail].filter(Boolean).join(": ").slice(0, 300) || `QuickBooks answered ${res.status}.`;
    if (res.status === 401) throw new QuickbooksError("The QuickBooks sign-in expired. Connect again.", 401, "auth");
    if (fault?.code === "610" || /not found|deleted/iu.test(text)) throw new QuickbooksError(text, res.status, "not_found");
    throw new QuickbooksError(text, res.status, res.status >= 500 || res.status === 429 ? "unavailable" : "refused");
  }
  async companyName(): Promise<string | null> {
    const r = await this.call<{ CompanyInfo?: { CompanyName?: string } }>("GET", `companyinfo/${this.realm}`);
    return r.CompanyInfo?.CompanyName ?? null;
  }
  async accounts(): Promise<QbAccountRow[]> {
    const out: QbAccountRow[] = [];
    for (let start = 1; start < 5000; start += 1000) {
      const r = await this.call<{ QueryResponse?: { Account?: { Id: string; Name: string; FullyQualifiedName?: string; AccountType: string; Active: boolean }[] } }>(
        "GET", "query", undefined, { query: `select * from Account startposition ${start} maxresults 1000` });
      const rows = r.QueryResponse?.Account ?? [];
      out.push(...rows.map(a => ({ id: a.Id, name: a.Name, fullName: a.FullyQualifiedName ?? a.Name, type: a.AccountType, active: a.Active !== false })));
      if (rows.length < 1000) break;
    }
    return out.sort((x, y) => x.fullName.localeCompare(y.fullName));
  }
  private body(e: ResolvedEntry) {
    return { TxnDate: e.date, DocNumber: e.doc.slice(0, 21), PrivateNote: e.memo.slice(0, 4000),
      Line: e.lines.map(l => ({ Amount: Number((l.cents / 100).toFixed(2)), DetailType: "JournalEntryLineDetail", Description: l.description.slice(0, 4000),
        JournalEntryLineDetail: { PostingType: l.posting, AccountRef: { value: l.accountId ?? "" } } })) };
  }
  async create(e: ResolvedEntry): Promise<{ id: string; sync: string }> {
    const r = await this.call<{ JournalEntry: { Id: string; SyncToken: string } }>("POST", "journalentry", this.body(e));
    return { id: r.JournalEntry.Id, sync: r.JournalEntry.SyncToken };
  }
  /** The journal entry with this number, if one is already there (a send that stopped after QuickBooks saved it). */
  async findByDoc(doc: string): Promise<{ id: string; sync: string } | null> {
    if (!/^[A-Za-z0-9-]{1,21}$/u.test(doc)) return null;
    const r = await this.call<{ QueryResponse?: { JournalEntry?: { Id: string; SyncToken: string }[] } }>("GET", "query", undefined,
      { query: `select Id, SyncToken from JournalEntry where DocNumber = '${doc}'` });
    const row = r.QueryResponse?.JournalEntry?.[0];
    return row ? { id: row.Id, sync: row.SyncToken } : null;
  }
  async read(id: string): Promise<{ id: string; sync: string }> {
    const r = await this.call<{ JournalEntry: { Id: string; SyncToken: string } }>("GET", `journalentry/${encodeURIComponent(id)}`);
    return { id: r.JournalEntry.Id, sync: r.JournalEntry.SyncToken };
  }
  async update(id: string, sync: string, e: ResolvedEntry): Promise<{ id: string; sync: string }> {
    const r = await this.call<{ JournalEntry: { Id: string; SyncToken: string } }>("POST", "journalentry", { ...this.body(e), Id: id, SyncToken: sync, sparse: false });
    return { id: r.JournalEntry.Id, sync: r.JournalEntry.SyncToken };
  }
  async remove(id: string, sync: string): Promise<void> {
    await this.call("POST", "journalentry", { Id: id, SyncToken: sync }, { operation: "delete" });
  }
}

// --- Matching our lines to his accounts -----------------------------------------------------------------------------------

const noName = new Set(["Accounts Payable", "Accounts Receivable"]);
/** The QuickBooks account for each of our lines, by the saved id or else by its full name. */
export function matchAccounts(rows: readonly QbAccountRow[], saved: Readonly<Record<string, { readonly name: string; readonly id?: string | null }>>, keys: readonly string[]) {
  const byId = new Map(rows.filter(r => r.active).map(r => [r.id, r])), byName = new Map(rows.filter(r => r.active).map(r => [r.fullName.toLowerCase(), r]));
  const found = new Map<string, QbAccountRow>(), problems: string[] = [];
  for (const k of keys) {
    const s = saved[k];
    const row = (s?.id ? byId.get(s.id) : undefined) ?? (s?.name ? byName.get(s.name.trim().toLowerCase()) : undefined);
    if (row === undefined) { problems.push(k); continue; }
    if (noName.has(row.type)) { problems.push(k); continue; }
    found.set(k, row);
  }
  return { found, problems };
}

// --- Sending a month ---------------------------------------------------------------------------------------------------------

export interface SentBefore { readonly qb_id: string; readonly sync_token: string; readonly hash: string }
export interface SendCounts { created: number; updated: number; deleted: number; unchanged: number }

/**
 * Sends a month's entries: new ones are created, changed ones updated, ones that went away deleted; the same ones are
 * left alone. Each result is saved as soon as QuickBooks confirms it, so a send that stops halfway resumes cleanly.
 */
export async function sendEntries(api: QuickbooksApi, entries: readonly ResolvedEntry[], before: Readonly<Record<string, SentBefore>>,
  save: (key: string, qbId: string | null, sync: string, hash: string) => Promise<void>): Promise<SendCounts> {
  const counts: SendCounts = { created: 0, updated: 0, deleted: 0, unchanged: 0 };
  const keep = new Set(entries.map(e => e.key));
  for (const e of entries) {
    const hash = entryHash(e), old = before[e.key];
    if (old !== undefined && old.hash === hash) { counts.unchanged += 1; continue; }
    if (old !== undefined) {
      try {
        const latest = await api.read(old.qb_id);
        const r = await api.update(latest.id, latest.sync, e);
        await save(e.key, r.id, r.sync, hash); counts.updated += 1; continue;
      } catch (error) {
        if (!(error instanceof QuickbooksError && error.kind === "not_found")) throw error;
      }
    }
    // Never twice: an entry QuickBooks saved before a send stopped is found by its number and updated instead.
    const there = old === undefined ? await api.findByDoc(e.doc) : null;
    if (there !== null) {
      const r = await api.update(there.id, there.sync, e);
      await save(e.key, r.id, r.sync, hash); counts.updated += 1; continue;
    }
    const r = await api.create(e);
    await save(e.key, r.id, r.sync, hash); counts.created += 1;
  }
  for (const [k, old] of Object.entries(before)) {
    if (keep.has(k)) continue;
    try {
      const latest = await api.read(old.qb_id);
      await api.remove(latest.id, latest.sync);
    } catch (error) {
      if (!(error instanceof QuickbooksError && error.kind === "not_found")) throw error;
    }
    await save(k, null, "0", old.hash); counts.deleted += 1;
  }
  return counts;
}
