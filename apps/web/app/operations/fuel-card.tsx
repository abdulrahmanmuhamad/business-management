"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiGet, apiSend, ApiRequestError, idempotencyKey, type ApiRecord, type PageResult } from "../module-client-utils";
import { formatInstantForLocationInput, locationLocalDateTimeToInstant } from "../../lib/location-local-time";

interface Props { readonly locationId: string; readonly businessDate: string; readonly timezone: string; readonly canCreate: boolean; readonly shiftId: string | null;
  readonly canEdit: boolean; readonly canCancel: boolean; readonly actorId: string; readonly employee: boolean; readonly lateCorrection: boolean; readonly evaluatedAt:string }
export function FuelCard({ locationId, businessDate, timezone, canCreate, shiftId, canEdit, canCancel, actorId, employee, lateCorrection, evaluatedAt }: Props) {
  const root = `/api/v1/locations/${locationId}/fuel`;
  const [config, setConfig] = useState<readonly ApiRecord[]>([]), [tank, setTank] = useState("");
  const [worksheet, setWorksheet] = useState<ApiRecord | null>(null), [rows, setRows] = useState<readonly ApiRecord[]>([]);
  const [next, setNext] = useState<string | null>(null), [history, setHistory] = useState<readonly ApiRecord[]>([]);
  const [detail, setDetail] = useState<ApiRecord | null>(null), [conflict, setConflict] = useState(false);
  const [message, setMessage] = useState("Loading Fuel configuration…"), [busy, setBusy] = useState(true), [denied, setDenied] = useState(false);
  const trigger=useRef<HTMLButtonElement|null>(null);
  const generation = useRef(0), selection = useRef(0);
  function failure(error: unknown) {
    if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) {
      generation.current++; selection.current++; setDenied(true); setConfig([]); setWorksheet(null); setRows([]); setHistory([]); setNext(null); setDetail(null);
    }
    setMessage(error instanceof Error ? error.message : "Fuel is unavailable. Refresh to retry.");
  }
  useEffect(() => {
    let active = true;
    void apiGet<PageResult>(`${root}/grades`).then(page => {
      if (!active) return; setConfig(page.items ?? []); setMessage(""); setBusy(false);
    }).catch(error => { if (active) { failure(error); setBusy(false); } });
    const g = generation, s = selection;
    return () => { active = false; g.current++; s.current++; };
  }, [root]);
  const currentTank = config.find(item => item.id === tank);
  async function refreshAfterCommand(g: number, id: string, message?: string) {
    if (g !== selection.current) return;
    const refreshed = selection.current + 1;
    const loaded = await inspect(id);
    if (refreshed === selection.current && loaded && message) setMessage(message);
  }
  async function inspect(id: string) {
    const g = ++selection.current; setTank(id); setWorksheet(null); setRows([]); setNext(null); setHistory([]); setDetail(null); setBusy(true);
    const target = config.find(item => item.id === id); if (!target) { setBusy(false); return false; }
    try {
      let page = await apiGet<PageResult>(`${root}/worksheets?business_date=${businessDate}&limit=100`);
      while (!page.items?.some(item => item.tank_id === id) && page.next_cursor) {
        if (g !== selection.current) return;
        page = await apiGet<PageResult>(`${root}/worksheets?business_date=${businessDate}&limit=100&cursor=${encodeURIComponent(page.next_cursor)}`);
      }
      if (g !== selection.current) return;
      const found = page.items?.find(item => item.tank_id === id);
      if (!found) { setMessage("Enabled with no worksheet for this tank and date. A permitted first contribution starts the worksheet."); return true; }
      const result = await apiGet<ApiRecord>(`${root}?business_date=${businessDate}&grade_id=${String(target.grade_id)}&tank_id=${id}`);
      const contributions = await apiGet<PageResult>(`${root}/contributions?worksheet_id=${String(result.id)}&limit=100`);
      if (g !== selection.current) return;
      setWorksheet(result); setRows(contributions.items ?? []); setNext(contributions.next_cursor ?? null); setMessage("");
      return true;
    } catch (error) { if (g === selection.current) failure(error); return false; }
    finally { if (g === selection.current || denied) setBusy(false); }
  }
  async function more() {
    if (!next || !worksheet) return; const g = selection.current; setBusy(true);
    try { const page = await apiGet<PageResult>(`${root}/contributions?worksheet_id=${String(worksheet.id)}&limit=100&cursor=${encodeURIComponent(next)}`);
      if (g === selection.current) { setRows(old => [...old, ...page.items ?? []]); setNext(page.next_cursor ?? null); }
    } catch (error) { if (g === selection.current) failure(error); } finally { if (g === selection.current) setBusy(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || denied || !currentTank) return;
    const form = event.currentTarget, data = new FormData(form), g = selection.current;
    const instant = locationLocalDateTimeToInstant(String(data.get("occurred_at")), timezone);
    if (!instant.ok) { setMessage("Choose a valid unambiguous location time."); return; }
    setBusy(true); setMessage("Saving Fuel contribution…");
    try {
      await apiSend(`${root}/contributions`, "POST", { business_date: businessDate, grade_id: currentTank.grade_id,
        tank_id: tank, shift_assignment_id: shiftId, kind: String(data.get("kind")), gallons: String(data.get("gallons")),
        occurred_at: instant.instant, expected_worksheet_version: worksheet?.version ?? 0 }, idempotencyKey("fuel"));
      if (g !== selection.current) return; form.reset(); await refreshAfterCommand(g, tank, "Fuel contribution saved. History retained.");
    } catch (error) { if (g === selection.current) { failure(error); if (error instanceof ApiRequestError && error.status === 409) setMessage("This worksheet changed. Your proposal remains in the form. Refresh the tank, review current values, then save again."); } }
    finally { if (g === selection.current) setBusy(false); }
  }
  async function confirm() {
    if (!worksheet || !currentTank || next || busy || denied) return; const g = selection.current; setBusy(true);
    const ids = rows.filter(row => row.kind === "delivery" && row.status === "active").map(row => String(row.id));
    try { await apiSend(`${root}/delivery-coverage`, "POST", { business_date: businessDate, grade_id: currentTank.grade_id,
      tank_id: tank, shift_assignment_id: shiftId, expected_version: worksheet.version,
      mode: ids.length ? "complete_list" : "no_deliveries", confirmed_delivery_ids: ids }, idempotencyKey("fuel-coverage"));
      await refreshAfterCommand(g, tank);
    } catch (error) { if (g === selection.current) failure(error); } finally { if (g === selection.current) setBusy(false); }
  }
  async function revisions(id: string) {
    const g = ++selection.current;setBusy(true);
    try { const record = await apiGet<ApiRecord>(`${root}/contributions/${id}`);
      const page = await apiGet<PageResult>(`${root}/contributions/${id}/revisions?limit=100`); if (g === selection.current) { setDetail(record); setConflict(false); setHistory(page.items ?? []); setMessage(page.next_cursor ? "First 100 revisions shown. Full personal history is available in My entries." : ""); } }
    catch (error) { if (g === selection.current) failure(error); } finally { if(g===selection.current)setBusy(false); }
  }
  async function change(event: FormEvent<HTMLFormElement>, cancel: boolean) {
    event.preventDefault(); if (!detail || busy || denied || conflict) return;
    const g = selection.current, data = new FormData(event.currentTarget); setBusy(true);
    try {
      await apiSend(`${root}/contributions/${String(detail.id)}/${cancel ? "cancellation" : "corrections"}`, "POST", {
        expected_version: detail.version, reason: String(data.get("reason")), ...(!cancel ? {
          gallons: String(data.get("gallons")), occurred_at: detail.occurred_at, notes: detail.notes ?? ""
        } : {}) }, idempotencyKey("fuel-revision"));
      await refreshAfterCommand(g, tank, cancel ? "Fuel contribution cancelled; history retained." : "Fuel correction saved; history retained.");
    } catch (error) { if (g === selection.current) { failure(error); if (error instanceof ApiRequestError && error.status === 409) { setConflict(true); setMessage("This contribution changed. Your proposal is retained. Review the latest revision before saving again."); } } }
    finally { if (g === selection.current) setBusy(false); }
  }
  const eligible = detail && detail.status === "active" && (!employee || detail.author_id === actorId)
    && (lateCorrection || Date.parse(String(detail.editable_until)) > Date.parse(evaluatedAt));
  return <section className="module-card" aria-label="Fuel worksheet"><h2>Fuel</h2><p>Gallons are exact quantities. Missing inputs remain incomplete. Expected closing = opening + confirmed deliveries − sold.</p>
    {message && <p role="status">{message}</p>}{denied && <p role="alert">Fuel access is unavailable. Reload to establish current authority. Your own contributions remain in My entries.</p>}
    <label className="form-field">Fuel tank<select aria-label="Fuel tank" value={tank} disabled={denied} onChange={event => void inspect(event.target.value)}><option value="">Choose a tank</option>
      {config.filter(item => item.kind === "tank" && item.active).map(item => <option key={String(item.id)} value={String(item.id)}>{String(item.label)}</option>)}</select></label>
    {tank && !denied && <button className="module-button module-button--secondary" disabled={busy} onClick={() => void inspect(tank)}>Refresh tank</button>}
    {worksheet && <><p>Status: {worksheet.status === "complete" ? "Ready/current" : "Incomplete"}; delivery coverage: {String((worksheet.delivery_coverage as ApiRecord)?.state)}</p>
      <dl className="metric-list">{["opening", "delivery_total", "sold", "measured_closing", "expected_closing", "over_short"].map(field => <div key={field}><dt>{field.replaceAll("_", " ")}</dt><dd>{worksheet[field] == null ? "Incomplete" : `${String(worksheet[field])} gal`}</dd></div>)}</dl></>}
    {tank && canCreate && !denied && <form className="module-form" onSubmit={event => void save(event)}>
      <label className="form-field">Reading type<select aria-label="Reading type" name="kind" disabled={busy}><option value="opening">Opening</option><option value="delivery">Delivery</option><option value="sold">Sold</option><option value="closing">Measured closing</option></select></label>
      <label className="form-field">Gallons<input name="gallons" inputMode="decimal" required disabled={busy} /></label>
      <label className="form-field">Fuel occurred at<input name="occurred_at" disabled={busy} type="datetime-local" defaultValue={formatInstantForLocationInput(new Date().toISOString(), timezone)} required /></label>
      <button className="module-button" disabled={busy}>Save Fuel contribution</button>
    </form>}
    {worksheet && canCreate && !denied && <button className="module-button module-button--secondary" disabled={busy || !!next} onClick={() => void confirm()}>Confirm complete delivery list{rows.some(row => row.kind === "delivery" && row.status === "active") ? "" : " (no deliveries)"}</button>}
    <ul>{rows.map(row => <li key={String(row.id)}>{String(row.kind)}: {String(row.gallons)} gal · {String(row.status)} <button className="module-button module-button--secondary" disabled={busy || denied} onClick={event => {trigger.current=event.currentTarget;void revisions(String(row.id));}}>Fuel history: {String(row.kind)}</button></li>)}</ul>
    {next && <button className="module-button" disabled={busy || denied} onClick={() => void more()}>Load more Fuel contributions</button>}
    {history.length > 0 && <div><h3>Fuel revision history</h3>{history.map(row => <p key={String(row.version)}>Revision {String(row.version)} · {String(row.gallons)} gal · {String(row.status)}</p>)}</div>}
    {detail && <div><p>Current contribution: {String(detail.gallons)} gal · revision {String(detail.version)} · original saved {String(detail.created_at)}</p>
      {conflict && <button className="module-button module-button--secondary" disabled={busy} onClick={() => void revisions(String(detail.id))}>Review latest Fuel revision</button>}
      {eligible && canEdit && <form className="module-form" onSubmit={event => void change(event, false)}>
        <label className="form-field">Correct Fuel gallons<input name="gallons" inputMode="decimal" required defaultValue={String(detail.gallons)} /></label>
        <label className="form-field">Fuel correction reason<input name="reason" required /></label><button className="module-button" disabled={busy || conflict}>Save Fuel correction</button>
      </form>}
      {eligible && canCancel && <form className="module-form" onSubmit={event => void change(event, true)}>
        <label className="form-field">Fuel cancellation reason<input name="reason" required /></label><button className="module-button" disabled={busy || conflict}>Cancel Fuel contribution</button>
      </form>}
      <button className="module-button module-button--secondary" onClick={() => { selection.current++; setDetail(null); setHistory([]); setBusy(false); setConflict(false); const target=trigger.current; window.requestAnimationFrame(()=>{if(target?.isConnected&&document.activeElement===document.body)target.focus();}); }}>Close Fuel history</button>
    </div>}
  </section>;
}
