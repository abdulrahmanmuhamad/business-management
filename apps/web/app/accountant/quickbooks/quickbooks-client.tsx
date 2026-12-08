"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { KeptNotice, useKeptState } from "../../form-session";
import type { QbLocationView } from "@bm/database";

export interface QbLine { readonly key: string; readonly label: string; readonly side: string; readonly hint: string; readonly optional?: boolean }
export interface QbLocationRow extends QbLocationView {
  readonly lines: readonly QbLine[]; readonly needed: readonly { readonly key: string; readonly label: string }[]; readonly entries: number; readonly notes: readonly string[];
}
type Accounts = Record<string, { name: string; id: string | null }>;

const when = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleString("en-US", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "";
const entriesText = (n: number) => `${n} ${n === 1 ? "entry" : "entries"}`;
const day = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { day: "numeric", month: "short", timeZone: "UTC" });

async function post(url: string, body: object): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ok: res.ok, data: await res.json().catch(() => ({})) as Record<string, unknown> };
}

/** The QuickBooks page (canvas "Accountant · QuickBooks · connected" and "… files"). */
export function QuickbooksClient({ month, monthLabel, months, environment, paused, changeFilesPaused, locations, selected, flash }: {
  readonly month: string; readonly monthLabel: string; readonly months: readonly { readonly value: string; readonly label: string }[];
  readonly environment: "sandbox" | "production" | null; readonly paused: boolean; readonly changeFilesPaused: boolean; readonly locations: readonly QbLocationRow[]; readonly selected: string | null;
  readonly flash: { readonly kind: "ok" | "error"; readonly text: string } | null;
}) {
  const router = useRouter();
  const [message, setMessage] = useState(flash);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const pick = locations.find(l => l.id === selected) ?? null;
  const go = (q: Record<string, string>) => router.push(`/accountant/quickbooks?${new URLSearchParams({ month, ...(selected ? { location: selected } : {}), ...q }).toString()}`);

  async function disconnect(id: string) {
    setBusy(`disconnect:${id}`);
    const r = await post("/api/v1/accountant/quickbooks/disconnect", { location_id: id });
    setBusy(null); setConfirming(null);
    setMessage(r.ok ? { kind: "ok", text: "Disconnected. Nothing already in QuickBooks was changed." } : { kind: "error", text: String(r.data.message ?? "That did not work.") });
    router.refresh();
  }
  async function send(l: QbLocationRow, kind: "month" | "change", approvedPlanHash?: string) {
    setBusy(`send:${l.id}`); setMessage({ kind: "ok", text: `Sending ${monthLabel} for ${l.name}…` });
    const r = await post("/api/v1/accountant/quickbooks/send", { location_id: l.id, month, kind, ...(approvedPlanHash ? { approved_plan_hash: approvedPlanHash } : {}) });
    setBusy(null);
    const d = r.data as { created?: number; updated?: number; deleted?: number; unchanged?: number; message?: string; needs_approval?: boolean };
    if (r.ok && d.needs_approval === true) {
      setMessage({ kind: "error", text: `${l.name}: nothing was sent. Some entries already in QuickBooks would change. Check the list below and approve it.` });
      router.refresh(); return;
    }
    setMessage(r.ok ? { kind: "ok", text: `${l.name}: ${d.created ?? 0} added, ${d.updated ?? 0} updated, ${d.deleted ?? 0} removed, ${d.unchanged ?? 0} already there.` }
      : { kind: "error", text: `${l.name}: ${d.message ?? "That did not work."}` });
    router.refresh();
  }

  return <>
    <div className="acct-head">
      <div>
        <h1>QuickBooks</h1>
        <p className="acct-lead">{paused ? "Each month's journal entries as a file to import, matched to your own accounts." : "Closed months go into QuickBooks for you, matched to your own accounts."} Each location goes to its own QuickBooks company.</p>
      </div>
      <div className="acct-head__tools">
        <select aria-label="When" className="acct-qb-input" value={month} onChange={e => go({ month: e.target.value })}>
          {months.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select>
      </div>
    </div>
    {message ? <p role={message.kind === "error" ? "alert" : "status"} className={message.kind === "error" ? "acct-alert" : "acct-qb-ok"}>{message.text}</p> : null}
    {paused ? <p className="acct-qb-note" role="note">Sending to QuickBooks is paused for now, so nothing goes into a company by itself or from here, and
      change-only files are off. Download the full month&apos;s file below instead. Importing a month&apos;s file twice adds its entries twice: if you already
      imported that month, delete those entries in QuickBooks first.</p> : null}
    {environment === null ? <p className="acct-qb-note" role="note">The owner has not set up QuickBooks yet, so companies cannot be connected. You can still download the files below.</p>
      : environment === "sandbox" ? <p className="acct-qb-note" role="note">Test companies only (Intuit sandbox) until the owner switches to real companies.</p> : null}

    <section className="acct-qb-card" aria-labelledby="qb-co">
      <h2 id="qb-co">1 · Your QuickBooks companies</h2>
      {locations.map(l => {
        const c = l.connection;
        const state = c === null ? "Not connected" : c.status === "reconnect" ? `Reconnect needed: ${c.last_error ?? "the QuickBooks sign-in expired"}`
          : `Connected to "${c.company_name ?? "QuickBooks company"}" · by ${c.connected_by ?? "you"}, ${when(c.connected_at)}`;
        return <div key={l.id} className="acct-qb-row">
          <div><strong>{l.name}</strong><div className={c === null ? "acct-muted" : c.status === "reconnect" ? "acct-qb-bad" : "acct-qb-good"}>{state}</div></div>
          <div className="acct-qb-actions">
            {c !== null && confirming === l.id
              ? <><span className="acct-small">Disconnect {l.name}?</span>
                <button type="button" className="acct-button acct-button--plain" onClick={() => setConfirming(null)}>Keep</button>
                <button type="button" className="acct-button acct-qb-danger" disabled={busy !== null} onClick={() => void disconnect(l.id)}>Disconnect</button></>
              : c !== null ? <>
                {c.status === "reconnect" ? <a className="acct-button" href={`/api/v1/accountant/quickbooks/connect?location=${l.id}`}>Connect again</a> : null}
                <button type="button" className="acct-button acct-button--plain" disabled={busy !== null} onClick={() => setConfirming(l.id)}>Disconnect</button></>
                : environment !== null ? <a className="acct-button" href={`/api/v1/accountant/quickbooks/connect?location=${l.id}`}>Connect QuickBooks</a> : null}
          </div>
        </div>;
      })}
    </section>

    {pick ? <MatchSection key={pick.id} pick={pick} locations={locations} paused={paused} onPick={id => go({ location: id })} onSaved={text => { setMessage({ kind: "ok", text }); router.refresh(); }}
      onError={text => setMessage({ kind: "error", text })} /> : null}

    <section className="acct-qb-card" aria-labelledby="qb-send">
      <h2 id="qb-send">3 · Sending {monthLabel}</h2>
      {locations.map(l => <MonthRow key={l.id} l={l} month={month} monthLabel={monthLabel} busy={busy !== null} paused={paused} changeFilesPaused={changeFilesPaused} onSend={(kind, hash) => void send(l, kind, hash)} onNames={() => go({ location: l.id })} />)}
      <div className="acct-qb-foot">
        <span className="acct-small">Files: in each location&apos;s QuickBooks Online company, Settings ⚙ → Import data → Journal entries.</span>
        <a className="acct-button acct-button--outline" href={`/api/v1/accountant/quickbooks/file?all=1&month=${month}`}>Download the ready files (.zip)</a>
      </div>
    </section>

    {pick && pick.sends.length > 0 ? <section className="acct-qb-card" aria-labelledby="qb-history">
      <h2 id="qb-history">Sent before · {pick.name}</h2>
      {pick.sends.map(s => <div key={s.id} className={`acct-qb-row${s.changed_after && s.changed_after.length > 0 ? " acct-qb-row--changed" : ""}`}>
        <div><strong>{new Date(`${s.month}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}</strong>{" · "}
          <span className={s.status === "failed" ? "acct-qb-bad" : s.status === "sent" ? "acct-qb-good" : "acct-muted"}>
            {s.status === "sent" ? `sent ${when(s.finished_at)}` : s.status === "failed" ? `not sent: ${s.error ?? ""}` : "sending…"}{s.automatic ? " · automatic" : ""}{s.kind === "change" ? " · the change" : ""}</span>
          {s.status === "sent" ? <div className="acct-muted acct-small">{counts(s.counts)}</div> : null}
          {s.changed_after && s.changed_after.length > 0 ? <div className="acct-small">Changed after sending: {s.changed_after.map(c => c.effect ?? day(c.date)).join("; ")}</div> : null}
        </div>
        {s.month !== month ? <a className="acct-small" href={`/accountant/quickbooks?month=${s.month}&location=${pick.id}`}>Open</a> : null}
      </div>)}
    </section> : null}
    <p className="acct-note">Every send and file is noted in the owner&apos;s activity list. Nothing you do here changes the business&apos;s records.</p>
  </>;
}

function counts(c: Record<string, unknown>): string {
  const n = (k: string) => Number(c[k] ?? 0);
  return `${entriesText(n("entries"))} · ${n("created")} added · ${n("updated")} updated · ${n("deleted")} removed`;
}

function MonthRow({ l, month, monthLabel, busy, paused, changeFilesPaused, onSend, onNames }: {
  readonly l: QbLocationRow; readonly month: string; readonly monthLabel: string; readonly busy: boolean; readonly paused: boolean; readonly changeFilesPaused: boolean;
  readonly onSend: (kind: "month" | "change", approvedPlanHash?: string) => void; readonly onNames: () => void;
}) {
  const sent = l.sends.find(s => s.month === month);
  const changed = sent?.status === "sent" && (sent.changed_after?.length ?? 0) > 0;
  const fileChanged = (l.export?.changed_after.length ?? 0) > 0;
  // While sending is paused a connected company is treated like one that gets files.
  const connected = !paused && l.connection?.status === "active";
  const approved = l.approval.approved, waiting = l.waiting;
  const file = `/api/v1/accountant/quickbooks/file?location=${l.id}&month=${month}`;
  let state: string, tone = "acct-muted";
  if (!l.month.over) state = `${monthLabel} is not over yet · ${connected && l.settings?.auto_send ? "sends by itself" : "can be sent"} after it closes, ${when(l.month.closes_at)}`;
  else if (connected && !approved) { state = "Waiting for the owner to approve this QuickBooks company (Settings → QuickBooks). Nothing is sent until then."; tone = "acct-qb-warn"; }
  else if (connected && waiting !== null) { state = "Nothing was sent. Some entries already in QuickBooks would change. Approve the list below to go ahead."; tone = "acct-qb-warn"; }
  else if (l.entries === 0 && !sent) state = `Nothing to send for ${monthLabel}${l.notes.length > 0 ? "" : ": no checked sales, invoices or payouts you can see"}.`;
  else if (l.needed.length > 0) { state = `${l.needed.length} account name${l.needed.length === 1 ? "" : "s"} not set yet`; tone = "acct-qb-warn"; }
  else if (changed) { state = `Changed after sending: ${sent?.changed_after?.map(c => c.effect ?? day(c.date)).join("; ")}`; tone = "acct-qb-warn"; }
  else if (sent?.status === "sent") { state = `Sent ${when(sent.finished_at)}${sent.automatic ? " (automatic)" : ""} · ${counts(sent.counts)}`; tone = "acct-qb-good"; }
  else if (sent?.status === "failed") { state = `Not sent: ${sent.error ?? ""}`; tone = "acct-qb-bad"; }
  else if (!connected && fileChanged) { state = `Changed after your file: ${l.export?.changed_after.map(c => c.effect ?? day(c.date)).join("; ")}`; tone = "acct-qb-warn"; }
  else if (!connected && l.export) { state = `Ready · ${entriesText(l.entries)} · file downloaded ${when(l.export.downloaded_at)}`; tone = "acct-qb-good"; }
  else state = `Ready · ${entriesText(l.entries)}${l.month.closed ? "" : " · this month was before months started closing, so it can still change"}`;
  return <div className={`acct-qb-row${tone === "acct-qb-warn" ? " acct-qb-row--changed" : ""}`}>
    <div>
      <strong>{l.name}</strong> <span className="acct-small acct-muted">· {connected ? `QuickBooks company "${l.connection?.company_name ?? "connected"}"` : "file to import"}</span>
      <div className={tone}>{state}</div>
      {connected && waiting !== null && waiting.plan !== null ? <div className="acct-small" role="group" aria-label="Corrections waiting for your approval">
        <div>These entries are already in QuickBooks and would be changed or removed:</div>
        <ul>
          {waiting.plan.update.map(k => <li key={`u${k}`}>Change {k}</li>)}
          {waiting.plan.remove.map(k => <li key={`d${k}`}>Remove {k}</li>)}
        </ul>
        {waiting.plan.create.length > 0 ? <div>{entriesText(waiting.plan.create.length)} would be added.</div> : null}
      </div> : null}
      {l.month.over && l.notes.length > 0 ? <div className="acct-small acct-muted">{l.notes.join(" ")}</div> : null}
    </div>
    <div className="acct-qb-actions">
      {!l.month.over || (l.entries === 0 && !sent) ? null : l.needed.length > 0 ? <button type="button" className="acct-button acct-button--outline" onClick={onNames}>Set the names</button> : <>
        {connected && !approved ? null : connected && waiting !== null ? <button type="button" className="acct-button" disabled={busy} onClick={() => onSend("change", waiting.plan_hash)}>Approve and send</button>
          : connected ? changed ? <button type="button" className="acct-button" disabled={busy} onClick={() => onSend("change")}>Send the change</button>
          : sent?.status === "sent" ? null
            : <button type="button" className="acct-button" disabled={busy} onClick={() => onSend("month")}>{sent?.status === "failed" ? "Try again" : "Send to QuickBooks"}</button> : null}
        {!connected && fileChanged && !changeFilesPaused ? <a className="acct-button" href={`${file}&change=1`}>The change only (.csv)</a> : null}
        <a className={connected ? "acct-small" : "acct-button acct-button--outline"} href={file}>{connected ? "File (.csv)" : "Journal entries (.csv)"}</a>
      </>}
    </div>
  </div>;
}

function MatchSection({ pick, locations, paused, onPick, onSaved, onError }: {
  readonly pick: QbLocationRow; readonly locations: readonly QbLocationRow[]; readonly paused: boolean; readonly onPick: (id: string) => void;
  readonly onSaved: (text: string) => void; readonly onError: (text: string) => void;
}) {
  const connected = pick.connection?.status === "active";
  const [accounts, setAccounts] = useState<Accounts>(() => Object.fromEntries(Object.entries(pick.settings?.accounts ?? {}).map(([k, v]) => [k, { name: v.name, id: v.id ?? null }])));
  const [entryPer, setEntryPer] = useState<"day" | "month">(pick.settings?.entry_per ?? "day");
  const [auto, setAuto] = useState(pick.settings?.auto_send ?? true);
  const [list, setList] = useState<readonly { id: string; name: string; type: string }[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // FX-06: the account matches, entry choice and auto-send are kept per location in this app session until a confirmed save.
  const [start] = useState(() => ({ accounts, entryPer, auto }));
  const kept = useKeptState({ kind: "quickbooks.match", path: `/api/v1/locations/${pick.id}`, label: `QuickBooks accounts for ${pick.name}`, value: { accounts, entryPer, auto }, initial: start,
    restore: (value) => { setAccounts(value.accounts); setEntryPer(value.entryPer); setAuto(value.auto); } });
  useEffect(() => {
    if (!connected) return;
    let live = true;
    void fetch(`/api/v1/accountant/quickbooks/accounts?location=${pick.id}`).then(async r => {
      const d = await r.json().catch(() => ({})) as { accounts?: { id: string; name: string; type: string }[]; message?: string };
      if (!live) return;
      if (r.ok && d.accounts) setList(d.accounts); else setListError(d.message ?? "Your accounts could not be loaded from QuickBooks.");
    }).catch(() => { if (live) setListError("Your accounts could not be loaded from QuickBooks."); });
    return () => { live = false; };
  }, [connected, pick.id]);
  const others = locations.filter(l => l.id !== pick.id && l.settings && Object.keys(l.settings.accounts).length > 0);
  const known = useMemo(() => [...new Set(locations.flatMap(l => Object.values(l.settings?.accounts ?? {}).map(a => a.name)))].sort(), [locations]);
  const needed = new Set(pick.needed.map(n => n.key));
  const set = (key: string, name: string, id: string | null) => setAccounts(a => ({ ...a, [key]: { name, id } }));
  function copyFrom(id: string) {
    const from = locations.find(l => l.id === id)?.settings?.accounts ?? {};
    setAccounts(a => {
      const next = { ...a };
      for (const line of pick.lines) {
        const v = from[line.key];
        if (v) next[line.key] = { name: v.name, id: null };
      }
      return next;
    });
  }
  async function save() {
    setSaving(true); kept.markSubmitted();
    const r = await post("/api/v1/accountant/quickbooks/settings", { location_id: pick.id, accounts, entry_per: entryPer, auto_send: auto });
    setSaving(false);
    if (r.ok) { kept.confirmSaved(); onSaved(`Saved for ${pick.name}.`); } else onError(String(r.data.message ?? "That did not save."));
  }
  const valueOf = (key: string) => {
    const a = accounts[key];
    if (!a || !list) return "";
    return (a.id && list.some(x => x.id === a.id) ? a.id : list.find(x => x.name.toLowerCase() === a.name.trim().toLowerCase())?.id) ?? "";
  };
  return <section className="acct-qb-card" aria-labelledby="qb-map">
    <KeptNotice session={kept} />
    <div className="acct-qb-row acct-qb-row--head">
      <h2 id="qb-map">2 · Match our lines to your accounts · {pick.name}</h2>
      {locations.length > 1 ? <select aria-label="Location" className="acct-qb-input" value={pick.id} onChange={e => onPick(e.target.value)}>
        {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</select> : null}
    </div>
    <p className="acct-small acct-muted">Done once per company. {connected ? "The lists come from that company's QuickBooks." : "Type each name exactly as it is in that company's chart of accounts (a sub-account as Parent:Sub)."}
      {others.length > 0 ? <> Copy the names from <select aria-label="Copy the names from" className="acct-qb-copy" value="" onChange={e => { if (e.target.value) copyFrom(e.target.value); }}>
        <option value="">another location…</option>{others.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></> : null}</p>
    {listError ? <p role="alert" className="acct-alert">{listError}</p> : null}
    {pick.lines.length === 0 ? <p className="acct-muted">Nothing to match yet: this location has no sales, fuel invoices or payouts you can see in the months so far.</p>
      : <div className="acct-table-card"><table className="acct-qb-table">
        <thead><tr><th scope="col">Our line</th><th scope="col">Goes in as</th><th scope="col">Your QuickBooks account</th></tr></thead>
        <tbody>{pick.lines.map(line => <tr key={line.key} className={needed.has(line.key) ? "acct-qb-missing" : undefined}>
          <th scope="row">{line.label}<div className="acct-small acct-muted">{line.hint}</div></th>
          <td>{line.side}</td>
          <td>{connected && list ? <select aria-label={`${line.label} account`} className="acct-qb-input" value={valueOf(line.key)}
              onChange={e => { const x = list.find(r => r.id === e.target.value); if (x) set(line.key, x.name, x.id); else set(line.key, "", null); }}>
              <option value="">{line.optional ? "Leave out" : "Not set"}</option>
              {list.map(x => <option key={x.id} value={x.id} disabled={x.type === "Accounts Payable" || x.type === "Accounts Receivable"}>{x.name}</option>)}
            </select>
            : <input aria-label={`${line.label} account`} className="acct-qb-input" list="qb-known" maxLength={200} placeholder={connected ? "Loading your accounts…" : line.optional ? "Leave empty to leave out" : "Not set"}
              disabled={connected && !listError} value={accounts[line.key]?.name ?? ""} onChange={e => set(line.key, e.target.value, null)} />}</td>
        </tr>)}</tbody>
      </table><datalist id="qb-known">{known.map(k => <option key={k} value={k} />)}</datalist></div>}
    <fieldset className="acct-qb-options">
      <legend className="acct-small">Sales, lottery and over/short go in as</legend>
      <label className="acct-check"><input type="radio" name="per" checked={entryPer === "day"} onChange={() => setEntryPer("day")} /> One entry per day</label>
      <label className="acct-check"><input type="radio" name="per" checked={entryPer === "month"} onChange={() => setEntryPer("month")} /> One entry for the month</label>
      <label className="acct-check"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} /> Send automatically when a month closes{paused ? " (paused for now)" : ""}</label>
    </fieldset>
    <div className="acct-qb-foot"><span className="acct-small acct-muted">Payouts and fuel invoices always go one by one, each with its date.</span>
      <button type="button" className="acct-button" disabled={saving} onClick={() => void save()}>Save</button></div>
  </section>;
}
