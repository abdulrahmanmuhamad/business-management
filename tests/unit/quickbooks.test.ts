import { describe, expect, it } from "vitest";
import {
  authorizeUrl, buildJournal, changeOnly, entryHash, journalCsv, locationCode, matchAccounts, openQuickbooks, QuickbooksApi, QuickbooksError, QuickbooksNeedsApproval,
  planEntries, quickbooksEndpoints, resolveEntries, sealQuickbooks, sendEntries, sendMonth, usedLines, type QbSource, type ResolvedEntry
} from "../../packages/integrations/src/index.js";
import { parseWorkerConfig } from "../../apps/worker/src/config.js";

// Owner, 21 Nov 2026: QuickBooks Online, one company per location (migration 172).
const source: QbSource = {
  location_id: "l1", location: "Sunny Crown #299", from: "2026-10-01", through: "2026-10-31", areas: ["sales", "fuel", "payouts", "lottery_ebt", "cash"],
  days: [
    { date: "2026-10-01", model: "buy_sell", status: "counted", merch: 180000, fuel: 420000, taxes: 10800 },
    { date: "2026-10-02", model: "commission", status: "counted", merch: 150000, fuel: null, taxes: 9000 },
    { date: "2026-10-03", model: "buy_sell", status: "missing", merch: null, fuel: null, taxes: null }
  ],
  commission: [{ product: "regular", rate_e4: 800, gallons: 1_000_000, cents: 8000, last_day: "2026-10-31" }, { product: "premium", rate_e4: null, gallons: 5_000, cents: null, last_day: "2026-10-31" }],
  deliveries: [{ record_id: "aaaaaaaa-1111-2222-3333-444444444444", date: "2026-10-06", cost: "saved", supplier: "Howard Energy", invoice_number: "2713017",
    total_cents: 2273965, fuel_cents: 1799465, tax_cents: 474500 }, { record_id: "bbbbbbbb-1111-2222-3333-444444444444", date: "2026-10-27", cost: "missing",
    supplier: null, invoice_number: null, total_cents: null, fuel_cents: null, tax_cents: null }],
  payouts: [
    { record_id: "cccccccc-1111-2222-3333-444444444444", date: "2026-10-22", purpose: "Vendor", method: "Check", cents: 142000, vendor_id: "11111111-2222-3333-4444-555555555555",
      vendor_name: "Maintenance", other_name: null, invoice_number: "INV-20817", check_number: "1184", payee: null, note: "Pump 3" },
    { record_id: "dddddddd-1111-2222-3333-444444444444", date: "2026-10-23", purpose: "Payroll", method: "Cash", cents: 50000, vendor_id: null, vendor_name: null,
      other_name: null, invoice_number: null, check_number: null, payee: "Ahmed S.", note: null }],
  vendors: [{ id: "11111111-2222-3333-4444-555555555555", name: "Maintenance" }],
  lottery: [{ date: "2026-10-01", lotto: 30000, scratch: 45000, paid: 20000 }],
  tills: [{ date: "2026-10-01", cents: -1250 }]
};
const all = { undeposited: { name: "Undeposited Funds" }, inside_sales: { name: "Sales:Merchandise" }, gas_sales: { name: "Sales:Fuel" }, sales_tax: { name: "Sales tax payable" },
  commission_income: { name: "Commission income" }, commission_receivable: { name: "Commission due" }, fuel_cost: { name: "COGS:Fuel" }, fuel_taxes: { name: "COGS:Fuel taxes" },
  fuel_paid_from: { name: "Checking" }, vendor_payouts: { name: "Repairs" }, payroll: { name: "Wages" }, paid_cash: { name: "Cash on hand" }, paid_check: { name: "Checking" },
  lottery_sales: { name: "Lottery clearing" }, lottery_paid: { name: "Lottery clearing" }, over_short: { name: "Cash over/short" },
  "vendor:11111111-2222-3333-4444-555555555555": { name: "Repairs and maintenance" } };
const sums = (e: { lines: readonly { posting: string; cents: number }[] }) => [e.lines.filter(l => l.posting === "Debit").reduce((s, l) => s + l.cents, 0),
  e.lines.filter(l => l.posting === "Credit").reduce((s, l) => s + l.cents, 0)];

describe("QuickBooks journal entries", () => {
  it("makes a balanced entry per day, invoice and payout; commission days carry no gas sales $", () => {
    const j = buildJournal(source, { entry_per: "day", accounts: all });
    expect(j.needed).toEqual([]);
    expect(j.entries.map(e => e.doc)).toEqual(["SUNN-S20261001", "SUNN-S20261002", "SUNN-L20261001", "SUNN-O20261001", "SUNN-C202610", "SUNN-Faaaaaaaa", "SUNN-Pcccccccc", "SUNN-Pdddddddd"]);
    for (const e of j.entries) { const [dr, cr] = sums(e); expect(dr).toBe(cr); }
    expect(j.entries[0]?.lines.map(l => [l.key, l.posting, l.cents])).toEqual([["undeposited", "Debit", 610800], ["inside_sales", "Credit", 180000],
      ["gas_sales", "Credit", 420000], ["sales_tax", "Credit", 10800]]);
    expect(j.entries[1]?.lines.map(l => l.key)).toEqual(["undeposited", "inside_sales", "sales_tax"]);
    // A short till: money in goes down, over/short is a debit.
    expect(j.entries[3]?.lines.map(l => [l.key, l.posting, l.cents])).toEqual([["undeposited", "Credit", 1250], ["over_short", "Debit", 1250]]);
    expect(j.entries[6]?.lines.map(l => [l.key, l.posting])).toEqual([["vendor:11111111-2222-3333-4444-555555555555", "Debit"], ["paid_check", "Credit"]]);
    expect(j.entries[6]?.lines[0]?.description).toBe("Maintenance · invoice INV-20817 · check 1184 · Pump 3");
    expect(j.entries[7]?.lines.map(l => l.key)).toEqual(["payroll", "paid_cash"]);
    expect(j.notes).toEqual(["1 day without a checked POS day report left out of sales.", "Gas commission left out for gallons with no commission per gallon set.",
      "1 fuel delivery still without the invoice cost left out."]);
  });

  it("can put sales, lottery and over/short in one entry for the month", () => {
    const j = buildJournal(source, { entry_per: "month", accounts: all });
    expect(j.entries.filter(e => e.key.startsWith("sales:")).map(e => [e.key, e.date, e.lines[0]?.cents])).toEqual([["sales:2026-10", "2026-10-31", 610800 + 159000]]);
    expect(j.entries.map(e => e.key)).toContain("lottery:2026-10");
  });

  it("lists the accounts still needed; lottery and over/short only when he sets them", () => {
    const j = buildJournal(source, { entry_per: "day", accounts: { undeposited: { name: "Undeposited Funds" } } });
    expect(j.needed.map(n => n.key)).toEqual(["inside_sales", "gas_sales", "sales_tax", "commission_receivable", "commission_income", "fuel_cost", "fuel_taxes",
      "fuel_paid_from", "vendor_payouts", "paid_check", "payroll", "paid_cash"]);
    expect(j.entries.some(e => e.key.startsWith("lottery:") || e.key.startsWith("tills:"))).toBe(false);
    expect(j.notes).toContain("Lottery left out: no lottery sales account (leave it empty if lottery is already in your POS sales).");
    expect(usedLines(source).map(l => l.key)).toEqual(["undeposited", "inside_sales", "gas_sales", "sales_tax", "commission_income", "commission_receivable",
      "fuel_cost", "fuel_taxes", "fuel_paid_from", "vendor_payouts", "payroll", "paid_cash", "paid_check", "lottery_sales", "lottery_paid", "over_short",
      "vendor:11111111-2222-3333-4444-555555555555"]);
    expect(locationCode("#1 Gas")).toBe("1GAS");
  });
});

describe("QuickBooks files", () => {
  const resolved = resolveEntries(buildJournal(source, { entry_per: "day", accounts: all }).entries, k => ({ name: all[k as keyof typeof all]?.name ?? "", id: null }));
  it("writes the import file QuickBooks Online expects, safe from spreadsheet formulas", () => {
    const csv = journalCsv([{ ...resolved[0] as ResolvedEntry, memo: "=HYPERLINK(1)" }]);
    const lines = csv.replace(/^﻿/u, "").trim().split("\r\n");
    expect(lines[0]).toBe("Journal No,Journal Date,Account Name,Debits,Credits,Description,Memo");
    expect(lines[1]).toBe("SUNN-S20261001,10/01/2026,Undeposited Funds,6108.00,,Sales 2026-10-01,'=HYPERLINK(1)");
    expect(lines[2]).toBe("SUNN-S20261001,10/01/2026,Sales:Merchandise,,1800.00,Inside sales,'=HYPERLINK(1)");
  });
  it("the change only: reverses what changed or went away and adds the new version", () => {
    const before = Object.fromEntries(resolved.map(e => [e.key, e]));
    const changed = resolved.filter(e => e.key !== "payout:dddddddd-1111-2222-3333-444444444444")
      .map(e => e.key === "sales:2026-10-01" ? { ...e, lines: e.lines.map(l => ({ ...l, cents: l.account === "Undeposited Funds" ? l.cents + 100 : l.account === "Sales:Merchandise" ? l.cents + 100 : l.cents })) } : e);
    const out = changeOnly(before, changed);
    expect(out.map(e => e.doc)).toEqual(["SUNN-S20261001R", "SUNN-PddddddddR", "SUNN-S20261001B"]);
    expect(out[0]?.lines[0]).toMatchObject({ account: "Undeposited Funds", posting: "Credit", cents: 610800 });
    expect(changeOnly(before, resolved)).toEqual([]);
  });
});

describe("QuickBooks keys and sign-in", () => {
  it("encrypts with the server secret; another secret cannot open it", () => {
    const sealed = sealQuickbooks("a-long-enough-server-secret", "refresh-token-value");
    expect(sealed).toMatch(/^v1\./u);
    expect(sealed).not.toContain("refresh-token-value");
    expect(openQuickbooks("a-long-enough-server-secret", sealed)).toBe("refresh-token-value");
    expect(() => openQuickbooks("another-long-server-secret", sealed)).toThrow();
  });
  it("uses Intuit's addresses, and a local stand-in only in tests", () => {
    const real = quickbooksEndpoints({ BM_ENV: "staging" });
    expect(real.api("production")).toBe("https://quickbooks.api.intuit.com");
    expect(real.api("sandbox")).toBe("https://sandbox-quickbooks.api.intuit.com");
    expect(authorizeUrl(real, "CID12345", "https://bm.example/api/v1/quickbooks/callback", "st"))
      .toBe("https://appcenter.intuit.com/connect/oauth2?client_id=CID12345&response_type=code&scope=com.intuit.quickbooks.accounting&redirect_uri=https%3A%2F%2Fbm.example%2Fapi%2Fv1%2Fquickbooks%2Fcallback&state=st");
    expect(() => quickbooksEndpoints({ BM_ENV: "staging", QUICKBOOKS_TEST_ORIGIN: "http://127.0.0.1:3199" })).toThrow("only for local tests");
    expect(quickbooksEndpoints({ BM_ENV: "test", QUICKBOOKS_TEST_ORIGIN: "http://127.0.0.1:3199" }).token).toBe("http://127.0.0.1:3199/oauth2/v1/tokens/bearer");
  });
  it("gives the worker the key only when it is long enough", () => {
    const base = { WORKER_ENABLED: "true", WORKER_DATABASE_URL: "postgres://x@127.0.0.1/db", PRIVATE_OBJECT_STORAGE_ROOT: "/tmp/x" };
    expect(parseWorkerConfig(base)).not.toHaveProperty("quickbooksSecret");
    expect(parseWorkerConfig({ ...base, QUICKBOOKS_KEY_SECRET: "a-long-enough-server-secret" })).toMatchObject({ quickbooksSecret: "a-long-enough-server-secret" });
    expect(() => parseWorkerConfig({ ...base, QUICKBOOKS_KEY_SECRET: "short" })).toThrow("too short");
  });
});

/** A stand-in QuickBooks company: accounts, and journal entries kept in memory. */
function fakeCompany() {
  const entries = new Map<string, { sync: number; body: Record<string, unknown> }>();
  let next = 100;
  const calls: string[] = [], rids: string[] = [];
  const f = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input)), body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    const path = url.pathname.replace("/v3/company/9130350/", "");
    if (url.searchParams.get("requestid")) rids.push(url.searchParams.get("requestid") ?? "");
    calls.push(`${init?.method ?? "GET"} ${path}${url.searchParams.get("operation") ? "?delete" : ""}`);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (path === "query" && (url.searchParams.get("query") ?? "").includes("JournalEntry")) {
      const doc = /DocNumber = '([^']+)'/u.exec(url.searchParams.get("query") ?? "")?.[1];
      const hit = [...entries].find(([, e]) => e.body.DocNumber === doc);
      return json({ QueryResponse: hit ? { JournalEntry: [{ Id: hit[0], SyncToken: String(hit[1].sync), DocNumber: hit[1].body.DocNumber, TxnDate: hit[1].body.TxnDate, PrivateNote: hit[1].body.PrivateNote }] } : {} });
    }
    if (path === "query") return json({ QueryResponse: { Account: Object.values(all).map((a, i) => ({ Id: String(i + 1), Name: a.name, FullyQualifiedName: a.name, AccountType: "Expense", Active: true }))
      .concat([{ Id: "99", Name: "Accounts Payable (A/P)", FullyQualifiedName: "Accounts Payable (A/P)", AccountType: "Accounts Payable", Active: true }]) } });
    if (path.startsWith("journalentry/")) {
      const e = entries.get(path.split("/")[1] ?? "");
      return e ? json({ JournalEntry: { Id: path.split("/")[1], SyncToken: String(e.sync), DocNumber: e.body.DocNumber, TxnDate: e.body.TxnDate, PrivateNote: e.body.PrivateNote } }) : json({ Fault: { Error: [{ Message: "Object Not Found", code: "610" }] } }, 400);
    }
    if (path === "journalentry" && url.searchParams.get("operation") === "delete") { entries.delete(String(body?.Id)); return json({ JournalEntry: { Id: body?.Id, status: "Deleted" } }); }
    if (path === "journalentry" && body?.Id) {
      const e = entries.get(String(body.Id));
      if (!e || String(e.sync) !== body.SyncToken) return json({ Fault: { Error: [{ Message: "Stale Object Error", code: "5010" }] } }, 400);
      e.sync += 1; e.body = body; return json({ JournalEntry: { Id: body.Id, SyncToken: String(e.sync) } });
    }
    if (path === "journalentry") { const id = String(next++); entries.set(id, { sync: 0, body: body ?? {} }); return json({ JournalEntry: { Id: id, SyncToken: "0" } }); }
    return json({}, 404);
  }) as typeof fetch;
  return { f, entries, calls, rids };
}

describe("Sending to QuickBooks", () => {
  type Saved = Record<string, { qb_id: string; sync_token: string; hash: string; doc: string | null }>;
  const keeper = (saved: Saved) => async (key: string, qbId: string | null, sync: string, hash: string, doc: string | null) => {
    if (qbId === null) Reflect.deleteProperty(saved, key); else saved[key] = { qb_id: qbId, sync_token: sync, hash, doc };
  };
  const posts = (c: { calls: string[] }) => c.calls.filter(x => x.startsWith("POST")).length;

  it("books new entries, and changes or deletes only what the accountant approved", async () => {
    const c = fakeCompany(), api = new QuickbooksApi(c.f, "https://qb.test", "9130350", "token");
    const saved: Saved = {}, save = keeper(saved), settings = { entry_per: "day" as const, accounts: all };
    const first = await sendMonth(api, source, settings, {}, save);
    expect(first).toMatchObject({ created: 8, updated: 0, deleted: 0, unchanged: 0, entries: 8 });
    const line = (c.entries.get("100")?.body.Line as { Amount: number; JournalEntryLineDetail: { PostingType: string; AccountRef: { value: string } } }[])[0];
    expect(line).toMatchObject({ Amount: 6108, JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "1" } } });
    // The owner fixed a payout and cancelled another after reopening: a correction, so nothing is written until he approves the list.
    const fixed: QbSource = { ...source, payouts: [{ ...source.payouts?.[0] as NonNullable<QbSource["payouts"]>[number], cents: 142500 }] };
    const before = posts(c);
    const waiting = await sendMonth(api, fixed, settings, { ...saved }, save).catch((e: unknown) => e);
    expect(waiting).toBeInstanceOf(QuickbooksNeedsApproval);
    const plan = (waiting as QuickbooksNeedsApproval).plan;
    expect(plan).toMatchObject({ update: [expect.any(String)], remove: [expect.any(String)], create: [], unchanged: 6 });
    expect(posts(c)).toBe(before);
    // Approving some other list does not count.
    await expect(sendMonth(api, fixed, settings, { ...saved }, save, "0".repeat(64))).rejects.toBeInstanceOf(QuickbooksNeedsApproval);
    expect(posts(c)).toBe(before);
    expect(await sendMonth(api, fixed, settings, { ...saved }, save, plan.hash)).toMatchObject({ created: 0, updated: 1, deleted: 1, unchanged: 6 });
    expect(c.entries.size).toBe(7);
  });

  it("an entry deleted inside QuickBooks is booked again only after approval", async () => {
    const c = fakeCompany(), api = new QuickbooksApi(c.f, "https://qb.test", "9130350", "token");
    const saved: Saved = {}, save = keeper(saved), settings = { entry_per: "day" as const, accounts: all };
    await sendMonth(api, source, settings, {}, save);
    c.entries.delete(saved["sales:2026-10-01"]?.qb_id ?? "");
    const changed = { ...saved, "sales:2026-10-01": { ...saved["sales:2026-10-01"] as Saved[string], hash: "0".repeat(64) } };
    const waiting = await sendMonth(api, source, settings, changed, save).catch((e: unknown) => e);
    expect((waiting as QuickbooksNeedsApproval).plan).toMatchObject({ update: ["sales:2026-10-01"], create: [], remove: [] });
    expect(await sendMonth(api, source, settings, changed, save, (waiting as QuickbooksNeedsApproval).plan.hash)).toMatchObject({ created: 1, updated: 0 });
    // Creates alone never need approval.
    expect(planEntries(resolveEntries(buildJournal(source, settings).entries, () => ({ name: "x", id: "1" })), {})).toMatchObject({ update: [], remove: [] });
  });

  it("sends every write with a request id, so a repeated call cannot book it twice", async () => {
    const c = fakeCompany(), api = new QuickbooksApi(c.f, "https://qb.test", "9130350", "token");
    await sendMonth(api, source, { entry_per: "day", accounts: all }, {}, async () => undefined);
    expect(c.rids).toHaveLength(8);
    expect(new Set(c.rids).size).toBe(8);
    expect(c.rids.every(r => /^[0-9a-f]{50}$/u.test(r))).toBe(true);
    const again = fakeCompany(), second = new QuickbooksApi(again.f, "https://qb.test", "9130350", "token");
    await sendMonth(second, source, { entry_per: "day", accounts: all }, {}, async () => undefined);
    expect(again.rids).toEqual(c.rids);
  });

  it("refuses before sending when an account is missing or is Accounts Payable", async () => {
    const c = fakeCompany(), api = new QuickbooksApi(c.f, "https://qb.test", "9130350", "token");
    await expect(sendMonth(api, source, { entry_per: "day", accounts: { ...all, fuel_paid_from: { name: "Accounts Payable (A/P)" } } }, {}, async () => undefined))
      .rejects.toThrow("Fuel invoices paid from");
    await expect(sendMonth(api, source, { entry_per: "day", accounts: { undeposited: { name: "Undeposited Funds" } } }, {}, async () => undefined))
      .rejects.toBeInstanceOf(QuickbooksError);
    expect(c.calls.filter(x => x.startsWith("POST"))).toEqual([]);
    const rows = [{ id: "7", name: "Fuel", fullName: "COGS:Fuel", type: "Cost of Goods Sold", active: true }];
    expect(matchAccounts(rows, { fuel_cost: { name: "cogs:fuel" } }, ["fuel_cost"]).found.get("fuel_cost")?.id).toBe("7");
    expect(matchAccounts(rows, { fuel_cost: { name: "Other", id: "7" } }, ["fuel_cost"]).problems).toEqual([]);
  });

  it("stops instead of leaving employee pay out of the books", async () => {
    const c = fakeCompany(), api = new QuickbooksApi(c.f, "https://qb.test", "9130350", "token");
    await expect(sendMonth(api, { ...source, payroll_left_out: true }, { entry_per: "day", accounts: all }, {}, async () => undefined)).rejects.toThrow("Employee pay");
    expect(c.calls).toEqual([]);
  });

  it("keeps each saved result, so a send that stops halfway resumes cleanly", async () => {
    const c = fakeCompany(), api = new QuickbooksApi(c.f, "https://qb.test", "9130350", "token");
    const resolved = resolveEntries(buildJournal(source, { entry_per: "day", accounts: all }).entries, () => ({ name: "x", id: "1" }));
    const saved: Saved = {};
    const keep = keeper(saved);
    let n = 0;
    await expect(sendEntries(api, resolved, {}, async (k, id, s, h, d) => { if (++n === 3) throw new Error("database gone"); await keep(k, id, s, h, d); }))
      .rejects.toThrow("database gone");
    const resumed = await sendEntries(api, resolved, saved, async () => undefined);
    // The third entry was saved in QuickBooks but not here: it is found by its number and adopted, not added twice.
    expect(resumed).toMatchObject({ unchanged: 3, updated: 0, created: 5 });
    expect(c.entries.size).toBe(8);
    expect(entryHash(resolved[0] as ResolvedEntry)).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("never adopts or overwrites a journal entry that is not ours", async () => {
    const c = fakeCompany(), api = new QuickbooksApi(c.f, "https://qb.test", "9130350", "token");
    const resolved = resolveEntries(buildJournal(source, { entry_per: "day", accounts: all }).entries, () => ({ name: "x", id: "1" }));
    const first = resolved[0] as ResolvedEntry;
    // The accountant typed his own entry with the same number.
    c.entries.set("500", { sync: 0, body: { DocNumber: first.doc, TxnDate: first.date, PrivateNote: "typed by hand" } });
    const before = posts(c);
    await expect(sendEntries(api, resolved, {}, async () => undefined)).rejects.toThrow("different journal entry");
    expect(posts(c)).toBe(before);
    expect(c.entries.get("500")?.body.PrivateNote).toBe("typed by hand");
    // An entry we booked that was replaced by another with a different number is not updated or deleted.
    const saved: Saved = {};
    const other = fakeCompany(), api2 = new QuickbooksApi(other.f, "https://qb.test", "9130350", "token");
    await sendEntries(api2, resolved, {}, keeper(saved));
    const id = saved[first.key]?.qb_id ?? "";
    const row = other.entries.get(id);
    if (row) row.body = { ...row.body, DocNumber: "SOMETHING-ELSE" };
    const changed = { ...saved, [first.key]: { ...saved[first.key] as Saved[string], hash: "0".repeat(64) } };
    const waiting = await sendEntries(api2, resolved, changed, async () => undefined).catch((e: unknown) => e);
    await expect(sendEntries(api2, resolved, changed, async () => undefined, (waiting as QuickbooksNeedsApproval).plan.hash)).rejects.toThrow("is no longer");
    const gone = { ...saved }; const fewer = resolved.slice(1);
    const w2 = await sendEntries(api2, fewer, gone, async () => undefined).catch((e: unknown) => e);
    await expect(sendEntries(api2, fewer, gone, async () => undefined, (w2 as QuickbooksNeedsApproval).plan.hash)).rejects.toThrow("was not deleted");
    expect(other.entries.has(id)).toBe(true);
  });
});
