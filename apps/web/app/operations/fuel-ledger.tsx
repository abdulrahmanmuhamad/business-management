"use client";

import { KeptForm, KeptNotice, forgetKept, formScopeKey, keptValues, unsavedForms, useKeptForm } from "../form-session";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, apiGet, apiSend, intentFor, idempotencyKey } from "../module-client-utils";
import { useToast } from "../toast";
import { useConfirm } from "../confirm-dialog";
import { EntryPhotoGallery } from "./entry-photo-field";
import { InvoicePhotoPicker, useInvoicePhotos } from "./fuel-invoice-photos";
import type { TankGaugeLive } from "@bm/database";
import {
  addDays, gallons, ledgerMonth, midShare, monthOf, monthTitle, parseGallons, PRODUCT_LABEL, shiftMonth, signed, tankNow,
  type FuelProduct, type LedgerInput, type LedgerMonth, type MidMode
} from "../../lib/fuel-ledger";

interface LedgerData extends LedgerInput {
  readonly facility: string;
  readonly can_enter: boolean;
  readonly can_manage: boolean;
  /** Owner and partners: may move the start of the table. */
  readonly can_change_start?: boolean;
  readonly settings: { readonly version: number; readonly diesel_enabled: boolean; readonly mid_mode: MidMode; readonly capacities: Readonly<Record<FuelProduct, number | null>> };
  readonly tank_products: readonly FuelProduct[];
  readonly sold_products: readonly FuelProduct[];
  readonly days: (LedgerInput["days"][number] & { readonly updated_by: string; readonly updated_at: string })[];
  readonly deliveries: (LedgerInput["deliveries"][number] & { readonly id: string; readonly gross: number; readonly record_id: string | null; readonly version: number; readonly created_by: string; readonly created_at: string })[];
  readonly photos: readonly { readonly id: string; readonly record_id: string; readonly evidence_id: string; readonly kind?: "delivery" | "cost"; readonly added_by: string; readonly added_at: string }[];
  readonly edits: readonly { readonly business_date: string; readonly product: FuelProduct; readonly field: "opening" | "delivered" | "sold" | "closing"; readonly original: number | null; readonly value: number; readonly edited_by: string; readonly edited_at: string }[];
  readonly months: readonly { readonly month: string; readonly product: FuelProduct; readonly explanation: string }[];
}

interface Props {
  readonly locationId: string;
  readonly businessDate: string;
  readonly onDate: (date: string) => void;
}

const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
const longDate = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${date}T00:00:00Z`));
const shortDate = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${date}T00:00:00Z`));
const stamp = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const errorText = (error: unknown) => error instanceof Error ? error.message : "That did not work. Try again.";

/**
 * Fuel (owner, 13 Nov 2026): tanks now, Record delivery, the day's sales and closing, and the monthly inventory
 * reconciliation per Maryland standards. Everyone enters; employees the last 7 days. Owners and managers set the
 * starting inventory once, edit any table cell with Edit table, and write the month's explanation.
 */
export function FuelLedger({ locationId, businessDate, onDate }: Props) {
  const root = `/api/v1/locations/${locationId}/fuel-ledger`;
  const toast = useToast();
  const params = typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search);
  const [month, setMonth] = useState(() => /^\d{4}-\d{2}$/u.test(params.get("month") ?? "") ? String(params.get("month")) : monthOf(businessDate));
  const [tab, setTab] = useState<FuelProduct>(() => (["regular", "premium", "diesel", "mid"].includes(params.get("product") ?? "") ? params.get("product") as FuelProduct : "regular"));
  const [data, setData] = useState<LedgerData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [invoice, setInvoice] = useState<{ readonly date: string; readonly product: FuelProduct } | null>(null);
  // Delivery invoice cost (owner, 19 Nov 2026; migration 169): "Cost missing" until a manager or the owner adds it.
  const [costs, setCosts] = useState<DeliveryCosts | null>(null);
  // Tank gauge (owner, 12 Dec 2026; migration 265): live levels, the gauge's deliveries and its alarms.
  const [live, setLive] = useState<TankGaugeLive | null>(null);

  const through = useMemo(() => [businessDate, lastDay(month)].sort()[1] ?? businessDate, [businessDate, month]);
  // Only the newest request may change the page: a slow answer for an earlier day never replaces the current one.
  const latest = useRef(0);
  // Too many requests: the ledger asks again by itself once, after the wait the server gives (or 5 seconds).
  const retry = useRef<number | undefined>(undefined);
  const [retryTick, setRetryTick] = useState(0);
  const retried = useRef(false);
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    window.clearTimeout(retry.current);
    try {
      const next = await apiGet<LedgerData>(`${root}?through=${through}`);
      if (ticket === latest.current) { setData(next); setProblem(null); retried.current = false; }
    } catch (error) {
      if (ticket !== latest.current) return;
      if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) { setData(null); setProblem("Fuel access is unavailable. Reload the page or sign in again."); }
      else setProblem(errorText(error));
      if (!retried.current && error instanceof ApiRequestError && error.status === 429) {
        retried.current = true;
        retry.current = window.setTimeout(() => { if (ticket === latest.current) setRetryTick((tick) => tick + 1); }, Math.min(30, error.details.retryAfterSeconds ?? 5) * 1000);
      }
    }
  }, [root, through]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => { window.clearTimeout(first); window.clearTimeout(retry.current); }; }, [load, retryTick]);
  const costsFrom = [`${month}-01`, `${monthOf(businessDate)}-01`].sort()[0] ?? `${month}-01`;
  const loadCosts = useCallback(async () => {
    try { setCosts(await apiGet<DeliveryCosts>(`/api/v1/locations/${locationId}/fuel-invoices?from=${costsFrom}&through=${through}`)); } catch { setCosts(null); }
  }, [locationId, costsFrom, through]);
  // Costs follow the dates shown; a save reloads them through `reload` (not every ledger answer: fuel reads share a
  // 30-a-minute limit, and refetching on each answer made quick month or product flips run into it).
  useEffect(() => { const first = window.setTimeout(() => void loadCosts(), 0); return () => window.clearTimeout(first); }, [loadCosts]);
  const loadLive = useCallback(async () => {
    try { setLive(await apiGet<TankGaugeLive>(`/api/v1/locations/${locationId}/tank-levels`)); } catch { setLive(null); }
  }, [locationId]);
  useEffect(() => {
    const first = window.setTimeout(() => void loadLive(), 0);
    const every = window.setInterval(() => { if (document.visibilityState === "visible") void loadLive(); }, 60_000);
    return () => { window.clearTimeout(first); window.clearInterval(every); };
  }, [loadLive]);
  // After a save: the ledger, its delivery costs and the gauge's view all reload once.
  const reload = useCallback(async () => { await load(); void loadCosts(); void loadLive(); }, [load, loadCosts, loadLive]);

  if (problem !== null && data === null) return <section className="module-card" aria-label="Fuel"><h2>Fuel</h2><p role="alert">{problem}</p>
    <button type="button" className="module-button module-button--secondary" onClick={() => void load()}>Try again</button></section>;
  if (data === null) return <section className="module-card" aria-label="Fuel"><h2>Fuel</h2><p className="field-note">Loading fuel…</p></section>;

  const missingStarts = data.tank_products.filter((product) => !data.starts.some((start) => start.product === product));
  const started = data.starts.length > 0;
  const date = businessDate > data.today ? data.today : businessDate;
  const tabs = data.tank_products.filter((product) => data.starts.some((start) => start.product === product));
  const activeTab = tabs.includes(tab) ? tab : tabs[0] ?? "regular";

  return <section className="fuel-ledger" aria-label="Fuel">
    <div className="fuel-ledger__head">
      <div><p className="fuel-ledger__eyebrow">{data.facility}</p><h2 className="fuel-ledger__title">Fuel</h2></div>
      <div className="fuel-ledger__day">
        <button type="button" className="module-button module-button--secondary fuel-ledger__step" aria-label="Previous day" onClick={() => onDate(addDays(businessDate, -1))}>‹</button>
        <span className="fuel-ledger__date">{longDate(businessDate)}</span>
        <button type="button" className="module-button module-button--secondary fuel-ledger__step" aria-label="Next day" disabled={businessDate >= data.today} onClick={() => onDate(addDays(businessDate, 1))}>›</button>
        {data.can_enter && <button type="button" className="module-button" disabled={!started || businessDate > data.today} onClick={() => setDeliveryOpen(true)}>Record delivery</button>}
      </div>
    </div>

    {costs !== null && costs.can_manage && <CostMissing locationId={locationId} costs={costs} />}
    {missingStarts.length > 0 && <StartingInventory root={root} products={missingStarts} canManage={data.can_manage} today={data.today} onSaved={reload} />}
    {live !== null && live.connected && (live.alarms?.length ?? 0) > 0 && <GaugeAlarms live={live} />}
    {started && <Tanks data={data} date={date} live={live} locationId={locationId} />}
    {live !== null && live.connected && (live.deliveries?.length ?? 0) > 0 && <GaugeDeliveries live={live} />}
    {started && <DayEntry key={`${businessDate}:${data.days.filter((day) => day.business_date === businessDate).map((day) => `${day.product}${day.updated_at}`).join()}`}
      root={root} locationId={locationId} data={data} date={businessDate} onSaved={reload} />}
    {live?.fill_table && <AutoFillStatus live={live} />}
    {started && <Reconciliation root={root} data={data} month={month} tab={activeTab} tabs={tabs} fills={live?.fills ?? []}
      onMonth={(next) => setMonth(next)} onTab={setTab} onSaved={reload} onInvoice={(day, product) => setInvoice({ date: day, product })} />}
    {started && data.can_change_start === true && <ChangeStart root={root} data={data} onSaved={reload} />}
    {costs !== null && costs.can_manage && <SavedInvoices locationId={locationId} costs={costs} />}
    <OldPhotoReview root={root} />
    {invoice !== null && <InvoiceViewer root={root} data={data} date={invoice.date} product={invoice.product} costs={costs} locationId={locationId} onClose={() => setInvoice(null)} onSaved={reload} />}
    {deliveryOpen && <DeliveryDialog root={root} locationId={locationId} data={data} date={businessDate} onClose={() => setDeliveryOpen(false)}
      onSaved={async () => { await reload(); toast.success("Delivery recorded."); }} />}
    {problem !== null && <p className="module-message module-message--error" role="alert">{problem}</p>}
  </section>;
}

interface ReviewPhoto { readonly id: string; readonly evidence_id: string; readonly kind: "delivery" | "cost"; readonly added_by: string; readonly added_at: string; readonly delivery_date: string | null }
/**
 * Old delivery photos to check (owner decision 7, audit SEC209-04; migration 203): photos added before 28 Nov 2026 are
 * private (owners, partners and managers) until the owner marks each one a cost invoice or a delivery photo staff may see.
 * Only owners and partners get the list; for anyone else this shows nothing.
 */
function OldPhotoReview({ root }: { readonly root: string }) {
  const toast = useToast();
  const [items, setItems] = useState<readonly ReviewPhoto[] | null>(null);
  const [busy, setBusy] = useState("");
  useEffect(() => {
    let live = true;
    apiGet<{ items: ReviewPhoto[] }>(`${root}/photo-review`).then((result) => { if (live) setItems(result.items); }).catch(() => { if (live) setItems([]); });
    return () => { live = false; };
  }, [root]);
  if (items === null || items.length === 0) return null;
  async function decide(photo: ReviewPhoto, kind: "cost" | "delivery") {
    setBusy(photo.id);
    try {
      await apiSend(`${root}/photo-review/${photo.id}`, "POST", { kind }, idempotencyKey("fuel-photo-review"));
      setItems((now) => (now ?? []).filter((item) => item.id !== photo.id));
      toast.success(kind === "cost" ? "Kept private." : "Staff can see it now.");
    } catch (error) { toast.error(error instanceof Error ? error.message : "Not saved."); }
    finally { setBusy(""); }
  }
  return <section className="module-card" aria-labelledby="fuel-photo-review-h">
    <h2 id="fuel-photo-review-h">Old photos to check ({items.length})</h2>
    <p className="field-note">Photos added before 28 Nov 2026. Until you decide, only owners and managers see them. A cost invoice stays private; a delivery photo becomes visible to staff again.</p>
    <ul className="fuel-ledger__review">{items.map((photo) => <li key={photo.id}>
      <EntryPhotoGallery evidenceIds={[photo.evidence_id]} canView />
      <span className="field-note">{photo.delivery_date ? `Delivery ${shortDate(photo.delivery_date)} · ` : ""}added by {photo.added_by} · {stamp(photo.added_at)}{photo.kind === "cost" ? " · now marked cost" : ""}</span>
      <div className="fuel-ledger__review-actions">
        <button type="button" className="module-button" disabled={busy !== ""} onClick={() => void decide(photo, "cost")}>Cost (private)</button>
        <button type="button" className="module-button module-button--secondary" disabled={busy !== ""} onClick={() => void decide(photo, "delivery")}>Delivery (staff can see)</button>
      </div>
    </li>)}</ul>
  </section>;
}

interface DeliveryCosts {
  readonly can_manage: boolean;
  readonly items: readonly { readonly record_id: string; readonly business_date: string; readonly cost_state: "missing" | "saved"; readonly total_cents: number | null; readonly read_state: string }[];
}
const invoiceHref = (locationId: string, record: string) => `/operations/invoice?location=${locationId}&record=${record}`;
const money = (cents: number) => `$${Math.trunc(cents / 100).toLocaleString("en-US")}.${String(cents % 100).padStart(2, "0")}`;

/** Deliveries whose invoice cost is not added yet (owner and managers, buy-and-sell stations). */
function CostMissing({ locationId, costs }: { readonly locationId: string; readonly costs: DeliveryCosts }) {
  const missing = costs.items.filter((item) => item.cost_state === "missing");
  if (missing.length === 0) return null;
  return <section className="module-card fuel-ledger__costs" aria-labelledby="fuel-costs-h">
    <h2 id="fuel-costs-h">Cost missing</h2>
    <p className="field-note">Upload the invoice and add the cost of {missing.length === 1 ? "this delivery" : `these ${missing.length} deliveries`}.</p>
    <ul>{missing.map((item) => <li key={item.record_id}><span>Delivery {longDate(item.business_date)}{item.read_state === "reading" ? " · reading the invoice photo…" : ""}</span>
      <a className="module-button module-button--secondary fuel-ledger__cost-link" href={invoiceHref(locationId, item.record_id)}>Add the invoice cost</a></li>)}</ul>
  </section>;
}

/**
 * Owner (12 Dec 2026): the Fuel page always leads to the delivery invoices, not only while a cost is missing. Lists the
 * deliveries of the month whose cost is saved, each with a link to its invoice page (cost invoice photo, reader, lines).
 */
function SavedInvoices({ locationId, costs }: { readonly locationId: string; readonly costs: DeliveryCosts }) {
  const saved = costs.items.filter((item) => item.cost_state === "saved");
  if (saved.length === 0) return null;
  return <section className="module-card fuel-ledger__costs" aria-labelledby="fuel-invoices-h">
    <h2 id="fuel-invoices-h">Delivery invoices</h2>
    <p className="field-note">Open a delivery to see or replace its cost invoice photo and the saved cost. Owners, partners, managers and the accountant only.</p>
    <ul>{[...saved].reverse().map((item) => <li key={item.record_id}>
      <span>Delivery {longDate(item.business_date)}{item.total_cents !== null ? <> · <strong>{money(item.total_cents)}</strong></> : null}{item.read_state === "reading" ? " · reading the new photo…" : ""}</span>
      <a className="text-link" href={invoiceHref(locationId, item.record_id)} aria-label={`Open the invoice of the delivery on ${longDate(item.business_date)}`}>Open the invoice</a></li>)}</ul>
  </section>;
}

/**
 * Owner (12 Dec 2026): the cost invoice (supplier's paper with prices) can be added straight from the delivery's popup.
 * The photo is saved as a cost photo (never shown to employees) and the reader reads it; the lines are checked and saved
 * on the invoice page.
 */
function CostInvoiceUpload({ root, locationId, deliveryId, record, cost, onSaved }: {
  readonly root: string; readonly locationId: string; readonly deliveryId: string; readonly record: string;
  readonly cost: DeliveryCosts["items"][number]; readonly onSaved: () => Promise<void>;
}) {
  const photos = useInvoicePhotos(locationId);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  async function send() {
    if (photos.busy) { setMessage({ ok: false, text: "Wait until the photos finish uploading." }); return; }
    if (photos.evidenceIds.length === 0) { setMessage({ ok: false, text: "Take or choose a photo of the cost invoice first." }); return; }
    setBusy(true); setMessage(null);
    try {
      for (const evidenceId of photos.evidenceIds) {
        await apiSend(`${root}/deliveries/${deliveryId}/photos`, "POST", { evidence_id: evidenceId, kind: "cost" }, idempotencyKey("fuel-cost-invoice-add"));
      }
      photos.clear();
      setMessage({ ok: true, text: "Cost invoice added. The reader is filling in the invoice lines now. Open the invoice to check them and save the cost." });
      await onSaved();
    } catch (error) { setMessage({ ok: false, text: errorText(error) }); }
    finally { setBusy(false); }
  }
  return <div className="fuel-ledger__cost-upload" role="group" aria-label="Cost invoice">
    <div className="fuel-ledger__section-head"><h3>Cost invoice</h3><span className="field-note">Owner, partners, managers, accountant</span></div>
    <p className="fuel-ledger__cost">{cost.cost_state === "saved" && cost.total_cents !== null
      ? <>Invoice cost <strong>{money(cost.total_cents)}</strong></>
      : <span className="fuel-ledger__cost-missing">Cost missing</span>}
      {cost.read_state === "reading" ? " · reading the invoice photo…" : ""}</p>
    <InvoicePhotoPicker label="Upload the cost invoice" name="Cost invoice" required={false} photos={photos.photos} onAdd={photos.add} onRemove={photos.remove}
      hint="The supplier's invoice with the prices. Employees never see it. The reader fills in the cost from it." />
    <div className="fuel-ledger__actions">
      {photos.photos.length > 0 && <button type="button" className="module-button" disabled={busy || photos.busy} onClick={() => void send()}>Add cost invoice and read it</button>}
      <a className="module-button module-button--secondary" href={invoiceHref(locationId, record)}>{cost.cost_state === "saved" ? "Open the invoice" : "Add the invoice cost"}</a>
    </div>
    {message && <p className={`module-message module-message--${message.ok ? "success" : "error"}`} role={message.ok ? "status" : "alert"}>{message.text}</p>}
  </div>;
}

function StartingInventory({ root, products, canManage, today, onSaved }: {
  readonly root: string; readonly products: readonly FuelProduct[]; readonly canManage: boolean; readonly today: string; readonly onSaved: () => Promise<void>;
}) {
  const [message, setMessage] = useState<string | null>(null), [busy, setBusy] = useState(false);
  if (!canManage) return <section className="module-card"><h2>Starting inventory</h2>
    <p className="field-note">Waiting for a manager to set the starting inventory for {products.map((product) => PRODUCT_LABEL[product]).join(", ")}.</p></section>;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget), startDate = String(form.get("start_date") ?? "");
    const starts = products.map((product) => ({ product, start_date: startDate, opening: parseGallons(String(form.get(product) ?? "")) }));
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(startDate) || starts.some((item) => item.opening === null || item.opening === undefined)) {
      setMessage("Enter the start date and the gallons in every tank."); return;
    }
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/start`, "POST", { starts }, idempotencyKey("fuel-start"), undefined, undefined, intentFor("fuel.ledger", root)); await onSaved(); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <section className="module-card" aria-labelledby="fuel-start-h">
    <h2 id="fuel-start-h">Starting inventory</h2>
    <p className="field-note">Asked once. Enter the gallons in each tank at the start of the first day you want in the table. After that every day&apos;s opening comes from the day before&apos;s closing. To include earlier days of this month, start on the 1st and fill those days with Edit table.</p>
    <KeptForm kind="fuel.start" locationId={locationOf(root)} label="Fuel starting inventory" className="fuel-ledger__start" onSubmit={(event) => void save(event)}>
      <label className="form-field"><span>Start date</span><input name="start_date" type="date" max={today} defaultValue={`${today.slice(0, 7)}-01`} required /></label>
      {products.map((product) => <label key={product} className="form-field"><span>{PRODUCT_LABEL[product]} opening (gal)</span>
        <input name={product} inputMode="numeric" autoComplete="off" required /></label>)}
      <button type="submit" className="module-button" disabled={busy}>Save starting inventory</button>
    </KeptForm>
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
  </section>;
}

/** The location id in a module path (`/api/v1/locations/<id>/...`). */
const locationOf = (path: string) => /\/api\/v1\/locations\/([0-9a-f-]{36})(?:\/|$)/iu.exec(path)?.[1] ?? "";

/** Owner (15 Nov 2026): move the start of the fuel table and give the gallons in each tank on the new start day. */
function ChangeStart({ root, data, onSaved }: { readonly root: string; readonly data: LedgerData; readonly onSaved: () => Promise<void> }) {
  const changeKey = formScopeKey("fuel.start-change:new", { locationId: locationOf(root) });
  // FX-06: unsent typing reopens the form when the person comes back.
  const [open, setOpen] = useState(() => keptValues(changeKey) !== undefined && unsavedForms().some((item) => item.key === changeKey));
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const tanks = data.starts.filter((start) => data.tank_products.includes(start.product));
  const current = tanks.map((start) => start.start_date).sort()[0] ?? data.today;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget), startDate = String(form.get("start_date") ?? "");
    const starts = tanks.map((start) => ({ product: start.product, start_date: startDate, opening: parseGallons(String(form.get(start.product) ?? "")) }));
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(startDate) || starts.some((item) => item.opening === null || item.opening === undefined)) {
      setMessage({ ok: false, text: "Enter the new start date and the gallons in every tank on that day." }); return;
    }
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/start`, "PUT", { starts }, idempotencyKey("fuel-start-change"), undefined, undefined, intentFor("fuel.ledger", root)); setOpen(false); setMessage({ ok: true, text: "Start date changed." }); await onSaved(); }
    catch (error) { setMessage({ ok: false, text: errorText(error) }); }
    finally { setBusy(false); }
  }
  return <section className="module-card" aria-labelledby="fuel-start-change-h">
    <div className="fuel-ledger__section-head"><h2 id="fuel-start-change-h">Start of the table</h2>
      {!open && <button type="button" className="module-button module-button--secondary" onClick={() => { setOpen(true); setMessage(null); }}>Change start date</button>}</div>
    <p className="field-note">The table starts on {longDate(current)}: {tanks.map((start) => `${PRODUCT_LABEL[start.product]} ${start.opening.toLocaleString("en-US")} gal`).join(" · ")}.</p>
    {open && <KeptForm kind="fuel.start-change" locationId={locationOf(root)} label="Fuel start date change" className="fuel-ledger__start" onSubmit={(event) => void save(event)} aria-label="Change start date">
      <p className="field-note">Pick the new first day of the table and the gallons in each tank at the start of that day. Every later opening comes from the day before&apos;s closing. Days entered before a later start are kept, just outside the table; moving the start back shows them again.</p>
      <label className="form-field"><span>New start date</span><input name="start_date" type="date" max={data.today} defaultValue={current} required /></label>
      {tanks.map((start) => <label key={start.product} className="form-field"><span>{PRODUCT_LABEL[start.product]} opening (gal)</span>
        <input name={start.product} inputMode="numeric" autoComplete="off" defaultValue={String(start.opening)} required /></label>)}
      <button type="submit" className="module-button" disabled={busy}>Save new start</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => { forgetKept("fuel.start-change:new", { locationId: locationOf(root) }, false); setOpen(false); }}>Cancel</button>
    </KeptForm>}
    {message && <p className={`module-message module-message--${message.ok ? "success" : "error"}`} role={message.ok ? "status" : "alert"}>{message.text}</p>}
  </section>;
}

/** Live levels from the tank gauge, summed per grade (several tanks can hold one grade). Null when not connected. */
function liveLevels(live: TankGaugeLive | null): { readonly byProduct: ReadonlyMap<FuelProduct, { volume: number; water: number; readAt: string | null }>; readonly unmapped: number } | null {
  if (live === null || !live.connected || live.state !== "on" || !live.tanks || live.tanks.length === 0) return null;
  const byProduct = new Map<FuelProduct, { volume: number; water: number; readAt: string | null }>();
  let unmapped = 0;
  for (const t of live.tanks) {
    if (t.product === null) { unmapped++; continue; }
    const now = byProduct.get(t.product) ?? { volume: 0, water: 0, readAt: null };
    byProduct.set(t.product, { volume: now.volume + (t.volume ?? 0), water: Math.max(now.water, t.water ?? 0), readAt: t.read_at ?? now.readAt });
  }
  return { byProduct, unmapped };
}
const sinceText = (iso: string | null | undefined) => {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : stamp(iso);
};

function Tanks({ data, date, live, locationId }: { readonly data: LedgerData; readonly date: string; readonly live: TankGaugeLive | null; readonly locationId: string }) {
  const tanks = data.tank_products.filter((product) => data.starts.some((start) => start.product === product));
  const gauge = liveLevels(live), today = date === data.today;
  const settings = `/settings/tank-gauge?location=${locationId}`;
  return <section className="module-card" aria-labelledby="fuel-tanks-h">
    <div className="fuel-ledger__section-head"><h2 id="fuel-tanks-h">Tanks now</h2>
      <span className="field-note">{gauge !== null && today
        ? <>Live from the tank gauge · read {sinceText(live?.last_read_at)}{live?.last_problem ? <span className="field-error"> · {live.last_problem}</span> : null}</>
        : <>Opening + deliveries today.{live?.connected ? "" : live?.can_manage ? <> <a className="text-link" href={settings}>Connect the tank gauge</a> for live levels.</> : " Live levels replace this once the tank gauge is connected."}</>}</span></div>
    {live?.connected && live.can_manage && <p className="field-note"><a className="text-link" href={`/fuel-compliance?location=${locationId}`}>Tank compliance (CSLD leak tests by month)</a></p>}
    {gauge !== null && today && gauge.unmapped > 0 && <p className="field-note">{gauge.unmapped} tank(s) have no grade yet.{live?.can_manage ? <> Set them in <a className="text-link" href={settings}>Settings → Tank gauge</a>.</> : null}</p>}
    <div className="fuel-ledger__tanks">
      {tanks.map((product) => {
        const level = tankNow(data, product, date), size = data.settings.capacities[product];
        const reading = today ? gauge?.byProduct.get(product) : undefined;
        const now = reading !== undefined ? reading.volume : level.now;
        const percent = now !== null && size ? Math.max(0, Math.min(100, Math.round((now / size) * 100))) : null;
        return <div key={product} className="fuel-ledger__tank">
          <div className="fuel-ledger__gauge" role="img" aria-label={`${PRODUCT_LABEL[product]} tank ${percent === null ? "level unknown" : `${percent}% full`}`}>
            <div className={`fuel-ledger__fill${percent !== null && percent < 25 ? " fuel-ledger__fill--low" : ""}`} style={{ height: `${percent ?? 0}%` }} />
          </div>
          <div className="fuel-ledger__tank-text">
            <strong>{PRODUCT_LABEL[product]}</strong>
            <span className="fuel-ledger__tank-now">{now === null ? "—" : gallons(Math.round(now))} <small>gal</small></span>
            {reading !== undefined
              ? <span className="field-note">Tank gauge{reading.water > 0 ? ` · water ${reading.water.toFixed(2)} in` : ""}</span>
              : <span className="field-note">{level.opening === null ? "Waiting for the previous closing" : `Opening ${gallons(level.opening)}${level.delivered ? ` + delivery ${gallons(level.delivered)}` : " · no delivery today"}`}</span>}
            <span className="field-note">{size ? `of ${gallons(size)} gal${percent === null ? "" : ` · ${percent}%`}` : "Tank size not set"}</span>
          </div>
        </div>;
      })}
    </div>
  </section>;
}

const GRADE_NAME = (product: FuelProduct | null, tank: number) => product === null ? `Tank ${tank}` : `${PRODUCT_LABEL[product]} (tank ${tank})`;

/** The fuel table is filled from the tank gauge and the register after each business day (migration 266). */
function AutoFillStatus({ live }: { readonly live: TankGaugeLive }) {
  const days = (live.fill_days ?? []).slice(0, 7);
  return <section className="module-card fuel-ledger__autofill" aria-labelledby="fuel-autofill-h">
    <div className="fuel-ledger__section-head"><h2 id="fuel-autofill-h">Filled automatically</h2>
      <span className="field-note">After each business day closes: closing and deliveries from the tank gauge (TG), gallons sold from the register (REG).
        Only owners and managers can change them.</span></div>
    {days.length === 0 ? <p className="field-note">The first day is filled after today’s business day closes{live.fill_from ? ` (from ${shortDate(live.fill_from)})` : ""}.</p>
      : <ul>{days.map((d) => <li key={d.business_date} className={d.status === "filled" ? "is-ok" : "is-check"}>
        <strong>{shortDate(d.business_date)}</strong> · {d.status === "filled" ? "Filled" : d.status === "skipped" ? "Not filled" : "Partly filled"}
        {" "}· closed {d.close_source === "register" ? "at the register's day close" : "at the business-day cutoff"} {stamp(d.closed_at)}
        {d.problems.length > 0 && <ul className="fuel-ledger__autofill-problems">{d.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      </li>)}</ul>}
  </section>;
}

/** Open alarms on the tank gauge. */
function GaugeAlarms({ live }: { readonly live: TankGaugeLive }) {
  const alarms = live.alarms ?? [];
  return <section className="module-card fuel-ledger__gauge-alarms" role="alert" aria-labelledby="fuel-gauge-alarms-h">
    <h2 id="fuel-gauge-alarms-h">Tank gauge alarms ({alarms.length})</h2>
    <ul>{alarms.map((a) => <li key={a.id}><strong>{a.name}</strong> · {a.tank === 0 ? "System" : GRADE_NAME(a.product, a.tank)} · since {stamp(a.first_seen_at)}{a.serious ? "" : " · warning"}</li>)}</ul>
    <p className="field-note">The alarm clears here by itself once the gauge clears it.</p>
  </section>;
}

/** The deliveries the gauge detected, next to the gallons staff entered that day for that grade. */
function GaugeDeliveries({ live }: { readonly live: TankGaugeLive }) {
  const rows = live.deliveries ?? [];
  return <section className="module-card" aria-labelledby="fuel-gauge-deliveries-h">
    <div className="fuel-ledger__section-head"><h2 id="fuel-gauge-deliveries-h">Deliveries the tank gauge saw</h2>
      <span className="field-note">Last 14 days. The gauge measures the rise in the tank, so sales during the drop make it a little lower than the ticket.</span></div>
    <div className="fuel-ledger__table-wrap"><table className="fuel-ledger__compare"><thead><tr>
      <th scope="col">Day</th><th scope="col">Tank</th><th scope="col" className="num">Gauge</th><th scope="col" className="num">Entered</th><th scope="col" className="num">Difference</th></tr></thead>
      <tbody>{rows.map((d) => {
        const gauge = d.gallons === null ? null : Math.round(d.gallons), entered = d.entered === null ? null : Math.round(d.entered);
        const diff = gauge !== null && entered !== null ? entered - gauge : null;
        const check = d.product !== null && (entered === null || (diff !== null && Math.abs(diff) > Math.max(50, Math.abs(gauge ?? 0) * 0.03)));
        return <tr key={d.id} className={check ? "is-check" : undefined}>
          <td>{shortDate(d.business_date)} {new Date(d.started_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}</td>
          <td>{GRADE_NAME(d.product, d.tank)}</td>
          <td className="num">{gauge === null ? "—" : gallons(gauge)}</td>
          <td className="num">{entered === null ? (d.product === null ? "Set the tank's grade" : "Not entered") : gallons(entered)}</td>
          <td className="num">{diff === null ? "—" : `${diff > 0 ? "+" : ""}${gallons(diff)}`}{check ? " · check" : ""}</td>
        </tr>;
      })}</tbody></table></div>
  </section>;
}

function DayEntry({ root, locationId, data, date, onSaved }: { readonly root: string; readonly locationId: string; readonly data: LedgerData; readonly date: string; readonly onSaved: () => Promise<void> }) {
  const toast = useToast();
  const locked = !data.can_enter || date > data.today || (!data.can_manage && date < addDays(data.today, -6));
  // FX-06: typed gallons are kept in this app session when leaving the day; a confirmed save forgets them.
  const formRef = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(formRef, { kind: "fuel.day", path: root, date, label: "Fuel sales and closing" });
  const row = (product: FuelProduct) => data.days.find((day) => day.business_date === date && day.product === product);
  const [initial] = useState(() => Object.fromEntries([
    ...data.sold_products.map((product) => [`sold:${product}`, row(product)?.sold == null ? "" : gallons(row(product)?.sold)]),
    ...data.tank_products.map((product) => [`closing:${product}`, row(product)?.closing == null ? "" : gallons(row(product)?.closing)])
  ]) as Record<string, string>);
  const [values, setValues] = useState(initial);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  // Owner, 18 Nov 2026: gallons from the day's checked POS day report fill the empty "Gallons sold" boxes (rounded to
  // whole gallons). A box that already has a number is never changed; it shows what the day report says instead.
  const [report, setReport] = useState<Partial<Record<FuelProduct, number>> | null>(null);
  const [exact, setExact] = useState<Partial<Record<FuelProduct, string>>>({});
  const [filled, setFilled] = useState<readonly string[]>([]), [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    apiGet<{ report: boolean; gallons: Partial<Record<FuelProduct, number>>; exact?: Partial<Record<FuelProduct, string>> }>(`/api/v1/locations/${locationId}/pos/gallons?date=${date}`).then((result) => {
      if (!live || !result.report) return;
      setReport(result.gallons); setExact(result.exact ?? {});
      if (locked) return;
      const keys = data.sold_products.filter((product) => result.gallons[product] !== undefined && (initial[`sold:${product}`] ?? "") === "").map((product) => `sold:${product}`);
      setValues((current) => {
        const next = { ...current };
        for (const key of keys) if ((next[key] ?? "") === "") next[key] = gallons(result.gallons[key.slice(5) as FuelProduct] ?? 0);
        return next;
      });
      setFilled(keys);
    }).catch(() => undefined);
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per day shown
  }, [locationId, date]);
  const last = data.days.filter((day) => day.business_date === date).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  const value = (key: string) => parseGallons(values[key] ?? "");
  const split = data.settings.mid_mode === "split";
  const isToday = date === data.today;
  const mid = split ? value("sold:mid") ?? 0 : 0, share = midShare(typeof mid === "number" ? mid : 0);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entries = Object.keys(values).flatMap((key) => {
      if ((values[key] ?? "") === (initial[key] ?? "")) return [];
      const [field, product] = key.split(":") as ["sold" | "closing", FuelProduct];
      return [{ product, field, value: value(key) }];
    });
    if (entries.some((entry) => entry.value === undefined)) { setMessage("Use whole gallons, for example 2,650."); return; }
    if (entries.length === 0) { setMessage("Nothing changed."); return; }
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/day`, "POST", { business_date: date, entries }, idempotencyKey("fuel-day"), undefined, undefined, intentFor("fuel.ledger", root)); kept.saved(); await onSaved(); toast.success("Saved. The table is updated."); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  /** Canvas screen 5: a box that differs from the day report gets a "differs" mark; tap it (or hover) for the report's number. */
  const differs = (key: string, label: string) => {
    const product = key.slice(5) as FuelProduct;
    const said = key.startsWith("sold:") ? report?.[product] : undefined;
    const typed = value(key);
    if (said === undefined || (values[key] ?? "") === "" || typed === said) return null;
    const text = `The day report says ${gallons(said)} gal${exact[product] ? ` (${exact[product]})` : ""}`;
    return <span className="fuel-ledger__differs-wrap">
      <button type="button" className="fuel-ledger__differs" title={text} aria-label={`${label}: differs from the day report. ${text}.`}
        aria-expanded={shown === key} onClick={() => setShown((current) => current === key ? null : key)}>differs</button>
      {shown === key && <span className="fuel-ledger__differs-text" role="status">Entered by hand: {values[key]} gal. {text}.
        {!locked && <> <button type="button" className="fuel-ledger__use" onClick={() => { setValues((current) => ({ ...current, [key]: gallons(said) })); setShown(null); }}>Use {gallons(said)}</button></>}</span>}
    </span>;
  };
  /** "From the day report: 2,416.730 gal" under a box the report filled or speaks about. */
  const fromReport = (key: string) => {
    const product = key.slice(5) as FuelProduct;
    if (!key.startsWith("sold:") || exact[product] === undefined) return null;
    const amount = Number(exact[product]).toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
    return <span className="fuel-ledger__from">From the day report: {amount} gal{product === "mid" && split ? " · split into Regular and Premium as today" : ""}</span>;
  };
  const field = (key: string, label: string, placeholder?: string) => <div key={key} className="fuel-ledger__field-box">{locked
    ? <p className="fuel-ledger__field"><span>{label}</span><strong className="fuel-ledger__value">{values[key] || "—"}</strong></p>
    : <label className="fuel-ledger__field">{label}
      <span className={`fuel-ledger__input${differs(key, label) === null ? "" : " fuel-ledger__input--differs"}`}><input name={key} inputMode="numeric" autoComplete="off" value={values[key] ?? ""} placeholder={placeholder}
        onChange={(event) => setValues((current) => ({ ...current, [key]: event.target.value }))} /></span></label>}{differs(key, label)}{fromReport(key)}</div>;
  return <section className="module-card" aria-labelledby="fuel-day-h">
    <div className="fuel-ledger__section-head"><h2 id="fuel-day-h">{isToday ? "Today's sales and closing" : "Sales and closing"} · {shortDate(date)}</h2>
      <span className="field-note">{last ? `Last saved ${new Date(last.updated_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })} by ${last.updated_by} · ` : ""}editable — later days update automatically</span></div>
    {locked && data.can_enter && <p className="module-message" role="status">{date > data.today ? "This day has not started yet." : "Only the last 7 days can be changed. Ask a manager to fix older days."}</p>}
    <form ref={formRef} onSubmit={(event) => void save(event)} className="module-stack">
      <KeptNotice session={kept.session} discardable={false} />
      <div className="fuel-ledger__entry">
        <fieldset className="fuel-ledger__group"><legend>Gallons sold</legend>
          {filled.length > 0 && <p className="fuel-ledger__filled" role="status">Gallons sold were filled in from {isToday ? "today’s" : "this day’s"} day report. Check them, add the closing tank readings, and save.</p>}
          <p className="field-note fuel-ledger__round">Whole gallons only: .5 or more rounds up, under .5 rounds down.</p>
          {data.sold_products.map((product) => field(`sold:${product}`, PRODUCT_LABEL[product]))}
          {split && <p className="fuel-ledger__split">Goes into the table as: <strong>Regular {gallons((value("sold:regular") ?? 0) + share.regular)}</strong> ({gallons(value("sold:regular") ?? 0)} + ⅔ of {gallons(mid)}) · <strong>Premium {gallons((value("sold:premium") ?? 0) + share.premium)}</strong> ({gallons(value("sold:premium") ?? 0)} + ⅓ of {gallons(mid)}){data.sold_products.includes("diesel") ? <> · <strong>Diesel {gallons(value("sold:diesel") ?? 0)}</strong></> : null}</p>}
        </fieldset>
        <fieldset className="fuel-ledger__group"><legend>Closing inventory (gallons in the tank)</legend>
          <p className="field-note fuel-ledger__round">Whole gallons only: .5 or more rounds up, under .5 rounds down.</p>
          {data.tank_products.map((product) => field(`closing:${product}`, PRODUCT_LABEL[product], "Enter at closing"))}
          <p className="field-note">{split ? "No Mid grade here: it has no tank. " : ""}Closing becomes tomorrow&apos;s opening.</p>
        </fieldset>
      </div>
      {report !== null && <p className="field-note">A box someone already filled is never changed by the report. It only gets the “differs” mark; tap it (or hover on a computer) to see the report’s number.</p>}
      {!locked && <div className="fuel-ledger__actions"><button type="submit" className="module-button" disabled={busy}>{isToday ? "Save today's numbers" : "Save this day's numbers"}</button></div>}
      {message && <p className="module-message module-message--error" role="alert">{message}</p>}
    </form>
  </section>;
}

function DeliveryDialog({ root, locationId, data, date, onClose, onSaved }: {
  readonly root: string; readonly locationId: string; readonly data: LedgerData; readonly date: string; readonly onClose: () => void; readonly onSaved: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const invoice = useInvoicePhotos(locationId);
  const [day, setDay] = useState(date > data.today ? data.today : date);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  // FX-06: unsent gallons are kept when leaving with the dialog open; Cancel discards them; a confirmed save forgets them.
  const deliveryForm = useRef<HTMLFormElement>(null);
  const delivery = useKeptForm(deliveryForm, { kind: "fuel.delivery", path: root, label: "Fuel delivery" });
  useEffect(() => { dialog.current?.showModal(); }, []);
  const tanks = data.tank_products.filter((product) => data.starts.some((start) => start.product === product));
  const recorded = data.deliveries.filter((item) => item.business_date === day);
  const earliest = data.starts.map((start) => start.start_date).sort()[0] ?? data.today;
  const min = data.can_manage ? earliest : [earliest, addDays(data.today, -6)].sort()[1] ?? earliest;
  const validDay = /^\d{4}-\d{2}-\d{2}$/u.test(day) && day <= data.today && day >= min;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const items = tanks.flatMap((product) => {
      const gross = parseGallons(String(form.get(`${product}:gross`) ?? "")), net = parseGallons(String(form.get(`${product}:net`) ?? ""));
      if (gross === null && net === null) return [];
      return [{ product, gross, net }];
    });
    if (!validDay) { setMessage(data.can_manage ? "Pick the day the fuel arrived (not in the future)." : "Pick a day in the last 7 days. Ask a manager for older days."); return; }
    if (items.length === 0) { setMessage("Enter the gallons for at least one fuel type."); return; }
    if (items.some((item) => item.gross == null || item.net == null || item.net < 1)) { setMessage("Enter both gross and net gallons, in whole gallons."); return; }
    if (invoice.failed) { setMessage("Remove the photo that did not upload, or take it again."); return; }
    if (invoice.busy) { setMessage("Wait until the photos finish uploading."); return; }
    if (invoice.evidenceIds.length === 0) { setMessage("Attach a photo of the delivery invoice."); return; }
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/deliveries`, "POST", { business_date: day, items, photos: invoice.evidenceIds }, idempotencyKey("fuel-delivery"), undefined, undefined, intentFor("fuel.ledger", root)); delivery.saved(); invoice.clear(); await onSaved(); onClose(); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  async function remove(id: string, version: number) {
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/deliveries/${id}`, "PATCH", { expected_version: version, cancel: true }, idempotencyKey("fuel-delivery-remove"), undefined, undefined, intentFor("fuel.ledger", root)); await onSaved(); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="fuel-ledger__dialog" aria-labelledby="fuel-delivery-h" onCancel={(event) => { event.preventDefault(); delivery.cancel(); onClose(); }}>
    <div className="fuel-ledger__dialog-head">
      <div><h2 id="fuel-delivery-h">Record delivery</h2><p className="field-note">{data.facility}</p></div>
      <button type="button" className="module-button module-button--secondary fuel-ledger__close" aria-label="Close" onClick={() => { delivery.cancel(); onClose(); }}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
      </button>
    </div>
    <form ref={deliveryForm} onSubmit={(event) => void submit(event)} className="module-stack">
      <KeptNotice session={delivery.session} discardable={false} />
      <div className="fuel-ledger__datepick">
        <label className="form-field"><span>Delivery date</span>
          <input name="business_date" type="date" value={day} min={min} max={data.today} required onChange={(event) => setDay(event.target.value)} /></label>
        <p className="field-note">Missed one? Pick the day it arrived. It goes into that day&apos;s column B and the days after update. {data.can_manage ? "Any past day." : "Employees can pick the last 7 days."} No future days.</p>
      </div>
      <p className="field-note">Enter the gallons from the delivery ticket, then attach photos of the invoice. Leave a fuel type empty if it was not delivered.</p>
      <div className="fuel-ledger__delivery-grid">
        <span /><span className="fuel-ledger__col">Gross gallons</span><span className="fuel-ledger__col">Net gallons</span>
        {tanks.map((product) => <div key={product} className="fuel-ledger__delivery-row">
          <strong>{PRODUCT_LABEL[product]}</strong>
          <input name={`${product}:gross`} inputMode="numeric" autoComplete="off" aria-label={`${PRODUCT_LABEL[product]} gross gallons`} />
          <input name={`${product}:net`} inputMode="numeric" autoComplete="off" aria-label={`${PRODUCT_LABEL[product]} net gallons`} />
        </div>)}
      </div>
      <InvoicePhotoPicker label="Delivery invoice photos" required photos={invoice.photos} onAdd={invoice.add} onRemove={invoice.remove} />
      <p className="fuel-ledger__split">Net goes into column B of the monthly table and into the tank picture. Gross is kept with the record. Pressing that number in the table later shows these photos.</p>
      <div>
        <span className="fuel-ledger__col">Deliveries already recorded for {shortDate(day)}</span>
        {recorded.length === 0 ? <p className="field-note">None yet. You can record more than one delivery for a day; they add up.</p>
          : <ul className="fuel-ledger__delivered">{recorded.map((item) => <li key={item.id}>
              {PRODUCT_LABEL[item.product]}: net {gallons(item.net)} gal (gross {gallons(item.gross)}) · {item.created_by}
              <button type="button" className="text-button" disabled={busy} onClick={() => void remove(item.id, item.version)}>Remove</button></li>)}</ul>}
      </div>
      <div className="fuel-ledger__actions">
        <button type="button" className="module-button module-button--secondary" onClick={() => { delivery.cancel(); onClose(); }}>Cancel</button>
        <button type="submit" className="module-button" disabled={busy || invoice.busy || invoice.evidenceIds.length === 0}>Submit delivery</button>
      </div>
    </form>
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
  </dialog>;
}

/** The invoice behind a number in column B: its photos, what was entered, and what an owner or manager changed. */
function InvoiceViewer({ root, data, date, product, costs, locationId, onClose, onSaved }: {
  readonly root: string; readonly data: LedgerData; readonly date: string; readonly product: FuelProduct;
  readonly costs: DeliveryCosts | null; readonly locationId: string;
  readonly onClose: () => void; readonly onSaved: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const confirm = useConfirm();
  const invoice = useInvoicePhotos(root.split("/locations/")[1]?.split("/")[0] ?? "");
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const deliveries = data.deliveries.filter((item) => item.business_date === date && item.product === product);
  const edit = data.edits.find((item) => item.business_date === date && item.product === product && item.field === "delivered");
  const row = ledgerMonth(data, product, monthOf(date)).rows.find((item) => item.date === date);
  const nowValue = row?.b ?? null;
  const records = [...new Set(deliveries.map((item) => item.record_id ?? item.id))];
  const net = deliveries.reduce((sum, item) => sum + item.net, 0), gross = deliveries.reduce((sum, item) => sum + item.gross, 0);

  async function attach(deliveryId: string) {
    if (invoice.busy) { setMessage("Wait until the photos finish uploading."); return; }
    if (invoice.evidenceIds.length === 0) { setMessage("Add a photo first."); return; }
    setBusy(true); setMessage(null);
    try {
      for (const evidenceId of invoice.evidenceIds) await apiSend(`${root}/deliveries/${deliveryId}/photos`, "POST", { evidence_id: evidenceId }, idempotencyKey("fuel-invoice-add"));
      invoice.clear(); await onSaved();
    } catch (error) { setMessage(errorText(error)); await onSaved(); }
    finally { setBusy(false); }
  }
  async function removePhoto(id: string) {
    if (!(await confirm({ title: "Remove this invoice photo?", message: "It is hidden from the invoice. The change is logged.", confirmLabel: "Remove photo", cancelLabel: "Keep it", tone: "danger" })).confirmed) return;
    setBusy(true); setMessage(null);
    try { await apiSend(`${root}/photos/${id}`, "DELETE", {}, idempotencyKey("fuel-invoice-remove")); await onSaved(); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="fuel-ledger__dialog fuel-ledger__dialog--wide" aria-labelledby="fuel-invoice-h" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="fuel-ledger__dialog-head">
      <div><h2 id="fuel-invoice-h">Delivery invoice · {PRODUCT_LABEL[product]} · {longDate(date)}</h2>
        {deliveries[0] && <p className="field-note">Recorded by {deliveries[0].created_by} at {stamp(deliveries[0].created_at)}</p>}</div>
      <button type="button" className="module-button module-button--secondary fuel-ledger__close" aria-label="Close" onClick={onClose}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
      </button>
    </div>
    {edit !== undefined && <p className="fuel-ledger__edited-note" role="status"><strong>Edited by {edit.edited_by} on {stamp(edit.edited_at)}.</strong>{" "}
      {edit.original === null ? "" : `Entered ${gallons(edit.original)}, changed to ${gallons(edit.value)}. `}{deliveries.length === 0 ? "There is no invoice behind this number." : "The photos below still belong to this delivery."}</p>}
    {deliveries.length > 0 && <div className="fuel-ledger__invoice-tiles">
      <div className="fuel-ledger__total"><span className="field-note">Net on the invoice{edit ? " (original)" : ""}</span><strong>{gallons(net)}</strong></div>
      <div className="fuel-ledger__total"><span className="field-note">Gross (on the ticket)</span><strong>{gallons(gross)}</strong></div>
      {edit && <div className="fuel-ledger__total fuel-ledger__total--edited"><span>In the table now · edited</span><strong>{gallons(nowValue)}</strong></div>}
    </div>}
    {deliveries.length === 0 && edit === undefined && <p className="field-note">No delivery is recorded for this day.</p>}
    {records.map((record) => {
      const inRecord = deliveries.filter((item) => (item.record_id ?? item.id) === record);
      // Employees get only the delivery photos from the server; managers and owners also see the cost invoice (labelled).
      const photos = data.photos.filter((item) => item.record_id === record);
      const deliveryCount = photos.filter((item) => item.kind !== "cost").length;
      const cost = costs?.items.find((item) => item.record_id === record);
      return <section key={record} className="fuel-ledger__invoice-record" aria-label="Invoice">
        {cost !== undefined && !costs?.can_manage && <p className="fuel-ledger__cost">{cost.cost_state === "saved" && cost.total_cents !== null
          ? <>Invoice cost <strong>{money(cost.total_cents)}</strong></> : <span className="fuel-ledger__cost-missing">Cost missing</span>}</p>}
        {cost !== undefined && costs?.can_manage && inRecord[0] && <CostInvoiceUpload root={root} locationId={locationId} deliveryId={inRecord[0].id} record={record} cost={cost} onSaved={onSaved} />}
        <h3 className="fuel-ledger__photos-h">Invoice photos</h3>
        <p className="field-note">{inRecord.map((item) => `${PRODUCT_LABEL[item.product]} net ${gallons(item.net)}`).join(" · ")}{" "}
          {data.deliveries.filter((item) => item.record_id === record && item.id !== inRecord[0]?.id && !(item.business_date === date && item.product === product)).map((item) => `· same invoice: ${PRODUCT_LABEL[item.product]} net ${gallons(item.net)}`).join(" ")}</p>
        {photos.length === 0 ? <p className="module-message" role="status">No invoice photo on file for this delivery.{data.can_manage ? " Add one below." : " Ask a manager to add it."}</p>
          : <ul className="fuel-ledger__photos">{photos.map((photo, index) => <li key={photo.id}>
              <EntryPhotoGallery evidenceIds={[photo.evidence_id]} canView />
              <span className="field-note">{photo.kind === "cost" ? "Cost invoice · managers and owners only" : `Photo ${index + 1}`} · {photo.added_by} · {stamp(photo.added_at)}</span>
              {data.can_manage && (() => { const last = photo.kind !== "cost" && deliveryCount < 2;
                return <button type="button" className="text-button" disabled={busy || last} title={last ? "A delivery keeps at least one photo" : undefined} onClick={() => void removePhoto(photo.id)}>Remove</button>; })()}
            </li>)}</ul>}
        {data.can_manage && inRecord[0] && <div className="fuel-ledger__invoice-add">
          <InvoicePhotoPicker label="Add delivery photos" name="Delivery invoice" required={false} photos={invoice.photos} onAdd={invoice.add} onRemove={invoice.remove}
            hint="The delivery ticket the truck left. Everyone with Fuel access can see it." />
          {invoice.photos.length > 0 && <button type="button" className="module-button" disabled={busy || invoice.busy} onClick={() => void attach(inRecord[0]?.id ?? "")}>Add to this invoice</button>}
        </div>}
      </section>;
    })}
    <p className="field-note">{data.can_manage ? "Everyone who can see the Fuel page can view the delivery photos. The cost invoice is for owners, partners, managers and the accountant only. Every change is logged." : "Only owners and managers can add or remove photos."}</p>
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
  </dialog>;
}

type EditField = "opening" | "delivered" | "sold" | "closing" | "water";
const EDIT_COLUMNS: readonly (readonly [EditField, keyof LedgerMonth["rows"][number]])[] = [["opening", "a"], ["delivered", "b"], ["sold", "c"], ["closing", "e"], ["water", "h"]];

/**
 * FX-06: the table editor belongs to one location + fuel type + month. Each scope is its own component instance, so
 * switching type or month never carries edits across, and coming back restores that scope's own unsent cells.
 */
function Reconciliation(props: Parameters<typeof ReconciliationScope>[0]) {
  return <ReconciliationScope key={`${locationOf(props.root)}:${props.tab}:${props.month}`} {...props} />;
}

function ReconciliationScope({ root, data, month, tab, tabs, onMonth, onTab, onSaved, onInvoice, fills }: {
  readonly root: string; readonly data: LedgerData; readonly month: string; readonly tab: FuelProduct; readonly tabs: readonly FuelProduct[];
  /** Cells filled from the tank gauge or the register (migration 266). */
  readonly fills: NonNullable<TankGaugeLive["fills"]>;
  readonly onMonth: (month: string) => void; readonly onTab: (product: FuelProduct) => void; readonly onSaved: () => Promise<void>;
  readonly onInvoice: (date: string, product: FuelProduct) => void;
}) {
  const toast = useToast();
  const result = useMemo(() => ledgerMonth(data, tab, month), [data, tab, month]);
  // FX-06: table edits are kept in this app session per product and month; coming back reopens editing.
  const tableKey = formScopeKey(`fuel.table:${tab}-${month}`, { locationId: locationOf(root) });
  const [editing, setEditing] = useState(() => data.can_manage && unsavedForms().some((item) => item.key === tableKey));
  const [edits, setEdits] = useState<Readonly<Record<string, string>>>({});
  // The edits as they are now, for a save that completes later (typing may continue while it is pending).
  const editsNow = useRef(edits);
  useEffect(() => { editsNow.current = edits; }, [edits]);
  const tableForm = useRef<HTMLFormElement>(null);
  const tableKept = useKeptForm(tableForm, { kind: "fuel.table", path: root, record: `${tab}-${month}`, label: `Fuel table (${PRODUCT_LABEL[tab]})` });
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const savedExplanation = data.months.find((item) => item.month.startsWith(month) && item.product === tab)?.explanation ?? "";
  const failed = result.varianceFailed || result.shortageRun;
  const exportUrl = (format: "pdf" | "csv") => `${root}/export?month=${month}&product=${tab}&format=${format}`;

  async function saveEdits() {
    const changes = Object.entries(edits).flatMap(([key, text]) => {
      const [date, field] = key.split("|") as [string, EditField];
      const row = result.rows.find((item) => item.date === date);
      const column = EDIT_COLUMNS.find(([name]) => name === field)?.[1];
      const before = row && column ? row[column] : null;
      const value = parseGallons(text);
      if (value === undefined) return [{ business_date: date, field, value: -1 }];
      return value === before ? [] : [{ business_date: date, field, value }];
    });
    if (changes.some((change) => change.value === -1)) { setMessage("Use whole gallons, for example 6,502."); return; }
    if (changes.length === 0) { tableKept.cancel(); setEditing(false); setEdits({}); return; }
    setBusy(true); setMessage(null); tableKept.session.markSubmitted();
    const sent = edits; // the exact typing this save carries (this scope only: the editor is remounted per product and month)
    try {
      await apiSend(`${root}/table`, "POST", { product: tab, changes }, idempotencyKey("fuel-table"), undefined, undefined, intentFor("fuel.ledger", root));
      tableKept.saved(); // forgets the kept typing only if nothing was typed after the send
      await onSaved();
      // FX-06: cells typed or changed while the save or its refresh was pending stay in the editor, kept and guarded.
      const newer = Object.fromEntries(Object.entries(editsNow.current).filter(([key, text]) => sent[key] !== text));
      setEdits(newer);
      if (Object.keys(newer).length === 0) setEditing(false);
      toast.success("Table saved. Later days were recalculated.");
    }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  const cell = (row: LedgerMonth["rows"][number], field: EditField, column: keyof LedgerMonth["rows"][number]) => {
    const value = row[column] as number | null;
    if (!editing || row.state === "before_start" || row.state === "future") {
      // Red: an owner or manager typed over this number (water is always typed by hand, so it is not marked).
      const edit = data.edits.find((item) => item.business_date === row.date && item.product === tab && item.field === (field === "water" ? "" : field));
      // A cell the server filled from the tank gauge or the register, still holding that number, is tagged instead of red.
      const auto = field === "water" || field === "opening" || edit !== undefined ? undefined
        : fills.find((item) => item.business_date === row.date && item.product === tab && item.field === field && item.value === value);
      const mark = auto === undefined && field !== "water" && (edit !== undefined || row.overridden.includes(column as "a" | "b" | "c" | "e"));
      const hint = edit === undefined ? "Changed by an owner or manager" : `Changed by ${edit.edited_by} on ${stamp(edit.edited_at)}${edit.original === null ? "" : `: was ${gallons(edit.original)}`}`;
      const hasDelivery = field === "delivered" && data.deliveries.some((item) => item.business_date === row.date && item.product === tab);
      const text = `${gallons(value)}${mark ? " ✎" : ""}`;
      if (field === "delivered" && (hasDelivery || mark) && value !== null && (value !== 0 || mark)) {
        return <td className={mark ? "fuel-ledger__overridden" : undefined}><button type="button" className={`fuel-ledger__invoice-link${mark ? " fuel-ledger__invoice-link--edited" : ""}`}
          title={mark ? hint : "Show the invoice"} aria-label={`${shortDate(row.date)} delivered ${gallons(value)}${mark ? ", edited" : ""}: show the invoice`} onClick={() => onInvoice(row.date, tab)}>{text}</button></td>;
      }
      if (auto !== undefined) {
        const from = auto.source === "register" ? "From the register" : "From the tank gauge";
        return <td className="fuel-ledger__auto" title={`${from}. Only an owner or a manager can change it.`}>{text}
          <span className="fuel-ledger__auto-tag" aria-label={from}>{auto.source === "register" ? "REG" : "TG"}</span></td>;
      }
      return <td className={mark ? "fuel-ledger__overridden" : undefined} title={mark ? hint : undefined}>{mark ? <><span className="visually-hidden">Edited: </span>{text}</> : text}</td>;
    }
    const key = `${row.date}|${field}`;
    return <td><input className="fuel-ledger__cell" name={key} inputMode="numeric" aria-label={`${shortDate(row.date)} ${field}`}
      value={edits[key] ?? gallons(value)} onChange={(event) => setEdits((current) => ({ ...current, [key]: event.target.value }))} /></td>;
  };
  return <section className="module-card" aria-labelledby="fuel-rec-h">
    <div className="fuel-ledger__rec-head">
      <div><h2 id="fuel-rec-h">Monthly inventory reconciliation</h2>
        <p className="field-note">Per Maryland standards · filled automatically from the entries above · {data.can_manage ? "use Edit table to change any cell" : "view only; owners and managers can change cells"}</p></div>
      <div className="fuel-ledger__rec-tools">
        <button type="button" className="module-button module-button--secondary fuel-ledger__step" aria-label="Previous month" onClick={() => onMonth(shiftMonth(month, -1))}>‹</button>
        <strong className="fuel-ledger__month">{monthTitle(month)}</strong>
        <button type="button" className="module-button module-button--secondary fuel-ledger__step" aria-label="Next month" disabled={month >= monthOf(data.today)} onClick={() => onMonth(shiftMonth(month, 1))}>›</button>
        <a className="module-button module-button--secondary" href={exportUrl("pdf")} download>Download PDF</a>
        <a className="module-button module-button--secondary" href={exportUrl("csv")} download>Download CSV</a>
        {data.can_manage && !editing && <button type="button" className="module-button" onClick={() => setEditing(true)}>Edit table</button>}
      </div>
    </div>
    <div role="tablist" aria-label="Fuel type" className="fuel-ledger__tabs">
      {tabs.map((product) => <button key={product} type="button" role="tab" aria-selected={product === tab} className="fuel-ledger__tab"
        onClick={() => onTab(product)}>{PRODUCT_LABEL[product]}</button>)}
    </div>
    <p className="field-note">Underlined numbers in column B are deliveries; press one to see its invoice photos. <strong className="fuel-ledger__legend-red">Red ✎</strong> = changed by hand by the owner or a manager; the original entry and the invoice stay on file.</p>
    {editing && <p className="module-message" role="status">Editing {PRODUCT_LABEL[tab]}: change Opening, Delivered, Sold, Closing or Water. Book, Daily and Cumulative follow the formulas. Empty a cell to go back to the calculated value.</p>}
    <form ref={tableForm} aria-label="Fuel table" onSubmit={(event) => { event.preventDefault(); void saveEdits(); }}>
    {editing && <KeptNotice session={tableKept.session} onDiscard={() => { setEdits({}); setEditing(false); setMessage(null); }} />}
    <div className="fuel-ledger__table-wrap">
      <table className="fuel-ledger__table">
        <thead><tr><th scope="col">Date</th><th scope="col">A · Opening</th><th scope="col">B · Delivered (net)</th><th scope="col">C · Gallons sold</th>
          <th scope="col">D · Book inventory (A+B−C)</th><th scope="col">E · Closing inventory</th><th scope="col">F · Daily gain/loss (E−D)</th>
          <th scope="col">G · Cumulative gain/loss</th><th scope="col">H · Water level</th></tr></thead>
        <tbody>{result.rows.map((row) => <tr key={row.date} className={row.date === data.today ? "fuel-ledger__today" : row.state === "future" || row.state === "before_start" ? "fuel-ledger__empty" : undefined}>
          <th scope="row">{shortDate(row.date)}{row.date === data.today ? " · today" : ""}</th>
          {cell(row, "opening", "a")}{cell(row, "delivered", "b")}{cell(row, "sold", "c")}
          <td className="fuel-ledger__calc">{gallons(row.d)}</td>
          {cell(row, "closing", "e")}
          <td className={row.f === null ? undefined : row.f < 0 ? "fuel-ledger__loss" : "fuel-ledger__gain"}>{signed(row.f)}</td>
          <td>{signed(row.g)}</td>
          {cell(row, "water", "h")}
        </tr>)}</tbody>
        <tfoot><tr><th scope="row">Total</th><td /><td>{gallons(result.totalDelivered)}</td><td>J = {gallons(result.j)}</td><td /><td />
          <td>K = {signed(result.k)}</td><td /><td /></tr></tfoot>
      </table>
    </div>
    </form>
    {editing && <div className="fuel-ledger__actions">
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => { tableKept.cancel(); setEditing(false); setEdits({}); }}>Cancel</button>
      <button type="button" className="module-button" disabled={busy} onClick={() => void saveEdits()}>Save table changes</button></div>}
    <div className="fuel-ledger__totals">
      <div className="fuel-ledger__total"><span className="field-note">J · Total gallons sold</span><strong>{gallons(result.j)}</strong></div>
      <div className="fuel-ledger__total"><span className="field-note">L · Allowed variance (J × 0.01 + 130)</span><strong>{gallons(result.l)}</strong></div>
      <div className={`fuel-ledger__total fuel-ledger__check${failed ? " fuel-ledger__check--failed" : ""}`} role={failed ? "alert" : "status"}>
        <span>Check</span>
        <strong>{failed
          ? [result.varianceFailed ? `Over the limit: |K| ${gallons(Math.abs(result.k))} > L ${gallons(result.l)}` : "",
             result.shortageRun ? "7 days of shortages in a row totalling more than 80 gal" : ""].filter(Boolean).join(" · ") + ". Double check all numbers; if still over, call your TM and IPT and explain below."
          : `Within limit: |K| ${gallons(Math.abs(result.k))} ≤ L ${gallons(result.l)}; no 7 days of shortages in a row`}</strong>
      </div>
    </div>
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
    <Explanation key={`${month}:${tab}:${savedExplanation}`} root={root} month={month} product={tab} saved={savedExplanation} canManage={data.can_manage} onSaved={onSaved} />
  </section>;
}

function Explanation({ root, month, product, saved, canManage, onSaved }: {
  readonly root: string; readonly month: string; readonly product: FuelProduct; readonly saved: string; readonly canManage: boolean; readonly onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const [text, setText] = useState(saved), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const explanationForm = useRef<HTMLFormElement>(null);
  const explanationKept = useKeptForm(explanationForm, { kind: "fuel.explanation", path: root, record: `${product}-${month}`, label: "Fuel month explanation" });
  async function save() {
    setBusy(true); setMessage(null); explanationKept.session.markSubmitted();
    try { await apiSend(`${root}/explanation`, "POST", { month, product, explanation: text }, idempotencyKey("fuel-explanation"), undefined, undefined, intentFor("fuel.ledger", root)); explanationKept.saved(); await onSaved(); toast.success("Explanation saved."); }
    catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  if (!canManage) return saved === "" ? null : <div className="fuel-ledger__explanation"><strong>Explanation</strong><p>{saved}</p></div>;
  return <form ref={explanationForm} aria-label="Month explanation" onSubmit={(event) => { event.preventDefault(); if (text !== saved) void save(); }}>
    <KeptNotice session={explanationKept.session} onDiscard={() => { setText(saved); setMessage(null); }} />
    <label className="form-field fuel-ledger__explanation"><span>Explanation (needed when the check fails; owner/manager)</span>
      <textarea name="explanation" rows={3} maxLength={4000} value={text} onChange={(event) => setText(event.target.value)}
        placeholder="If K is over L, or there are 7 days of shortages in a row: double-check the numbers, call your TM and IPT, and explain here." /></label>
    {text !== saved && <div className="fuel-ledger__actions"><button type="button" className="module-button" disabled={busy} onClick={() => void save()}>Save explanation</button></div>}
    {message && <p className="module-message module-message--error" role="alert">{message}</p>}
  </form>;
}
