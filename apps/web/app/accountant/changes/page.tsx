import Link from "next/link";
import { readAccountantChangePage } from "@bm/database";
import { policyPool } from "../../../lib/server-context";
import { accountantPage, type AccountantParams } from "../../../lib/accountant-page";
import { changeHref, changeTitle } from "../../../lib/accountant-view";
import { AccountantShell } from "../accountant-shell";
import { MarkRead } from "./mark-seen";
import "../accountant.css";

export const dynamic = "force-dynamic";

const monthName = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long" });
const monthYear = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });

/** Changes in closed months (owner, 20 Nov 2026; canvas "Changes"): everything changed after a month closed. */
export default async function AccountantChangesPage({ searchParams }: { readonly searchParams: Promise<AccountantParams> }) {
  const params = await searchParams;
  const ctx = await accountantPage(params, "Changes", null);
  const all = params.show === "all" || (params.show !== "new" && ctx.unseen === 0);
  // Owner, 23 Nov 2026 (Codex NTF-05): 50 at a time, with older pages.
  const raw = typeof params.before === "string" ? params.before : "";
  const [beforeAt, beforeId] = raw.split("~");
  const before = beforeAt && beforeId && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u.test(beforeAt) && /^[0-9a-f-]{36}$/u.test(beforeId) ? { at: beforeAt, id: beforeId } : undefined;
  const list = await readAccountantChangePage(policyPool(), { sessionId: ctx.sessionId, unseen: !all, ...(before ? { before } : {}) }).catch(() => null);
  const show = all ? "all" : "new";
  return <AccountantShell active="changes" title="Changes" areas={ctx.me.areas ?? []} unseen={ctx.unseen}>
    <div>
      <h1>Changes in closed months</h1>
      <p className="acct-lead">Anything changed after a month closed. When a closed month changes, you get an email asking you to sign in; it doesn’t list each change.</p>
    </div>
    <div className="acct-filters">
      <Link className="acct-filter" style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }} aria-pressed={!all} href="/accountant/changes?show=new">Not read · {list?.unseen ?? ctx.unseen}</Link>
      <Link className="acct-filter" style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }} aria-pressed={all} href="/accountant/changes?show=all">All · {list?.all ?? 0}</Link>
    </div>
    {list === null ? <p role="alert" className="acct-alert">Changes could not be loaded. Try again in a moment.</p>
      : list.items.length === 0 ? <p className="acct-note">{before ? "No older changes." : all ? "Nothing was changed in a closed month." : "You have read every change."}</p>
      : <>{list.items.map(c => <article key={c.id} className={`acct-change${c.seen ? "" : " acct-change--new"}`}>
        <div className="acct-change__head">
          <h2>{monthName(c.month)} · {c.location} · {changeTitle(c.label)}</h2>
          <span className="acct-change__when">{c.when}{c.why === null ? "" : " · month reopened"}</span>
        </div>
        <div className="acct-change__grid">
          <div><div className="acct-small">Before</div><div className="num acct-change__before" style={{ textAlign: "left" }}>{c.before}</div></div>
          <div><div className="acct-small">After</div><div className="num acct-change__after" style={{ textAlign: "left" }}>{c.after}</div></div>
          <div><div className="acct-small">Effect on the month</div><div className="num acct-change__effect" style={{ textAlign: "left" }}>{c.effect ?? "—"}</div></div>
        </div>
        <div className="acct-change__by"><span className="acct-muted">By</span> {c.who}{c.why ? <> · <span className="acct-muted">Why:</span> “{c.why}”</> : null}</div>
        <div className="acct-change__actions">
          <Link href={changeHref(c)}>Open the record</Link>
          <a className="acct-button acct-button--plain" href={`/api/v1/accountant/download?${new URLSearchParams({ file: "month", where: `loc:${c.location_id}`, when: c.month.slice(0, 7) }).toString()}`}
            title={`Download ${monthYear(c.month)} at ${c.location}`}>Download the month again</a>
          <MarkRead id={c.id} read={c.seen} />
        </div>
      </article>)}
      <nav className="acct-filters" aria-label="Pages">
        {before ? <Link className="acct-filter" style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }} href={`/accountant/changes?show=${show}`}>Newest changes</Link> : null}
        {list.next ? <Link className="acct-filter" style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }} href={`/accountant/changes?${new URLSearchParams({ show, before: `${list.next.at}~${list.next.id}` }).toString()}`}>Older changes</Link> : null}
      </nav></>}
  </AccountantShell>;
}
