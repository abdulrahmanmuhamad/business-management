"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { EntryPhotoGallery } from "./entry-photo-field";
import { InvoicePhotoPicker, useInvoicePhotos } from "./fuel-invoice-photos";
import { LotteryScratch } from "./lottery-scratch";
import { LotteryMonth } from "./lottery-month";
import { apiGet, apiSend, idempotencyKey } from "../module-client-utils";

/**
 * Lottery (owner, 15 Nov 2026). Day totals: Register (punched on the selling register) and Actual (the lottery machine
 * report) for Lotto sales and Lotto paid out; Scratch-off Actual comes from the scratch-off table. Over / short =
 * Actual − Register. Photos of the machine report and the register report. Owners and managers also get the month
 * view and the settings.
 */
export interface LotteryLine { readonly register: number | null; readonly actual: number | null }
export interface LotteryRow {
  readonly pack_id: string; readonly pack_version: number; readonly cell_id: string; readonly cell_number: number;
  readonly game_name: string; readonly book_number: string; readonly ticket_cents: number; readonly direction: "down" | "up";
  readonly opening: number; readonly closing: number | null; readonly sold: number | null; readonly total_cents: number | null;
  readonly started_today: boolean; readonly end_reason: "sold_out" | "replaced" | "removed" | null;
  readonly closing_by: string | null; readonly closing_at: string | null; readonly can_close: boolean;
}
export interface LotteryData {
  readonly business_date: string; readonly today: string; readonly manage: boolean; readonly owner: boolean; readonly can_write: boolean;
  readonly carry_over: boolean; readonly enter_first: string | null; readonly cells: number;
  readonly day: { readonly version: number; readonly created_by: string; readonly created_at: string; readonly updated_by: string;
    readonly updated_at: string; readonly can_change: boolean } | null;
  readonly lines: { readonly lotto: LotteryLine; readonly scratch: LotteryLine & { readonly missing: number }; readonly payout: LotteryLine };
  readonly photos: readonly { readonly evidence_id: string; readonly kind: "machine" | "register"; readonly added_by: string; readonly can_remove: boolean }[];
  readonly table: readonly LotteryRow[];
}

export const lotMoney = (cents: number | null) => cents === null ? "—"
  : `${cents < 0 ? "−" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const lotSigned = (cents: number) => cents === 0 ? "$0.00" : `${cents > 0 ? "+" : "−"}${lotMoney(Math.abs(cents))}`;
export const overShort = (line: LotteryLine) => line.register === null || line.actual === null ? null : line.actual - line.register;
export const toneOf = (cents: number | null) => cents === null ? "lottery-os--none" : cents > 0 ? "lottery-os--over" : cents < 0 ? "lottery-os--short" : "lottery-os--even";
export const longDate = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));
export const errorText = (error: unknown) => error instanceof Error ? error.message : "That did not work. Try again.";
/** "1,236.00", "$12" → cents; null for blank; undefined when it is not an amount. */
export function parseMoney(text: string): number | null | undefined {
  const value = text.trim().replace(/^\$/u, "").replaceAll(",", "");
  if (value === "") return null;
  if (!/^\d{1,7}(\.\d{1,2})?$/u.test(value)) return undefined;
  const cents = Math.round(Number(value) * 100);
  return cents <= 100_000_000 ? cents : undefined;
}
const asText = (cents: number | null) => cents === null ? "" : (cents / 100).toFixed(2);

type Tab = "day" | "table" | "month" | "settings";

export function LotteryDays({ locationId, businessDate, timezone, enabled, settingsVersion, canSettings, onSettings, onDate }: {
  readonly locationId: string; readonly businessDate: string; readonly timezone: string;
  readonly enabled: boolean; readonly settingsVersion: number; readonly canSettings: boolean;
  readonly onSettings: (value: { enabled: boolean; version: number }) => void; readonly onDate: (date: string) => void;
}) {
  const root = `/api/v1/locations/${locationId}/lottery-days`;
  const [tab, setTab] = useState<Tab>("day");
  const [data, setData] = useState<LotteryData | null>(null), [problem, setProblem] = useState<string | null>(null);
  // Kept here: saving reloads the day and remounts the form, so its own message would be lost.
  const [notice, setNotice] = useState<{ date: string; text: string } | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    try { const next = await apiGet<LotteryData>(`${root}?business_date=${businessDate}`); if (ticket === latest.current) { setData(next); setProblem(null); } }
    catch (error) { if (ticket === latest.current) setProblem(errorText(error)); }
  }, [root, businessDate]);
  useEffect(() => { if (!enabled) return; const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load, enabled]);

  if (!enabled) return <section className="module-card lottery" aria-label="Lottery"><h2>Lottery</h2><p>Lottery is switched off at this location.</p>
    {canSettings && <LotterySettings root={root} locationId={locationId} enabled={false} version={settingsVersion} carryOver canCarry={false} onSettings={onSettings} onCarry={() => undefined} />}</section>;
  if (problem !== null && data === null) return <section className="module-card lottery" aria-label="Lottery"><h2>Lottery</h2><p role="alert">{problem}</p></section>;
  if (data === null) return <section className="module-card lottery" aria-label="Lottery"><h2>Lottery</h2><p role="status">Loading lottery…</p></section>;
  const tabs: { id: Tab; label: string }[] = [{ id: "day", label: "Day totals" }, { id: "table", label: "Scratch-off table" },
    ...(data.manage ? [{ id: "month" as const, label: "Month" }] : []), ...(data.manage || canSettings ? [{ id: "settings" as const, label: "Settings" }] : [])];
  return <section className="lottery module-stack" aria-label="Lottery">
    <nav className="lottery__tabs" aria-label="Lottery sections">{tabs.map((item) =>
      <button key={item.id} type="button" className="lottery__tab" aria-pressed={tab === item.id} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>
    {problem !== null && <p className="module-message module-message--error" role="alert">{problem}</p>}
    {data.enter_first !== null && tab !== "month" && tab !== "settings" && <div className="module-message module-message--error lottery__missed" role="alert">
      <span>Enter the scratch-off closings for {longDate(data.enter_first)} first. Carry over a missed day is off.</span>
      <button type="button" className="module-button module-button--secondary" onClick={() => onDate(data.enter_first as string)}>Go to {longDate(data.enter_first)}</button>
    </div>}
    {!data.can_write && data.business_date <= data.today && !data.manage && <p className="field-note">Only the last 7 days can be entered. Ask a manager to fix older days.</p>}
    {tab === "day" && notice !== null && notice.date === businessDate && <p className="module-message module-message--success" role="status">{notice.text}</p>}
    {tab === "day" && <DayTotals key={`${businessDate}:${data.day?.version ?? 0}`} root={root} locationId={locationId} data={data} timezone={timezone}
      onSaved={async () => { setNotice({ date: businessDate, text: "Lottery day saved." }); await load(); }} onPhotos={load} onTable={() => setTab("table")} onDate={onDate} />}
    {tab === "table" && <LotteryScratch root={root} data={data} onSaved={load} />}
    {tab === "month" && <LotteryMonth root={root} today={data.today} onDate={(date) => { setTab("day"); onDate(date); }} />}
    {tab === "settings" && <LotterySettings root={root} locationId={locationId} enabled version={settingsVersion} carryOver={data.carry_over}
      canCarry={data.manage} onSettings={onSettings} onCarry={() => void load()} />}
  </section>;
}

function DayTotals({ root, locationId, data, timezone, onSaved, onPhotos, onTable, onDate }: {
  readonly root: string; readonly locationId: string; readonly data: LotteryData; readonly timezone: string;
  readonly onSaved: () => Promise<void>; readonly onPhotos: () => Promise<void>; readonly onTable: () => void; readonly onDate: (date: string) => void;
}) {
  const { lines } = data;
  const [draft, setDraft] = useState({ lottoRegister: asText(lines.lotto.register), lottoActual: asText(lines.lotto.actual),
    scratchRegister: asText(lines.scratch.register), payoutRegister: asText(lines.payout.register), payoutActual: asText(lines.payout.actual) });
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // The report photos come with the numbers (owner, 15 Nov 2026).
  const machinePhotos = useInvoicePhotos(locationId), registerPhotos = useInvoicePhotos(locationId);
  const savedMachine = data.photos.some((item) => item.kind === "machine"), savedRegister = data.photos.some((item) => item.kind === "register");
  const time = (value: string) => new Date(value).toLocaleString("en-US", { timeZone: timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const locked = (saved: number | null) => !data.can_write || (saved !== null && data.day !== null && !data.day.can_change);
  const live = (text: string, saved: number | null) => { const value = parseMoney(text); return value === undefined ? saved : value; };
  const rows: { key: "lotto" | "scratch" | "payout"; label: string; register: keyof typeof draft; actual: keyof typeof draft | null }[] = [
    { key: "lotto", label: "Lotto sales", register: "lottoRegister", actual: "lottoActual" },
    { key: "scratch", label: "Scratch-off", register: "scratchRegister", actual: null },
    { key: "payout", label: "Lotto paid out", register: "payoutRegister", actual: "payoutActual" }];

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(Object.entries(draft).map(([key, text]) => [key, parseMoney(text)])) as Record<keyof typeof draft, number | null | undefined>;
    if (Object.values(values).some((value) => value === undefined)) { setMessage({ ok: false, text: "Enter amounts like 1236.00." }); return; }
    if (machinePhotos.busy || registerPhotos.busy) { setMessage({ ok: false, text: "Wait until the photos finish uploading." }); return; }
    const hasActual = values.lottoActual !== null || values.payoutActual !== null;
    const hasRegister = values.lottoRegister !== null || values.scratchRegister !== null || values.payoutRegister !== null;
    if (hasActual && !savedMachine && machinePhotos.evidenceIds.length === 0) { setMessage({ ok: false, text: "Add a photo of the lottery machine report with the numbers." }); return; }
    if (hasRegister && !savedRegister && registerPhotos.evidenceIds.length === 0) { setMessage({ ok: false, text: "Add a photo of the register report with the numbers." }); return; }
    setBusy(true); setMessage(null);
    try {
      await apiSend(root, "PUT", { business_date: data.business_date, expected_version: data.day?.version ?? 0,
        lotto_register: values.lottoRegister, lotto_actual: values.lottoActual, scratch_register: values.scratchRegister,
        payout_register: values.payoutRegister, payout_actual: values.payoutActual,
        machine_photos: machinePhotos.evidenceIds, register_photos: registerPhotos.evidenceIds }, idempotencyKey("lottery-day"));
      machinePhotos.clear(); registerPhotos.clear();
      await onSaved();
    } catch (error) { setMessage({ ok: false, text: errorText(error) }); }
    finally { setBusy(false); }
  }
  return <div className="module-stack">
    <form className="module-card lottery-day" onSubmit={(event) => void save(event)} aria-label="Lottery and scratch-off">
      <div className="section-heading-row"><h2>Lottery · {longDate(data.business_date)}</h2>
        {data.day && <span className="field-note">Saved by {data.day.created_by} · {time(data.day.created_at)}{data.day.version > 2 ? ` · changed by ${data.day.updated_by}` : ""}</span>}</div>
      <div className="lottery-day__grid" role="table" aria-label="Register, actual and over / short">
        <div className="lottery-day__head" role="row"><span role="columnheader">Line</span><span role="columnheader">Register</span><span role="columnheader">Actual</span><span role="columnheader">Over / short</span></div>
        {rows.map((row) => {
          const line = lines[row.key];
          const register = live(draft[row.register], line.register), actual = row.actual === null ? line.actual : live(draft[row.actual], line.actual);
          const os = register === null || actual === null ? null : actual - register;
          return <div key={row.key} className="lottery-day__row" role="row">
            <strong role="rowheader">{row.label}</strong>
            <span role="cell"><input aria-label={`${row.label} register`} inputMode="decimal" autoComplete="off" placeholder="0.00" value={draft[row.register]}
              disabled={locked(line.register)} onChange={(event) => setDraft((current) => ({ ...current, [row.register]: event.target.value }))} /></span>
            <span role="cell">{row.actual === null
              ? <button type="button" className="lottery-day__from-table" onClick={onTable} aria-label={`Scratch-off actual ${lotMoney(line.actual)}, open the scratch-off table`}>{lotMoney(line.actual)}</button>
              : <input aria-label={`${row.label} actual`} inputMode="decimal" autoComplete="off" placeholder="0.00" value={draft[row.actual]}
                  disabled={locked(line.actual)} onChange={(event) => { const key = row.actual as keyof typeof draft; setDraft((current) => ({ ...current, [key]: event.target.value })); }} />}</span>
            <span role="cell" className={`lottery-os ${toneOf(os)}`}>{os === null ? "—" : lotSigned(os)}</span>
            {row.key === "scratch" && <small className="lottery-day__note">Actual comes from the scratch-off table{lines.scratch.missing > 0 ? ` · ${lines.scratch.missing} closing${lines.scratch.missing === 1 ? "" : "s"} still to type` : ""}.</small>}
          </div>;
        })}
      </div>
      <p className="field-note">Register = what was punched on the selling register. Actual = what the lottery machine report says. Over / short = Actual − Register.</p>
      {data.can_write && <div className="lottery-day__photos">
        {(!savedMachine || machinePhotos.photos.length > 0) && <InvoicePhotoPicker name="Lottery machine report" label="Lottery machine report photo" required={!savedMachine}
          hint="Take a photo of the lottery machine report. It is saved with the numbers." photos={machinePhotos.photos} onAdd={machinePhotos.add} onRemove={machinePhotos.remove} />}
        {(!savedRegister || registerPhotos.photos.length > 0) && <InvoicePhotoPicker name="Register report" label="Register report photo" required={!savedRegister}
          hint="Take a photo of the register report. It is saved with the numbers." photos={registerPhotos.photos} onAdd={registerPhotos.add} onRemove={registerPhotos.remove} />}
      </div>}
      {data.can_write && <button type="submit" className="module-button lottery-day__save" disabled={busy || machinePhotos.busy || registerPhotos.busy}>Save day</button>}
      {data.can_write && <p className="field-note">Blank lines can be filled by anyone on the next shift. A saved value can be changed by the person who saved it for 36 hours, a manager for 36 hours, or the owner.</p>}
      {message && <p className={`module-message module-message--${message.ok ? "success" : "error"}`} role={message.ok ? "status" : "alert"}>{message.text}</p>}
    </form>
    <ReportPhotos root={root} locationId={locationId} data={data} onSaved={onPhotos} />
    {data.manage && <RecentDays root={root} data={data} onDate={onDate} />}
  </div>;
}

function ReportPhotos({ root, locationId, data, onSaved }: { readonly root: string; readonly locationId: string; readonly data: LotteryData; readonly onSaved: () => Promise<void> }) {
  return <section className="module-card lottery-photos" aria-label="Report photos">
    <div className="section-heading-row"><h2>Report photos</h2>
      {data.photos.some((item) => item.kind === "machine") && data.photos.some((item) => item.kind === "register")
        ? <span className="hours-badge hours-badge--ok">Both added</span> : <span className="hours-badge hours-badge--warn">Needed with the numbers</span>}</div>
    <div className="lottery-photos__kinds">
      <PhotoKind root={root} locationId={locationId} data={data} kind="machine" label="Lottery machine report" onSaved={onSaved} />
      <PhotoKind root={root} locationId={locationId} data={data} kind="register" label="Register report" onSaved={onSaved} />
    </div>
    <p className="field-note">Up to 5 photos of each report. The photos are required with the numbers: Actual lines need the machine report, Register lines need the register report.</p>
  </section>;
}

function PhotoKind({ root, locationId, data, kind, label, onSaved }: {
  readonly root: string; readonly locationId: string; readonly data: LotteryData; readonly kind: "machine" | "register"; readonly label: string;
  readonly onSaved: () => Promise<void>;
}) {
  const photos = useInvoicePhotos(locationId);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const saved = data.photos.filter((item) => item.kind === kind);
  async function add() {
    if (photos.busy || photos.evidenceIds.length === 0) return;
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/photos`, "POST", { business_date: data.business_date, kind, photos: photos.evidenceIds }, idempotencyKey("lottery-photos")); photos.clear(); await onSaved(); }
    catch (error) { setMessage(errorText(error)); } finally { setBusy(false); }
  }
  async function remove(evidenceId: string) {
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/photos/${evidenceId}`, "DELETE", {}, idempotencyKey("lottery-photo-remove")); await onSaved(); }
    catch (error) { setMessage(errorText(error)); } finally { setBusy(false); }
  }
  return <div className="lottery-photos__kind" role="group" aria-label={label}>
    <div className="section-heading-row"><h3>{label}</h3>{saved.length === 0 ? <span className="hours-badge hours-badge--warn">Still needed</span> : <span className="hours-badge hours-badge--ok">{saved.length} added</span>}</div>
    {saved.length > 0 && <EntryPhotoGallery canView evidenceIds={saved.map((item) => item.evidence_id)} />}
    {saved.filter((item) => item.can_remove).map((item, index) => <button key={item.evidence_id} type="button" className="module-button module-button--secondary lottery-photos__remove"
      disabled={busy} onClick={() => void remove(item.evidence_id)}>Remove {label.toLowerCase()} photo {index + 1}</button>)}
    {data.can_write && saved.length < 5 && <>
      <InvoicePhotoPicker name={label} hint={`Take a photo of the ${label.toLowerCase()}.`} label={`Add ${label.toLowerCase()} photos`} required={false}
        photos={photos.photos} onAdd={photos.add} onRemove={photos.remove} />
      {photos.photos.length > 0 && <button type="button" className="module-button" disabled={busy || photos.busy || photos.evidenceIds.length === 0} onClick={() => void add()}>Save {label.toLowerCase()} photos</button>}
    </>}
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
  </div>;
}

interface PeriodDay { readonly date: string; readonly entered: boolean; readonly lines: LotteryData["lines"]; readonly machine_photos: number; readonly register_photos: number }
function RecentDays({ root, data, onDate }: { readonly root: string; readonly data: LotteryData; readonly onDate: (date: string) => void }) {
  const [days, setDays] = useState<readonly PeriodDay[] | null>(null);
  useEffect(() => {
    let live = true;
    const from = new Date(Date.parse(`${data.today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
    void apiGet<{ days: PeriodDay[] }>(`${root}/period?from_date=${from}&through_date=${data.today}`)
      .then((value) => { if (live) setDays([...value.days].reverse()); }).catch(() => { if (live) setDays([]); });
    return () => { live = false; };
  }, [root, data.today, data.day?.version]);
  if (days === null || days.length === 0) return null;
  return <section className="module-card lottery-recent" aria-label="Recent days">
    <h2>Recent days</h2>
    <ul className="lottery-recent__list">{days.map((day) => {
      const parts = [overShort(day.lines.lotto), overShort(day.lines.scratch), overShort(day.lines.payout)];
      const known = parts.filter((value): value is number => value !== null), total = known.reduce((sum, value) => sum + value, 0);
      const missingLines = parts.length - known.length, missingPhotos = (day.machine_photos === 0 ? 1 : 0) + (day.register_photos === 0 ? 1 : 0);
      return <li key={day.date}><button type="button" className="lottery-recent__day" aria-current={day.date === data.business_date ? "date" : undefined} onClick={() => onDate(day.date)}>
        <strong>{longDate(day.date)}</strong>
        <span className={`lottery-os ${toneOf(known.length === 0 ? null : total)}`}>{!day.entered ? "Not entered" : known.length === 0 ? "—" : lotSigned(total)}</span>
        <small>{!day.entered ? (day.lines.scratch.actual === null ? "Nothing entered" : "Only closings entered") : missingLines + missingPhotos === 0 ? "Complete"
          : [missingLines > 0 ? `${missingLines} line${missingLines === 1 ? "" : "s"} missing` : "", missingPhotos > 0 ? `${missingPhotos} photo${missingPhotos === 1 ? "" : "s"} missing` : ""].filter(Boolean).join(" · ")}</small>
      </button></li>;
    })}</ul>
  </section>;
}

function LotterySettings({ root, locationId, enabled, version, carryOver, canCarry, onSettings, onCarry }: {
  readonly root: string; readonly locationId: string; readonly enabled: boolean; readonly version: number; readonly carryOver: boolean; readonly canCarry: boolean;
  readonly onSettings: (value: { enabled: boolean; version: number }) => void; readonly onCarry: () => void;
}) {
  const [carry, setCarry] = useState(carryOver), [busy, setBusy] = useState(false), [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  async function toggle() {
    setBusy(true); setMessage(null);
    try { const result = await apiSend<{ enabled: boolean; version: number }>(`/api/v1/locations/${locationId}/lottery/settings`, "POST", { enabled: !enabled, expected_version: version }, idempotencyKey("lottery-settings"));
      onSettings(result); setMessage({ ok: true, text: result.enabled ? "Lottery switched on." : "Lottery switched off." }); }
    catch { setMessage({ ok: false, text: "The setting changed or access was lost. Reload and try again." }); } finally { setBusy(false); }
  }
  async function saveCarry(next: boolean) {
    setBusy(true); setMessage(null); setCarry(next);
    try { await apiSend(`${root}/settings`, "PUT", { carry_over: next }, idempotencyKey("lottery-carry")); onCarry(); setMessage({ ok: true, text: "Lottery settings saved." }); }
    catch (error) { setCarry(!next); setMessage({ ok: false, text: errorText(error) }); } finally { setBusy(false); }
  }
  return <section className="module-card lottery-settings" aria-label="Lottery settings">
    <h2>Lottery settings</h2>
    <label className="lottery-settings__switch"><span>Lottery is on at this location</span>
      <input type="checkbox" checked={enabled} disabled={busy} onChange={() => void toggle()} /></label>
    {enabled && canCarry && <div className="lottery-settings__carry">
      <label className="lottery-settings__switch"><span>Carry over a missed day</span>
        <input type="checkbox" checked={carry} disabled={busy} onChange={(event) => void saveCarry(event.target.checked)} /></label>
      <p className="field-note"><strong>On:</strong> if a day has no closings, the next day&apos;s opening is the last closing entered, and that day&apos;s sold covers both days.</p>
      <p className="field-note"><strong>Off:</strong> a missed day must be entered first.</p>
    </div>}
    <ul className="lottery-settings__rules">
      <li>Employees enter the last 7 days, during their shift when the shift-only switch is on.</li>
      <li>A saved value is changed by the person who saved it or a manager within 36 hours; the owner any time.</li>
      <li>Anyone at the location can put in, replace, add or remove a pack or cell. Every change is kept with who and when.</li>
    </ul>
    {message && <p className={`module-message module-message--${message.ok ? "success" : "error"}`} role={message.ok ? "status" : "alert"}>{message.text}</p>}
  </section>;
}
