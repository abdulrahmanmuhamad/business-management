"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { authClient } from "../../lib/auth-client";
import { apiGet, ApiRequestError, apiSend, idempotencyKey } from "../module-client-utils";
import { KeptNotice, useKeptState } from "../form-session";
import { useToast } from "../toast";
import { MonthChecklist } from "./month-checklist";
import { csvText } from "../../lib/csv-text";

interface Cell {
  readonly location_id: string; readonly closes_at: string; readonly closed: boolean; readonly changes_after_close: number; readonly provisional?: boolean | null;
  readonly copy_stuck?: boolean;
  readonly reopening: { readonly id: string; readonly ends_at: string; readonly reason: string; readonly managers_may_fix: boolean; readonly changes: number } | null;
}
interface Overview {
  readonly starts_with: string | null;
  readonly passkey_fresh: boolean;
  readonly locations: readonly { readonly id: string; readonly name: string; readonly timezone: string }[];
  readonly months: readonly { readonly month: string; readonly cells: readonly Cell[] }[];
}
interface Field { readonly field: string; readonly before: unknown; readonly after: unknown }
interface Change { readonly id: string; readonly record_type: string; readonly operation: string; readonly business_date: string; readonly changed_at: string; readonly who: string | null; readonly why: string | null;
  readonly version?: number; readonly fields?: readonly Field[] }
interface Version { readonly version: number; readonly closed_at: string | null; readonly open: boolean; readonly reason: string | null; readonly opened_by: string | null; readonly changes: number;
  readonly copy?: { readonly frozen_at: string; readonly provisional: boolean; readonly provenance?: "as_closed" | "captured_later" | "derived"; readonly missing: { readonly pos_days?: readonly string[]; readonly fuel_costs?: number } } | null }
interface ChangesView { readonly key: string; readonly items: readonly Change[]; readonly versions: readonly Version[] }
const shown = (value: unknown) => value === null || value === undefined ? "—" : typeof value === "string" ? value : JSON.stringify(value);
const fieldName = (field: string) => field.replaceAll("_", " ");
/** What a provisional month was missing when it closed (migration 194). */
const missingText = (m: { readonly pos_days?: readonly string[]; readonly fuel_costs?: number }) => [
  m.pos_days && m.pos_days.length > 0 ? `${m.pos_days.length} POS ${m.pos_days.length === 1 ? "day" : "days"} (${m.pos_days.slice(0, 6).map(d => String(Number(d.slice(8, 10)))).join(", ")}${m.pos_days.length > 6 ? ", …" : ""})` : "",
  m.fuel_costs ? `${m.fuel_costs} fuel ${m.fuel_costs === 1 ? "cost" : "costs"}` : ""].filter(Boolean).join(" · ") || "inputs";
const stampOf = (value: string | null) => value === null ? "" : new Date(value).toLocaleString("en-US", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
/** FIN-07: every version of the month as a CSV, one line per changed field (undoing a version's lines gives the one before). */
function versionsCsv(view: ChangesView, place: string, month: string): string {
  const quote = csvText;
  const lines = [["Location", "Month", "Version", "Version closed", "Why reopened", "Reopened by", "Record", "Business date", "Change", "Field", "Before", "After", "Changed by", "Changed at"]];
  for (const v of view.versions) {
    const items = view.items.filter((item) => (item.version ?? 2) === v.version);
    const head = [place, month, String(v.version), v.open ? "open now" : stampOf(v.closed_at), v.reason ?? (v.version === 1 ? "As it closed" : ""), v.opened_by ?? ""];
    if (items.length === 0) { lines.push([...head, "", "", "", "", "", "", "", ""]); continue; }
    for (const item of items) for (const f of (item.fields?.length ? item.fields : [{ field: "", before: null, after: null }]))
      lines.push([...head, recordLabel[item.record_type] ?? "Record", item.business_date, item.operation === "DELETE" ? "removed" : item.operation === "INSERT" ? "added" : "changed",
        fieldName(f.field), f.field ? shown(f.before) : "", f.field ? shown(f.after) : "", item.who ?? "", stampOf(item.changed_at)]);
  }
  return `${lines.map((line) => line.map(quote).join(",")).join("\r\n")}\r\n`;
}

const monthName = (month: string, short = false) => new Date(`${month}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", ...(short ? {} : { year: "numeric" }) });
const at = (iso: string, timeZone: string) => new Date(iso).toLocaleString("en-US", { timeZone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
  .replace(/^([A-Za-z]+) (\d+),/u, "$2 $1,");
const hoursLeft = (iso: string) => Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / 3_600_000));
const recordLabel: Readonly<Record<string, string>> = {
  operation_record_revisions: "Payout or safe drop", cash_movements: "Cash movement", ebt_entries: "EBT", fuel_ledger_days: "Fuel day",
  fuel_ledger_deliveries: "Fuel delivery", fuel_ledger_edits: "Fuel table edit", lottery_closings: "Lottery closing", lottery_days: "Lottery day",
  pos_docs: "POS report", pnc_receipts: "PNC receipt", time_log_revisions: "Hours", unscheduled_work_revisions: "Unscheduled work",
  fuel_delivery_invoices: "Fuel invoice cost"
};

function Chip({ tone, children }: { readonly tone: "open" | "closed" | "reopened"; readonly children: ReactNode }) {
  return <span className={`months-chip months-chip--${tone}`}>{children}</span>;
}

/** Reports → Months (owner, 19 Nov 2026): close and reopen months, exactly as the canvas board "Owner · Months". */
export function MonthsClient() {
  const [data, setData] = useState<Overview | null>(null), [error, setError] = useState("");
  const [dialog, setDialog] = useState<{ month: string; locationId: string } | null>(null);
  const [reason, setReason] = useState(""), [managers, setManagers] = useState(false), [busy, setBusy] = useState(false), [dialogError, setDialogError] = useState("");
  // FX-06: an unfinished reopen (month, location, reason, managers) is kept in this app session until the month is reopened;
  // Cancel or Discard clears it. The passkey confirmation is never kept.
  const kept = useKeptState({ kind: "months.reopen", path: "", label: "Month reopening", value: { dialog, reason, managers }, initial: { dialog, reason: "", managers: false },
    restore: (value) => { setDialog(value.dialog); setReason(value.reason); setManagers(value.managers); } });
  const [changes, setChanges] = useState<ChangesView | null>(null);
  const toast = useToast();

  const load = useCallback(async () => {
    try { setData(await apiGet<Overview>("/api/v1/months")); setError(""); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Months could not be loaded."); }
  }, []);
  useEffect(() => { const handle = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(handle); }, [load]);

  if (error) return <p className="module-message module-message--error" role="alert">{error}</p>;
  if (data === null) return <p className="muted">Loading…</p>;
  const zone = (id: string) => data.locations.find(location => location.id === id)?.timezone ?? "America/New_York";
  const name = (id: string) => data.locations.find(location => location.id === id)?.name ?? "";
  const open = data.months.flatMap(month => month.cells.filter(cell => cell.reopening !== null).map(cell => ({ month: month.month, cell })));

  async function start() {
    setBusy(true);
    try { await apiSend("/api/v1/months/start", "POST", {}, idempotencyKey("months-start")); await load(); }
    catch (caught) { toast.error(caught instanceof Error ? caught.message : "This could not be done."); }
    finally { setBusy(false); }
  }
  async function reopen() {
    if (dialog === null) return;
    if (reason.trim().length < 3) { setDialogError("Write why you are reopening it."); return; }
    setBusy(true); setDialogError(""); kept.markSubmitted();
    try {
      // A fresh passkey sign-in confirms it is the owner (skipped when the owner just signed in with the passkey).
      if (!data?.passkey_fresh) {
        const signed = await authClient.signIn.passkey();
        if (signed.error !== null) { setDialogError(signed.error.message ?? "The passkey was not confirmed."); return; }
      }
      // Post-#227 audit F02: the month's closed copy is saved before it can be reopened. While the worker is still
      // saving it (425), say so and ask again every 3 seconds, for up to 2 minutes.
      for (let tries = 0; ; tries += 1) {
        try {
          await apiSend("/api/v1/months/reopen", "POST", { locationId: dialog.locationId === "all" ? null : dialog.locationId, month: dialog.month,
            reason: reason.trim(), managersMayFix: managers }, idempotencyKey("months-reopen"));
          break;
        } catch (pending) {
          if (!(pending instanceof ApiRequestError) || pending.status !== 425 || tries >= 40) throw pending;
          setDialogError("Saving the closed copy of this month first. This takes about a minute…");
          await new Promise(resolve => setTimeout(resolve, 3_000));
        }
      }
      setDialogError("");
      toast.success(`${monthName(dialog.month, true)} is open for fixes for 24 hours.`);
      kept.confirmSaved(); setDialog(null); setReason(""); setManagers(false); await load();
    } catch (caught) { setDialogError(caught instanceof Error ? caught.message : "The month could not be reopened."); }
    finally { setBusy(false); }
  }
  async function closeAgain(reopeningId: string, month: string) {
    setBusy(true);
    try { await apiSend("/api/v1/months/close", "POST", { reopeningId }, idempotencyKey("months-close")); toast.success(`${monthName(month, true)} is closed again.`); await load(); }
    catch (caught) { toast.error(caught instanceof Error ? caught.message : "This could not be done."); }
    finally { setBusy(false); }
  }
  async function retryCopy(locationId: string, month: string) {
    setBusy(true);
    try {
      await apiSend("/api/v1/months/copy-retry", "POST", { locationId, month }, idempotencyKey("months-copy-retry"));
      toast.success(`Saving the closed copy of ${monthName(month, true)} again. Reopen it in a minute.`); await load();
    } catch (caught) { toast.error(caught instanceof Error ? caught.message : "This could not be done."); }
    finally { setBusy(false); }
  }
  async function showChanges(locationId: string, month: string) {
    const key = `${locationId}:${month}`;
    if (changes?.key === key) { setChanges(null); return; }
    try { const result = await apiGet<{ items: Change[]; versions?: Version[] }>(`/api/v1/months/changes?location=${locationId}&month=${month}`); setChanges({ key, items: result.items, versions: result.versions ?? [] }); }
    catch (caught) { toast.error(caught instanceof Error ? caught.message : "Changes could not be loaded."); }
  }

  function cellView(month: string, cell: Cell, wide: boolean) {
    const tz = zone(cell.location_id);
    return <>
      {cell.reopening !== null ? <Chip tone="reopened"><strong>Reopened · closes again in {hoursLeft(cell.reopening.ends_at)} h</strong></Chip>
        : cell.closed ? <Chip tone="closed">Closed{wide ? ` · ${at(cell.closes_at, tz)}` : ""}</Chip>
        : <Chip tone="open">Open · closes {at(cell.closes_at, tz)}</Chip>}
      {cell.closed && cell.provisional === true ? <button type="button" className="months-link" title="It closed with missing inputs. See what was missing."
        onClick={() => void showChanges(cell.location_id, month)}>Closed with missing inputs</button> : null}
      {cell.copy_stuck === true ? <button type="button" className="months-link" disabled={busy} title="The closed copy of this month could not be saved, so it cannot be reopened yet."
        onClick={() => void retryCopy(cell.location_id, month)}>Try saving the copy again</button> : null}
      {cell.changes_after_close > 0 && !wide ? <button type="button" className="months-link" onClick={() => void showChanges(cell.location_id, month)}>{cell.changes_after_close} {cell.changes_after_close === 1 ? "change" : "changes"}</button> : null}
      {cell.closed && cell.reopening === null && !wide ? <button type="button" className="months-link" onClick={() => { setDialog({ month, locationId: cell.location_id }); setDialogError(""); }}>Reopen</button> : null}
    </>;
  }

  return <div className="months-page">
    <div>
      <h1>Months</h1>
      <p className="months-lead">A month closes by itself 36 hours after its last day. After that nobody can add, change or cancel anything dated in it.</p>
    </div>
    {data.starts_with === null ? <section className="months-card months-start">
      <p>Months are not being closed for your business yet. Once you start, each month closes 36 hours after its last day, starting with {monthName(data.months[0]?.month ?? new Date().toISOString().slice(0, 7) + "-01")}.</p>
      <button type="button" className="months-button" disabled={busy} onClick={() => void start()}>Start closing months</button>
    </section> : null}
    <MonthChecklist months={data.months.filter(month => month.cells.some(cell => !cell.closed || cell.reopening !== null)).map(month => month.month)}
      monthName={month => monthName(month)} timezoneOf={id => data.locations.find(location => location.id === id)?.timezone ?? "America/New_York"} />
    <div className="months-layout">
      <div className="months-card months-table-card">
        <div className="months-scroll">
          <table className="months-table">
            <thead><tr><th scope="col">Month</th>{data.locations.map(location => <th scope="col" key={location.id}>{location.name}</th>)}</tr></thead>
            <tbody>{data.months.map(month => {
              const first = month.cells[0];
              const same = first !== undefined && data.locations.length > 1 && month.cells.every(cell => cell.reopening === null && first.reopening === null && cell.copy_stuck !== true
                && cell.closed === first.closed && cell.closes_at === first.closes_at);
              const reopened = month.cells.some(cell => cell.reopening !== null);
              const changed = month.cells.reduce((sum, cell) => sum + cell.changes_after_close, 0);
              return <tr key={month.month} className={reopened ? "months-row--reopened" : undefined}>
                <th scope="row">{monthName(month.month)}</th>
                {same && first !== undefined ? <td colSpan={month.cells.length}>
                  {cellView(month.month, first, true)}
                  {changed > 0 ? <button type="button" className="months-link" onClick={() => void showChanges(first.location_id, month.month)}>{changed} {changed === 1 ? "change" : "changes"} after closing</button> : null}
                  {first.closed ? <button type="button" className="months-link" onClick={() => { setDialog({ month: month.month, locationId: "all" }); setDialogError(""); }}>Reopen</button> : null}
                </td> : month.cells.map(cell => <td key={cell.location_id}>{cellView(month.month, cell, false)}</td>)}
              </tr>;
            })}</tbody>
          </table>
        </div>
        {changes !== null ? <div className="months-changes">
          <h2>Changes after closing · {name(changes.key.split(":")[0] ?? "")}</h2>
          {changes.versions.length > 0 && <>
            <ol className="months-versions" aria-label="Versions of this month">{changes.versions.map((v) => <li key={v.version}>
              <strong>Version {v.version}</strong> · {v.version === 1 ? `as it closed ${stampOf(v.closed_at)}` : `${v.open ? "open now" : `closed again ${stampOf(v.closed_at)}`} · reopened by ${v.opened_by ?? "the owner"}${v.reason ? ` · "${v.reason}"` : ""} · ${v.changes} ${v.changes === 1 ? "change" : "changes"}`}
              {v.copy ? <>
                {v.copy.provisional ? <span className="months-fields"><span>Closed with missing inputs · missing: {missingText(v.copy.missing)}</span></span> : null}
                {" "}<a className="months-link" href={`/api/v1/months/copy?location=${encodeURIComponent(changes.key.split(":")[0] ?? "")}&month=${encodeURIComponent(changes.key.split(":")[1] ?? "")}&version=${v.version}`}
                  download>{v.copy.provenance === "captured_later" ? `Download (captured ${stampOf(v.copy.frozen_at)}, after it closed)` : "Download as closed"}</a></> : !v.open && v.closed_at !== null ? <span className="muted"> · no copy kept</span> : null}</li>)}</ol>
            <button type="button" className="months-link" onClick={() => {
              const [loc = "", month = ""] = changes.key.split(":"), place = name(loc);
              const blob = new Blob([versionsCsv(changes, place, month)], { type: "text/csv" }), link = document.createElement("a");
              link.href = URL.createObjectURL(blob); link.download = `month-change-history-${month.slice(0, 7)}-${place.replace(/[^A-Za-z0-9]+/gu, "-")}.csv`; link.click(); URL.revokeObjectURL(link.href);
            }}>Download change history (CSV)</button>
          </>}
          {changes.items.length === 0 ? <p className="muted">None.</p> : <ul>{changes.items.map(item => <li key={item.id}>
            <span>{item.version ? `Version ${item.version} · ` : ""}{recordLabel[item.record_type] ?? "Record"} for {new Date(`${item.business_date}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", day: "numeric", month: "short" })}
              {item.operation === "DELETE" ? " (removed)" : item.operation === "INSERT" ? " (added)" : " (changed)"} · by {item.who ?? "someone"}{item.why ? ` · "${item.why}"` : ""}
              {item.fields && item.fields.length > 0 && <span className="months-fields">{item.fields.slice(0, 8).map((f) => <span key={f.field}>{fieldName(f.field)}: {shown(f.before)} → {shown(f.after)}</span>)}</span>}</span>
            <small>{new Date(item.changed_at).toLocaleString("en-US", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</small></li>)}</ul>}
        </div> : null}
        {open.map(({ month, cell }) => cell.reopening === null ? null : <div className="months-footer" key={cell.reopening.id}>
          <span>{name(cell.location_id)} · {monthName(month, true)} is open for fixes. Changes so far: {cell.reopening.changes}.</span>
          <button type="button" className="months-button" disabled={busy} onClick={() => void closeAgain(cell.reopening?.id ?? "", month)}>Close {monthName(month, true)} again</button>
        </div>)}
      </div>

      {dialog !== null ? <section role="dialog" aria-labelledby="months-reopen" className="months-dialog">
        <h2 id="months-reopen">Reopen {monthName(dialog.month)}</h2>
        <KeptNotice session={kept} />
        <label className="months-field">Location
          <select value={dialog.locationId} onChange={event => setDialog({ ...dialog, locationId: event.target.value })}>
            {data.locations.filter(location => data.months.find(month => month.month === dialog.month)?.cells.find(cell => cell.location_id === location.id)?.closed)
              .map(location => <option key={location.id} value={location.id}>{location.name}</option>)}
            <option value="all">All locations</option>
          </select></label>
        <label className="months-field">Why are you reopening it? (required)
          <textarea rows={3} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
        <label className="months-check"><input type="checkbox" checked={managers} onChange={event => setManagers(event.target.checked)} /> Let managers fix it too</label>
        <ul className="months-notes">
          <li>Employees stay locked out.</li>
          <li>Every change keeps the old and new value, who and why.</li>
          <li>Your accountant gets an email and a notice for each change.</li>
          <li>It closes again by itself in 24 hours, or when you press Close.</li>
        </ul>
        {dialogError ? <p className="module-message module-message--error" role="alert">{dialogError}</p> : null}
        <button type="button" className="months-button months-button--big" disabled={busy} onClick={() => void reopen()}>Confirm with passkey and reopen</button>
        <button type="button" className="months-link" onClick={() => { kept.cancel(); setDialog(null); setReason(""); setManagers(false); }}>Cancel</button>
        <div className="months-dialog__foot">Reopening is the only way to change a closed month.</div>
      </section> : null}
    </div>
  </div>;
}
