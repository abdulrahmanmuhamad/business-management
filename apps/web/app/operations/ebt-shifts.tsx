"use client";

import { KeptNotice, useKeptForm } from "../form-session";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { EntryPhotoGallery } from "./entry-photo-field";
import { InvoicePhotoPicker, useInvoicePhotos } from "./fuel-invoice-photos";
import { EbtHistoryPanel } from "./ebt-history-panel";
import { apiGet, apiSend, intentFor, idempotencyKey } from "../module-client-utils";

/**
 * EBT (owner, 14 Nov 2026): one box per shift of the station's shift pattern for the day. The people working a shift
 * add its EBT with a photo of the EBT slip; several entries per shift add up. EBT counts in the day's payout total.
 * The person who entered an entry can change or delete it within 36 hours; owners and managers any time; everyone else
 * sees it read only. Owners and managers also get the EBT history below.
 */
interface Entry {
  readonly id: string; readonly amount_cents: number; readonly note: string; readonly version: number;
  readonly created_by: string; readonly created_by_me: boolean; readonly created_at: string;
  readonly edited: boolean; readonly updated_by: string; readonly updated_at: string;
  readonly photos: readonly string[]; readonly can_change: boolean;
}
interface Shift {
  readonly position: number; readonly label: string; readonly start: string | null; readonly end: string | null;
  readonly people: readonly string[]; readonly mine: boolean; readonly total_cents: number;
  readonly entries: readonly Entry[]; readonly can_add: boolean;
}
export interface EbtDayData {
  readonly business_date: string; readonly today: string; readonly manage: boolean; readonly can_write: boolean;
  readonly total_cents: number; readonly shifts_entered: number; readonly shifts_count: number; readonly shifts: readonly Shift[];
}

export const ebtMoney = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function clockTime(value: string | null): string {
  if (value === null) return "";
  const [h, m] = value.split(":").map(Number) as [number, number];
  return new Date(Date.UTC(2000, 0, 1, h, m)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
}
export const shiftTitle = (shift: Pick<Shift, "label" | "start" | "end">) =>
  shift.start === null || shift.end === null ? shift.label : `${shift.label} · ${clockTime(shift.start)} – ${clockTime(shift.end)}`;
const longDate = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${date}T00:00:00Z`));
const errorText = (error: unknown) => error instanceof Error ? error.message : "That did not work. Try again.";
/** "186.40", "$1,200", "0" → cents; undefined when it is not an amount. */
export function parseCents(text: string): number | undefined {
  const value = text.trim().replace(/^\$/u, "").replaceAll(",", "");
  if (!/^\d{1,6}(\.\d{1,2})?$/u.test(value)) return undefined;
  const cents = Math.round(Number(value) * 100);
  return cents <= 10_000_000 ? cents : undefined;
}

export function EbtShifts({ locationId, businessDate, timezone }: { readonly locationId: string; readonly businessDate: string; readonly timezone: string }) {
  const root = `/api/v1/locations/${locationId}/ebt-entries`;
  const [data, setData] = useState<EbtDayData | null>(null), [problem, setProblem] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ shift: Shift; entry: Entry | null } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Only the newest request may change the page: a slow answer for an earlier day never replaces the current one.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    try { const next = await apiGet<EbtDayData>(`${root}?business_date=${businessDate}`); if (ticket === latest.current) { setData(next); setProblem(null); } }
    catch (error) { if (ticket === latest.current) setProblem(errorText(error)); }
  }, [root, businessDate]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  const time = (value: string) => new Date(value).toLocaleTimeString("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit" });

  if (problem !== null && data === null) return <section className="module-card" aria-label="EBT"><h2>EBT</h2><p role="alert">{problem}</p></section>;
  if (data === null) return <section className="module-card" aria-label="EBT"><h2>EBT</h2><p role="status">Loading EBT…</p></section>;
  const future = data.business_date > data.today;
  return <section className="ebt-shifts module-stack" aria-label="EBT">
    <div className="module-card ebt-shifts__summary">
      <h2>EBT · {longDate(data.business_date)}</h2>
      <strong className="ebt-shifts__total">{ebtMoney(data.total_cents)}</strong>
      <p className="field-note">Added to this day&apos;s payouts · {data.shifts_entered} of {data.shifts_count} shift{data.shifts_count === 1 ? "" : "s"} entered</p>
    </div>
    {notice && <p className="module-message module-message--success" role="status">{notice}</p>}
    {future && <p className="field-note">This day has not started yet.</p>}
    {data.shifts.map((shift) => {
      const state = shift.mine ? "mine" : shift.entries.length > 0 ? "entered" : "missing";
      return <article key={shift.position} className={`module-card ebt-shift${shift.mine ? " ebt-shift--mine" : ""}`} aria-label={shiftTitle(shift)}>
        <div className="ebt-shift__head">
          <h3>{shiftTitle(shift)}</h3>
          <span className={`ebt-shift__badge ebt-shift__badge--${state}`}>{state === "mine" ? "Your shift" : state === "entered" ? "Entered" : "Not entered"}</span>
        </div>
        <p className="field-note">{shift.people.length > 0 ? shift.people.join(", ") : "Nobody scheduled"}</p>
        {shift.entries.map((entry) => <div key={entry.id} className="ebt-entry">
          <EntryPhotoGallery compact canView evidenceIds={entry.photos} />
          <div className="ebt-entry__text">
            <strong>{ebtMoney(entry.amount_cents)}</strong>
            <small>{entry.created_by}{entry.created_by_me ? " (you)" : ""} · {time(entry.created_at)}{entry.edited ? ` · changed by ${entry.updated_by}` : ""}</small>
            {entry.note && <small>{entry.note}</small>}
          </div>
          {entry.can_change
            ? <button type="button" className="module-button module-button--secondary ebt-entry__edit" aria-label={`Change EBT ${ebtMoney(entry.amount_cents)}`}
                onClick={() => { setNotice(null); setDialog({ shift, entry }); }}>Edit</button>
            : <span className="ebt-entry__view">View only</span>}
        </div>)}
        {shift.entries.length === 0 && !shift.can_add && <p className="field-note">Only the people working this shift (and managers) can add EBT here.</p>}
        {shift.entries.length > 0 && <div className="ebt-shift__total"><span>Shift total</span><strong>{ebtMoney(shift.total_cents)}</strong></div>}
        {shift.can_add && <button type="button" className="module-button ebt-shift__add" onClick={() => { setNotice(null); setDialog({ shift, entry: null }); }}>
          + Add EBT<span className="visually-hidden"> for {shift.label}</span></button>}
      </article>;
    })}
    <p className="field-note">The shifts come from the shift pattern on the calendar. Enter $0.00 when a shift had no EBT. You can change or delete your own entries for 36 hours; other people&apos;s entries are view only. Managers and the owner can change any entry.</p>
    {dialog !== null && <EbtDialog root={root} locationId={locationId} day={data} shift={dialog.shift} entry={dialog.entry}
      onClose={() => setDialog(null)} onSaved={async (message) => { setDialog(null); setNotice(message); await load(); }} />}
    {data.manage && <EbtHistoryPanel locationId={locationId} today={data.today} />}
  </section>;
}

function EbtDialog({ root, locationId, day, shift, entry, onClose, onSaved }: {
  readonly root: string; readonly locationId: string; readonly day: EbtDayData; readonly shift: Shift; readonly entry: Entry | null;
  readonly onClose: () => void; readonly onSaved: (message: string) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const photos = useInvoicePhotos(locationId);
  const [amount, setAmount] = useState(entry === null ? "" : (entry.amount_cents / 100).toFixed(2));
  const [note, setNote] = useState(entry?.note ?? "");
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null), [confirming, setConfirming] = useState(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  const needPhotos = entry === null;

  // FX-06: unsent typing is kept when leaving with the dialog open; Cancel discards it; a confirmed save forgets it.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "ebt.entry", path: root, date: day.business_date, record: `${String(shift.position)}:${entry?.id ?? "new"}`, label: "EBT amount" });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cents = parseCents(amount);
    if (cents === undefined) { setMessage("Enter the EBT amount, for example 186.40."); return; }
    if (photos.failed) { setMessage("Remove the photo that did not upload, or take it again."); return; }
    if (photos.busy) { setMessage("Wait until the photo finishes uploading."); return; }
    if (needPhotos && photos.evidenceIds.length === 0) { setMessage("Attach a photo of the EBT slip."); return; }
    setBusy(true); setMessage(null);
    try {
      if (entry === null) {
        await apiSend(root, "POST", { business_date: day.business_date, position: shift.position, amount_cents: cents, note: note.trim(), photos: photos.evidenceIds }, idempotencyKey("ebt-entry"), undefined, undefined, intentFor("ebt.entry", root));
      } else {
        await apiSend(`${root}/${entry.id}`, "PATCH", { expected_version: entry.version, amount_cents: cents, note: note.trim(),
          photos: photos.evidenceIds.length > 0 ? photos.evidenceIds : null }, idempotencyKey("ebt-entry-change"), undefined, undefined, intentFor("ebt.entry", root));
      }
      kept.saved(); photos.clear(); await onSaved(entry === null ? "EBT saved. It is added to this day's payouts." : "EBT changed.");
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (entry === null) return;
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/${entry.id}`, "DELETE", { expected_version: entry.version }, idempotencyKey("ebt-entry-delete"), undefined, undefined, intentFor("ebt.entry", root)); await onSaved("EBT entry deleted. It no longer counts in payouts."); }
    catch (error) { setMessage(errorText(error)); setConfirming(false); }
    finally { setBusy(false); }
  }
  return <dialog ref={ref} className="fuel-ledger__dialog ebt-dialog" aria-labelledby="ebt-dialog-h" onCancel={(event) => { event.preventDefault(); kept.cancel(); onClose(); }}>
    <div className="fuel-ledger__dialog-head">
      <div><h2 id="ebt-dialog-h">{entry === null ? "Add EBT" : "Change EBT"}</h2><p className="field-note">{shiftTitle(shift)} · {longDate(day.business_date)}</p></div>
      <button type="button" className="module-button module-button--secondary fuel-ledger__close" aria-label="Close" onClick={() => { kept.cancel(); onClose(); }}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
      </button>
    </div>
    <form ref={formRef} onSubmit={(event) => void submit(event)} className="module-stack">
      <KeptNotice session={kept.session} discardable={false} />
      <label className="form-field ebt-dialog__amount"><span>EBT amount</span>
        <input name="amount" data-request-field="amount_cents" inputMode="decimal" autoComplete="off" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="0.00" required /></label>
      {entry !== null && <div className="form-field"><span className="entry-photo__label">Photo on file</span><EntryPhotoGallery canView evidenceIds={entry.photos} /></div>}
      <InvoicePhotoPicker name="EBT slip" hint="Take a photo of the EBT slip (more than one if it is long)." label={entry === null ? "Photo of the EBT slip" : "New photo (replaces the one on file)"} required={entry === null}
        photos={photos.photos} onAdd={photos.add} onRemove={photos.remove} />
      <label className="form-field"><span>Note (optional)</span><input name="note" value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} /></label>
      <div className="fuel-ledger__actions ebt-dialog__actions">
        {entry !== null && !confirming && <button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => setConfirming(true)}>Delete</button>}
        <button type="button" className="module-button module-button--secondary" onClick={() => { kept.cancel(); onClose(); }}>Cancel</button>
        <button type="submit" className="module-button" disabled={busy || photos.busy || (needPhotos && photos.evidenceIds.length === 0)}>Save EBT</button>
      </div>
      {confirming && <div className="ebt-dialog__confirm" role="group" aria-label="Delete this EBT entry">
        <p>Delete {ebtMoney(entry?.amount_cents ?? 0)}? It stops counting in payouts. The record stays in the history.</p>
        <div className="fuel-ledger__actions">
          <button type="button" className="module-button module-button--secondary" onClick={() => setConfirming(false)}>Keep it</button>
          <button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void remove()}>Delete EBT entry</button>
        </div>
      </div>}
    </form>
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
  </dialog>;
}

/** On Safe Drops & Payouts: the day's EBT, which counts in the payout total. Read only; EBT is entered on the EBT tab. */
export function EbtInPayouts({ locationId, businessDate }: { readonly locationId: string; readonly businessDate: string }) {
  const [data, setData] = useState<EbtDayData | null>(null);
  useEffect(() => {
    let live = true;
    void apiGet<EbtDayData>(`/api/v1/locations/${locationId}/ebt-entries?business_date=${businessDate}`)
      .then((value) => { if (live) setData(value); }).catch(() => { if (live) setData(null); });
    return () => { live = false; };
  }, [locationId, businessDate]);
  if (data === null) return null;
  return <section className="module-card ebt-in-payouts" aria-label="EBT in payouts">
    <div className="section-heading-row"><h2>EBT · counted in payouts</h2><strong>{ebtMoney(data.total_cents)}</strong></div>
    <dl className="metric-list">{data.shifts.map((shift) => <div key={shift.position}><dt>EBT · {shift.label}</dt>
      <dd>{shift.entries.length === 0 ? "Not entered" : ebtMoney(shift.total_cents)}</dd></div>)}</dl>
    <p className="field-note">EBT is added and changed on the EBT tab. {data.shifts_entered} of {data.shifts_count} shift{data.shifts_count === 1 ? "" : "s"} entered.</p>
    <a className="text-link" href={`?location=${locationId}&date=${businessDate}&module=ebt`}>Open EBT →</a>
  </section>;
}
