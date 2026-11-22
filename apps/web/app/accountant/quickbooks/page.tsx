import { readQuickbooksPage, type QbAccountantPage } from "@bm/database";
import { buildJournal, usedLines } from "@bm/integrations";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { monthName, monthSource, settingsOf } from "../../../lib/quickbooks";
import { policyPool } from "../../../lib/server-context";
import { AccountantShell } from "../accountant-shell";
import { QuickbooksClient, type QbLocationRow } from "./quickbooks-client";
import "../accountant.css";

export const dynamic = "force-dynamic";

const one = (v: string | string[] | undefined) => typeof v === "string" ? v : undefined;

/**
 * QuickBooks (owner, 21 Nov 2026; canvas "Accountant · QuickBooks · connected" and "… files"): each location is its own
 * QuickBooks Online company. A connected company gets the month sent; any location can get the journal-entry file.
 */
export default async function AccountantQuickbooksPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "QuickBooks", null);
  const areas = ctx.me.areas ?? [];
  const thisMonth = `${ctx.today.slice(0, 7)}-01`;
  const months = Array.from({ length: 13 }, (_, i) => {
    const d = new Date(Date.UTC(Number(ctx.today.slice(0, 4)), Number(ctx.today.slice(5, 7)) - 1 - i, 1));
    const value = d.toISOString().slice(0, 10);
    return { value, label: monthName(value) };
  });
  const requested = one(params.month);
  const month = months.some(m => m.value === requested) ? requested as string : months[1]?.value ?? thisMonth;
  const shell = (body: React.ReactNode) => <AccountantShell active="quickbooks" title="QuickBooks" areas={areas} unseen={ctx.unseen}>{body}</AccountantShell>;
  if (!areas.some(a => a === "sales" || a === "fuel" || a === "payouts")) {
    return shell(<><h1>QuickBooks</h1><p role="alert" className="acct-alert">QuickBooks needs Sales, Fuel or Payouts switched on for you. Ask the owner.</p></>);
  }
  let page: QbAccountantPage;
  try { page = await readQuickbooksPage(policyPool(), ctx.sessionId, month); } catch {
    return shell(<><h1>QuickBooks</h1><p role="alert" className="acct-alert">QuickBooks could not be loaded. Try again in a moment.</p></>);
  }
  const rows: QbLocationRow[] = [];
  for (const l of page.locations) {
    const source = await monthSource(ctx.sessionId, l.id, month).catch(() => null);
    const journal = source === null ? null : buildJournal(source, settingsOf(source));
    rows.push({ ...l, lines: source === null ? [] : usedLines(source), needed: journal?.needed ?? [], entries: journal?.entries.length ?? 0,
      notes: journal?.notes ?? [] });
  }
  const selected = rows.find(r => r.id === one(params.location))?.id ?? rows[0]?.id ?? null;
  const connected = one(params.connected), error = one(params.error);
  return shell(<QuickbooksClient key={`${month}:${selected ?? ""}`} month={month} monthLabel={monthName(month)} months={months} environment={page.app?.environment ?? null}
    paused={page.sending_paused} changeFilesPaused={page.change_files_paused} locations={rows} selected={selected} flash={connected ? { kind: "ok", text: `Connected ${rows.find(r => r.id === connected)?.name ?? ""} to QuickBooks.` }
      : error ? { kind: "error", text: error.slice(0, 300) } : null} />);
}
