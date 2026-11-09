"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { ApiRequestError, apiGet, apiSend, idempotencyKey, today, type ApiRecord, type PageResult } from "../module-client-utils";
import { locationLocalDateTimeToInstant } from "../../lib/location-local-time";
import {
  closingAboveSupply, deliveryTotal, displayGallons, fillPercent, lastKnownAmount, microToApi, sales, summarize, toMicro,
  type FuelReadingRecord, type TankReadings
} from "../../lib/fuel-readings";
import { useConfirm } from "../confirm-dialog";

interface Props {
  readonly locationId: string; readonly businessDate: string; readonly timezone: string; readonly canCreate: boolean; readonly shiftId: string | null;
  readonly canEdit: boolean; readonly canCancel: boolean; readonly actorId: string; readonly employee: boolean; readonly lateCorrection: boolean; readonly evaluatedAt: string;
}
interface Column { readonly tankId: string; readonly gradeId: string; readonly gradeVersion: number; readonly gradeLabel: string; readonly label: string;
  readonly capacity: bigint | null; readonly capacityVersion: number; readonly hasWorksheet: boolean; readonly readings: TankReadings }
type Row = "opening" | "delivery" | "closing";
const ROWS: readonly (readonly [Row, string])[] = [["opening", "Opening"], ["delivery", "Delivery"], ["closing", "Closing"]];

function columnsFrom(day: ApiRecord): readonly Column[] {
  const raw = Array.isArray(day.columns) ? day.columns as ApiRecord[] : [];
  return raw.map((item) => ({
    tankId: String(item.tank_id), gradeId: String(item.grade_id), gradeVersion: Number(item.grade_version), gradeLabel: String(item.grade_label),
    label: Number(item.tanks_for_grade) > 1 ? `${String(item.grade_label)} · ${String(item.tank_label)}` : String(item.grade_label),
    capacity: toMicro(item.capacity_gallons), capacityVersion: Number(item.capacity_version ?? 0), hasWorksheet: item.worksheet !== null,
    readings: summarize(Array.isArray(item.readings) ? item.readings as ApiRecord[] : [])
  }));
}

/** Gas readings: one table per business day, a column per fuel type; Sales is calculated and cannot be typed. */
export function FuelReadings({ locationId, businessDate, timezone, canCreate, shiftId, canEdit, actorId, employee, lateCorrection, evaluatedAt }: Props) {
  const root = `/api/v1/locations/${locationId}/fuel`;
  const confirm = useConfirm();
  const [columns, setColumns] = useState<readonly Column[]>([]);
  const [canConfigure, setCanConfigure] = useState(false);
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [message, setMessage] = useState<{ readonly tone: "error" | "success" | "idle"; readonly text: string }>({ tone: "idle", text: "Loading fuel readings…" });
  const [busy, setBusy] = useState(true), [denied, setDenied] = useState(false);
  const [history, setHistory] = useState<{ readonly title: string; readonly items: readonly ApiRecord[] } | null>(null);
  const generation = useRef(0), historyTrigger = useRef<HTMLButtonElement | null>(null);


  const apply = useCallback((day: ApiRecord) => {
    setColumns(columnsFrom(day)); setCanConfigure(day.can_configure === true); setDrafts({}); setDenied(false);
  }, []);
  const load = useCallback(async () => {
    const g = ++generation.current; setBusy(true);
    try {
      const day = await apiGet<ApiRecord>(`${root}/day?business_date=${businessDate}`);
      if (g !== generation.current) return;
      apply(day); setErrors({});
      setMessage((current) => current.tone === "idle" ? { tone: "idle", text: "" } : current);
    } catch (error) {
      if (g !== generation.current) return;
      if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) { setDenied(true); setColumns([]); }
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Fuel readings are unavailable. Refresh to retry." });
    } finally { if (g === generation.current) setBusy(false); }
  }, [apply, businessDate, root]);

  useEffect(() => { const counter = generation, timer = window.setTimeout(() => void load(), 0); return () => { window.clearTimeout(timer); counter.current++; }; }, [load]);

  const readingsOf = (tankId: string): TankReadings => columns.find((column) => column.tankId === tankId)?.readings ?? { opening: null, deliveries: [], closing: null, sold: null };
  const saved = (tankId: string, row: Row): bigint | null => {
    const readings = readingsOf(tankId);
    return row === "opening" ? readings.opening?.gallons ?? null : row === "closing" ? readings.closing?.gallons ?? null
      : readings.deliveries.length ? deliveryTotal(readings) : null;
  };
  const value = (tankId: string, row: Row): bigint | null => {
    const draft = drafts[`${tankId}:${row}`];
    return draft === undefined ? saved(tankId, row) : draft.trim() === "" ? null : toMicro(draft);
  };
  const mayChange = (record: FuelReadingRecord | null): boolean => record === null ? canCreate
    : canEdit && (!employee || record.authorId === actorId) && (lateCorrection || Date.parse(record.editableUntil) > Date.parse(evaluatedAt));
  const editable = (tankId: string, row: Row): boolean => {
    const readings = readingsOf(tankId);
    if (row === "delivery") return readings.deliveries.length <= 1 && mayChange(readings.deliveries[0] ?? null);
    return mayChange(row === "opening" ? readings.opening : readings.closing);
  };

  function occurredAt(): string {
    if (businessDate === today(timezone)) return new Date().toISOString();
    const noon = locationLocalDateTimeToInstant(`${businessDate}T12:00`, timezone);
    return noon.ok ? noon.instant : new Date().toISOString();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || denied) return;
    const problems: Record<string, string> = {};
    const changes: { tank_id: string; kind: Row; gallons: string }[] = [];
    let corrects = false;
    for (const column of columns) for (const [row] of ROWS) {
      const key = `${column.tankId}:${row}`, draft = drafts[key];
      if (draft === undefined) continue;
      const gallons = draft.trim() === "" ? null : toMicro(draft);
      if (gallons === null) { if (draft.trim() !== "") problems[key] = "Enter gallons, like 8,250.5."; continue; }
      const before = saved(column.tankId, row);
      if (gallons === before) continue;
      if (before !== null) corrects = true;
      changes.push({ tank_id: column.tankId, kind: row, gallons: microToApi(gallons) });
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) {
      setMessage({ tone: "error", text: "Fix the readings marked in red, then save." });
      document.getElementById(`fuel-${Object.keys(problems)[0]?.replace(":", "-") ?? ""}`)?.focus(); return;
    }
    if (changes.length === 0) { setMessage({ tone: "idle", text: "Nothing changed." }); return; }
    let reason = "";
    if (corrects) {
      const answer = await confirm({ title: "Change saved readings?", message: "The earlier values stay in the history.", confirmLabel: "Save changes",
        cancelLabel: "Keep them", reason: { label: "Reason for the change", required: true } });
      if (!answer.confirmed) return;
      reason = answer.reason;
    }
    const g = ++generation.current; setBusy(true); setMessage({ tone: "idle", text: "Saving readings…" });
    try {
      const day = await apiSend<ApiRecord>(`${root}/day`, "POST", { business_date: businessDate, shift_assignment_id: shiftId,
        occurred_at: occurredAt(), reason, changes }, idempotencyKey("fuel-day"));
      if (g !== generation.current) return;
      apply(day); setMessage({ tone: "success", text: "Readings saved. Earlier values stay in the history." });
    } catch (error) {
      if (g !== generation.current) return;
      setMessage({ tone: "error", text: error instanceof ApiRequestError && error.status === 409
        ? "Someone else changed these readings. Refresh, check the numbers, then save again." : error instanceof Error ? error.message : "The readings were not saved." });
    } finally { if (g === generation.current) setBusy(false); }
  }

  async function showHistory(event: MouseEvent<HTMLButtonElement>, column: Column) {
    historyTrigger.current = event.currentTarget;
    const readings = column.readings;
    const records = [readings.opening, ...readings.deliveries, readings.closing].filter((item): item is FuelReadingRecord => item !== null);
    try {
      const items = (await Promise.all(records.map(async (record) => (await apiGet<PageResult>(`${root}/contributions/${record.id}/revisions?limit=100`)).items ?? []))).flat();
      setHistory({ title: column.label, items });
    } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "History is unavailable." }); }
  }

  if (denied) return <section className="module-card" aria-label="Gas readings"><h2>Gas readings</h2>
    <p role="alert">Fuel access is unavailable. Reload to establish current authority. Your own readings remain in My entries.</p></section>;

  return (
    <section className="module-card fuel-readings" aria-label="Gas readings">
      <div className="section-heading-row"><h2>Gas readings · {businessDate}</h2>
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void load()}>Refresh</button></div>

      <div className="fuel-tanks" role="list" aria-label="Tank levels">
        {columns.map((column) => {
          const capacity = column.capacity;
          const amount = lastKnownAmount(saved(column.tankId, "opening"), saved(column.tankId, "delivery") ?? 0n, saved(column.tankId, "closing"));
          const percent = fillPercent(amount, capacity);
          return (
            <div key={column.tankId} className="fuel-tank" role="listitem">
              <div className="fuel-tank__shell" aria-hidden="true"><div className="fuel-tank__fill" style={{ height: `${percent ?? 0}%` }} /></div>
              <div className="fuel-tank__text">
                <strong>{column.label}</strong>
                <span>{amount === null ? "No reading yet" : `${displayGallons(amount)} gal`}{capacity !== null ? ` of ${displayGallons(capacity)}` : ""}{percent !== null ? ` (${percent}%)` : ""}</span>
                {capacity === null ? <small>{canConfigure ? "Set the tank size below to see how full it is." : "Tank size not set."}</small> : null}
              </div>
            </div>
          );
        })}
      </div>
      <p className="field-note">Tank levels use the last reading entered for this day. Live levels will show here once the station system is connected.</p>

      {columns.length === 0 && !busy ? <p className="empty-inline">No fuel types are set up for this location yet.{canConfigure ? " Add them under Fuel types and tank sizes." : " Ask a manager to add them."}</p> : null}

      {columns.length > 0 ? (
        <form className="fuel-readings__form" onSubmit={(event) => void save(event)}>
          <div className="fuel-readings__scroll">
            <table className="fuel-table">
              <caption className="sr-only">Gas readings for {businessDate}, in gallons</caption>
              <thead><tr><th scope="col">Gallons</th>{columns.map((column) => <th key={column.tankId} scope="col">{column.label}</th>)}</tr></thead>
              <tbody>
                {ROWS.map(([row, label]) => (
                  <tr key={row}>
                    <th scope="row">{label}</th>
                    {columns.map((column) => {
                      const key = `${column.tankId}:${row}`, id = `fuel-${column.tankId}-${row}`, current = saved(column.tankId, row);
                      const several = row === "delivery" && column.readings.deliveries.length > 1;
                      return (
                        <td key={key}>
                          {editable(column.tankId, row) ? (
                            <input id={id} aria-label={`${label} · ${column.label}`} inputMode="decimal" disabled={busy}
                              value={drafts[key] ?? (current === null ? "" : microToApi(current))}
                              aria-invalid={errors[key] ? true : undefined} aria-describedby={errors[key] ? `${id}-error` : undefined}
                              onChange={(event) => { const next = event.target.value; setDrafts((old) => ({ ...old, [key]: next }));
                                setErrors((old) => Object.fromEntries(Object.entries(old).filter(([name]) => name !== key))); }} />
                          ) : <span className="fuel-table__value" aria-label={`${label} · ${column.label}`}>{displayGallons(current)}{several ? " (several)" : ""}</span>}
                          {errors[key] ? <span id={`${id}-error`} className="field-error" role="alert">{errors[key]}</span> : null}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                <tr className="fuel-table__calculated">
                  <th scope="row">Sales <small>(calculated)</small></th>
                  {columns.map((column) => {
                    const opening = value(column.tankId, "opening"), delivery = value(column.tankId, "delivery") ?? 0n, closing = value(column.tankId, "closing");
                    const result = sales(opening, delivery, closing);
                    return <td key={column.tankId}><output aria-label={`Sales · ${column.label}`}>{displayGallons(result)}</output>
                      {closingAboveSupply(opening, delivery, closing) ? <span className="fuel-table__warning">Closing is above opening + delivery. Check the readings.</span> : null}</td>;
                  })}
                </tr>
                <tr className="fuel-table__calculated">
                  <th scope="row">Difference <small>(live − closing)</small></th>
                  {columns.map((column) => <td key={column.tankId}><output aria-label={`Difference · ${column.label}`}>—</output></td>)}
                </tr>
              </tbody>
            </table>
          </div>
          <p className="field-note">Sales = closing − (opening + delivery), shown as a positive number; it is calculated and cannot be typed. Difference compares the live tank reading with Closing once the station system is connected. Saving a closing confirms that day&apos;s deliveries.</p>
          {canCreate || canEdit ? <button className="module-button" disabled={busy}>Save readings</button> : null}
          {columns.some((column) => column.hasWorksheet) ? (
            <div className="fuel-readings__history-buttons">{columns.filter((column) => column.hasWorksheet).map((column) =>
              <button key={column.tankId} type="button" className="module-button module-button--secondary" onClick={(event) => void showHistory(event, column)}>History: {column.label}</button>)}</div>
          ) : null}
        </form>
      ) : null}
      {message.text ? <p className={`module-message module-message--${message.tone}`} role={message.tone === "error" ? "alert" : "status"}>{message.text}</p> : null}

      {history ? (
        <div className="fuel-readings__history">
          <h3>Reading history · {history.title}</h3>
          {history.items.length === 0 ? <p>No changes yet.</p> : <ul>{history.items.map((item) =>
            <li key={`${String(item.contribution_id ?? item.id)}:${String(item.version)}`}>{String(item.kind ?? "reading")}: {displayGallons(toMicro(item.gallons))} gal · revision {String(item.version)} · {String(item.status)}{item.reason ? ` · ${String(item.reason)}` : ""}</li>)}</ul>}
          <button type="button" className="module-button module-button--secondary" onClick={() => { setHistory(null); const target = historyTrigger.current;
            window.requestAnimationFrame(() => { if (target?.isConnected) target.focus(); }); }}>Close history</button>
        </div>
      ) : null}

      {canConfigure ? <FuelSettings root={root} columns={columns} onChanged={load} /> : null}
    </section>
  );
}

/** Owners and managers: add, rename or remove fuel types and set tank sizes. */
function FuelSettings({ root, columns, onChanged }: {
  readonly root: string; readonly columns: readonly Column[]; readonly onChanged: () => Promise<void>;
}) {
  const confirm = useConfirm();
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  async function run(task: () => Promise<void>, done: string) {
    setBusy(true); setMessage("");
    try { await task(); await onChanged(); setMessage(done); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Not saved. Refresh and try again."); }
    finally { setBusy(false); }
  }
  async function setSize(column: Column, text: string) {
    const gallons = toMicro(text);
    if (gallons === null || gallons <= 0n) throw new Error("Enter the tank size in gallons, like 10,000.");
    await apiSend(`${root}/tank-capacities`, "PUT", { tank_id: column.tankId, capacity_gallons: microToApi(gallons), expected_version: column.capacityVersion }, idempotencyKey("fuel-capacity"));
  }
  async function saveRow(event: FormEvent<HTMLFormElement>, column: Column) {
    event.preventDefault();
    const data = new FormData(event.currentTarget), name = String(data.get("name") ?? "").trim(), size = String(data.get("size") ?? "").trim();
    await run(async () => {
      if (!name) throw new Error("Enter the fuel type name.");
      if (name !== column.gradeLabel) {
        await apiSend(`${root}/grades`, "POST", { record_id: column.gradeId, label: name, active: true, expected_version: column.gradeVersion }, idempotencyKey("fuel-grade"));
      }
      if (size !== "" && toMicro(size) !== column.capacity) await setSize(column, size);
    }, `${name} saved.`);
  }
  async function remove(column: Column) {
    const answer = await confirm({ title: `Remove ${column.label}?`, message: "It disappears from the readings table. Readings already saved stay in the history.",
      confirmLabel: "Remove fuel type", cancelLabel: "Keep it", tone: "danger" });
    if (!answer.confirmed) return;
    await run(() => apiSend(`${root}/grades`, "POST", { record_id: column.gradeId, label: column.gradeLabel, active: false,
      expected_version: column.gradeVersion }, idempotencyKey("fuel-grade")).then(() => undefined), `${column.label} removed.`);
  }
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget, data = new FormData(form), name = String(data.get("name") ?? "").trim(), size = String(data.get("size") ?? "").trim();
    await run(async () => {
      if (!name) throw new Error("Enter the fuel type name, like 87 Regular.");
      if (size !== "" && (toMicro(size) ?? 0n) <= 0n) throw new Error("Enter the tank size in gallons, like 10,000.");
      const created = await apiSend<ApiRecord>(`${root}/grades`, "POST", { label: name, active: true, expected_version: 0 }, idempotencyKey("fuel-grade"));
      const tank = await apiSend<ApiRecord>(`${root}/tanks`, "POST", { grade_id: String(created.id), label: `${name} tank`, active: true, expected_version: 0 }, idempotencyKey("fuel-tank"));
      if (size !== "") await apiSend(`${root}/tank-capacities`, "PUT", { tank_id: String(tank.id), capacity_gallons: microToApi(toMicro(size) ?? 0n), expected_version: 0 }, idempotencyKey("fuel-capacity"));
      form.reset();
    }, `${name} added.`);
  }
  return (
    <details className="fuel-settings">
      <summary>Fuel types and tank sizes</summary>
      <p className="field-note">Only owners and managers see this. Removing a fuel type hides it from the table; saved readings stay.</p>
      {columns.map((column) => (
        <form key={column.tankId} className="fuel-settings__row" onSubmit={(event) => void saveRow(event, column)} aria-label={`Fuel type ${column.label}`}>
          <label className="form-field"><span>Name</span><input name="name" defaultValue={column.gradeLabel} disabled={busy} /></label>
          <label className="form-field"><span>Tank size (gallons)</span><input name="size" inputMode="decimal" placeholder="10,000" disabled={busy}
            defaultValue={column.capacity === null ? "" : microToApi(column.capacity)} /></label>
          <button className="module-button" disabled={busy}>Save</button>
          <button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void remove(column)}>Remove</button>
        </form>
      ))}
      <form className="fuel-settings__row" onSubmit={(event) => void add(event)} aria-label="Add a fuel type">
        <label className="form-field"><span>New fuel type</span><input name="name" placeholder="89 Mid-grade" disabled={busy} /></label>
        <label className="form-field"><span>Tank size (gallons)</span><input name="size" inputMode="decimal" placeholder="10,000" disabled={busy} /></label>
        <button className="module-button" disabled={busy}>Add fuel type</button>
      </form>
      {message ? <p role="status">{message}</p> : null}
    </details>
  );
}
