"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { apiGet, apiSend, idempotencyKey, today } from "../module-client-utils";
import { KeptNotice, useKeptState } from "../form-session";
import { csvPlain, csvText } from "../../lib/csv-text";

/**
 * Vendors (owner, 14 Nov 2026). One list of vendors for the whole business with what was paid to each in a period
 * (this month by default). Add a vendor to one, several or all of your locations at once; rename, change locations,
 * archive or delete. A vendor added here shows in the payout list of every location it is linked to.
 */
interface Place { readonly id: string; readonly name: string }
interface Vendor {
  readonly id: string; readonly name: string; readonly version: number; readonly archived: boolean; readonly locations: readonly Place[];
  readonly other_locations: boolean; readonly paid_cents: number; readonly payouts: number; readonly cash_cents: number; readonly check_cents: number;
  readonly last_paid: string | null; readonly can_change: boolean; readonly can_delete: boolean;
}
interface Other { readonly name: string; readonly paid_cents: number; readonly payouts: number; readonly cash_cents: number; readonly check_cents: number; readonly last_paid: string | null; readonly locations: readonly Place[] }
interface Totals { readonly paid_cents: number; readonly payouts: number; readonly cash_cents: number; readonly check_cents: number }
interface Directory {
  readonly owner: boolean; readonly locations: readonly (Place & { readonly can_manage: boolean })[]; readonly from: string; readonly through: string;
  readonly vendors: readonly Vendor[]; readonly others: readonly Other[]; readonly totals: Totals;
}
interface Detail {
  readonly name: string; readonly truncated: boolean;
  readonly payouts: readonly { readonly record_id: string; readonly date: string; readonly location_id: string; readonly location_name: string; readonly method: string;
    readonly check_number: string | null; readonly invoice_number: string | null; readonly amount_cents: number }[];
  readonly by_location: readonly { readonly location_id: string; readonly location_name: string; readonly amount_cents: number }[];
  readonly totals: { readonly amount_cents: number; readonly payouts: number };
}
interface Summary { readonly id: string; readonly name: string; readonly archived: boolean; readonly location_ids: readonly string[] }
interface SaveResult { readonly status: "created" | "linked" | "saved" | "exists" | "archived"; readonly vendor: Summary }
type Row = { readonly kind: "vendor"; readonly vendor: Vendor } | { readonly kind: "other"; readonly other: Other };

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const shortDay = (date: string | null) => date === null ? "—" : new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const fullDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const periodFor = (kind: "this" | "last") => {
  const now = today(), first = `${now.slice(0, 8)}01`;
  if (kind === "this") return { from: first, through: now };
  const lastEnd = addDays(first, -1);
  return { from: `${lastEnd.slice(0, 8)}01`, through: lastEnd };
};
const where = (places: readonly Place[], all: number) => places.length === 0 ? "—" : places.length > 1 && places.length === all ? `All ${all} locations` : places.map((place) => place.name).join(" · ");

function csv(data: Directory): string {
  // Names and places are typed by people (audit SEC209-01); the amounts and dates are numbers.
  const quote = (value: string, column: number) => column <= 2 ? csvText(value) : csvPlain(value);
  const dollars = (cents: number) => (cents / 100).toFixed(2);
  const lines = [["Vendor", "In list", "Locations", "Paid", "Payouts", "Cash", "Check", "Last paid"].join(",")];
  for (const vendor of data.vendors) lines.push([vendor.name + (vendor.archived ? " (archived)" : ""), "yes", vendor.locations.map((place) => place.name).join(" / "), dollars(vendor.paid_cents),
    String(vendor.payouts), dollars(vendor.cash_cents), dollars(vendor.check_cents), vendor.last_paid ?? ""].map(quote).join(","));
  for (const other of data.others) lines.push([other.name, "no", other.locations.map((place) => place.name).join(" / "), dollars(other.paid_cents), String(other.payouts),
    dollars(other.cash_cents), dollars(other.check_cents), other.last_paid ?? ""].map(quote).join(","));
  lines.push(["Total", "", "", dollars(data.totals.paid_cents), String(data.totals.payouts), dollars(data.totals.cash_cents), dollars(data.totals.check_cents), ""].join(","));
  return lines.join("\n");
}

function Dialog({ title, sub, onClose, children }: { readonly title: string; readonly sub?: string; readonly onClose: () => void; readonly children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="fuel-ledger__dialog pnc-dialog" aria-labelledby="vendors-dialog-h" onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="fuel-ledger__dialog-head">
      <div><h2 id="vendors-dialog-h">{title}</h2>{sub && <p className="field-note">{sub}</p>}</div>
      <button type="button" className="module-button module-button--secondary fuel-ledger__close" aria-label="Close" onClick={onClose}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
      </button>
    </div>
    {children}
  </dialog>;
}

export function VendorsClient() {
  const first = periodFor("this");
  const [preset, setPreset] = useState<"this" | "last" | "custom">("this");
  const [from, setFrom] = useState(first.from), [through, setThrough] = useState(first.through);
  const [location, setLocation] = useState(""), [archived, setArchived] = useState(false), [search, setSearch] = useState(""), [sort, setSort] = useState<"paid" | "name">("paid");
  const [data, setData] = useState<Directory | null>(null), [failed, setFailed] = useState<string | null>(null), [message, setMessage] = useState<string | null>(null);
  const [form, setForm] = useState<{ readonly vendor: Vendor | null; readonly name: string } | null>(null), [detail, setDetail] = useState<Row | null>(null);
  const ticket = useRef(0);
  const query = useMemo(() => new URLSearchParams({ from, through, ...(location ? { location } : {}), ...(archived ? { archived: "1" } : {}) }).toString(), [from, through, location, archived]);
  const load = useCallback(async () => {
    const mine = ++ticket.current;
    try { const next = await apiGet<Directory>(`/api/v1/vendor-directory?${query}`); if (mine === ticket.current) { setData(next); setFailed(null); } }
    catch (error) { if (mine === ticket.current) setFailed(errorText(error)); }
  }, [query]);
  useEffect(() => { const handle = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(handle); }, [load]);

  const rows = useMemo<Row[]>(() => {
    if (data === null) return [];
    const needle = search.trim().toLocaleLowerCase();
    const all: Row[] = [...data.vendors.map((vendor): Row => ({ kind: "vendor", vendor })), ...data.others.map((other): Row => ({ kind: "other", other }))]
      .filter((row) => needle === "" || (row.kind === "vendor" ? row.vendor.name : row.other.name).toLocaleLowerCase().includes(needle));
    const paid = (row: Row) => row.kind === "vendor" ? row.vendor.paid_cents : row.other.paid_cents, name = (row: Row) => row.kind === "vendor" ? row.vendor.name : row.other.name;
    return all.sort((a, b) => sort === "paid" ? paid(b) - paid(a) || name(a).localeCompare(name(b)) : name(a).localeCompare(name(b)));
  }, [data, search, sort]);

  if (failed !== null && data === null) return <p className="module-message module-message--error" role="alert">{failed}</p>;
  if (data === null) return <p className="field-note">Loading vendors…</p>;
  const manageable = data.locations.filter((place) => place.can_manage);
  const mayEdit = (vendor: Vendor) => vendor.locations.some((place) => manageable.some((mine) => mine.id === place.id));
  const periodLabel = `${shortDay(data.from)} – ${shortDay(data.through)}`;
  const download = () => {
    const url = URL.createObjectURL(new Blob([csv(data)], { type: "text/csv" }));
    const link = document.createElement("a"); link.href = url; link.download = `vendors-${data.from}-to-${data.through}.csv`; link.click(); URL.revokeObjectURL(url);
  };
  const changed = async (text: string) => { setMessage(text); setForm(null); setDetail(null); await load(); };
  const pick = (kind: "this" | "last" | "custom") => {
    setPreset(kind);
    if (kind !== "custom") { const next = periodFor(kind); setFrom(next.from); setThrough(next.through); }
  };

  return <section className="vendors module-stack" aria-label="Vendors">
    <div className="pnc-days__head">
      <div><h1>Vendors</h1><p className="field-note">One list for your whole business. A vendor shows in the payout list of every location it is added to.</p></div>
      {manageable.length > 0 && <button type="button" className="module-button pnc-days__add" onClick={() => { setMessage(null); setForm({ vendor: null, name: "" }); }}>Add vendor</button>}
    </div>
    {message && <p className="module-message" role="status">{message}</p>}
    {manageable.length === 0 && <p className="module-message" role="status">You can see vendors here, but you don&apos;t have vendor settings authority at your locations yet. Ask the owner.</p>}
    <div className="module-card vendors-filters">
      <label className="form-field"><span>Location</span><select value={location} onChange={(event) => setLocation(event.target.value)}>
        <option value="">{data.locations.length > 1 ? `All my locations (${data.locations.length})` : data.locations[0]?.name ?? "All my locations"}</option>
        {data.locations.length > 1 && data.locations.map((place) => <option key={place.id} value={place.id}>{place.name}</option>)}</select></label>
      <label className="form-field"><span>Period</span><select value={preset} onChange={(event) => pick(event.target.value as "this" | "last" | "custom")}>
        <option value="this">This month</option><option value="last">Last month</option><option value="custom">Choose dates…</option></select></label>
      {preset === "custom" && <><label className="form-field"><span>From</span><input type="date" value={from} max={through} onChange={(event) => event.target.value && setFrom(event.target.value)} /></label>
        <label className="form-field"><span>To</span><input type="date" value={through} min={from} onChange={(event) => event.target.value && setThrough(event.target.value)} /></label></>}
      <label className="form-field vendors-filters__search"><span>Search</span><input type="search" value={search} placeholder="Vendor name" onChange={(event) => setSearch(event.target.value)} /></label>
      <label className="vendors-filters__check"><input type="checkbox" checked={archived} onChange={(event) => setArchived(event.target.checked)} /> Show archived</label>
    </div>
    <div className="pnc-stats" aria-label={`Paid to vendors, ${periodLabel}`}>
      <div><span>Paid to vendors, {periodLabel}</span><strong>{money(data.totals.paid_cents)}</strong></div>
      <div><span>Payouts</span><strong>{data.totals.payouts}</strong></div>
      <div><span>Cash / Check</span><strong className="pnc-stats__days">{money(data.totals.cash_cents)} / {money(data.totals.check_cents)}</strong></div>
    </div>
    {rows.length === 0 ? <p className="field-note">{data.vendors.length + data.others.length === 0 ? "No vendors yet. Add the first one." : "No vendor matches your search."}</p> : <div className="pnc-table-wrap">
      <table className="vendors-table pnc-table">
        <caption className="visually-hidden">Vendors and what was paid, {periodLabel}</caption>
        <thead><tr><th scope="col"><button type="button" className="vendors-sort" aria-pressed={sort === "name"} onClick={() => setSort("name")}>Vendor{sort === "name" ? " ↑" : ""}</button></th><th scope="col">Locations</th>
          <th scope="col" className="pnc-num"><button type="button" className="vendors-sort" aria-pressed={sort === "paid"} onClick={() => setSort("paid")}>Paid{sort === "paid" ? " ↓" : ""}</button></th>
          <th scope="col" className="pnc-num">Payouts</th><th scope="col" className="pnc-num">Cash</th><th scope="col" className="pnc-num">Check</th><th scope="col">Last paid</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
        <tbody>{rows.map((row) => {
          const item = row.kind === "vendor" ? row.vendor : row.other, key = row.kind === "vendor" ? row.vendor.id : `other:${row.other.name.toLowerCase()}`;
          return <tr key={key} className={row.kind === "other" ? "vendors-row--other" : row.vendor.archived ? "vendors-row--archived" : ""}>
            <th scope="row"><button type="button" className="pnc-row__open" onClick={() => setDetail(row)} aria-label={`${item.name}: payouts`}>{item.name}</button>
              {row.kind === "other" && <span className="pnc-badge pnc-badge--explained vendors-badge">Not in list</span>}
              {row.kind === "vendor" && row.vendor.archived && <span className="pnc-badge pnc-badge--open vendors-badge">Archived</span>}
              <small className="vendors-row__phone">{item.payouts} {item.payouts === 1 ? "payout" : "payouts"} · {item.last_paid ? `last ${shortDay(item.last_paid)}` : "none in this period"}</small></th>
            <td data-label="Locations" className="vendors-row__where">{where(item.locations, data.locations.length)}{row.kind === "vendor" && row.vendor.other_locations ? " + others" : ""}</td>
            <td data-label="Paid" className="pnc-num"><strong>{money(item.paid_cents)}</strong></td>
            <td data-label="Payouts" className="pnc-num">{item.payouts}</td>
            <td data-label="Cash" className="pnc-num">{money(item.cash_cents)}</td>
            <td data-label="Check" className="pnc-num">{money(item.check_cents)}</td>
            <td data-label="Last paid">{shortDay(item.last_paid)}</td>
            <td className="vendors-row__actions">{row.kind === "vendor"
              ? mayEdit(row.vendor) && <button type="button" className="text-link vendors-link" onClick={() => { setMessage(null); setForm({ vendor: row.vendor, name: row.vendor.name }); }}>Edit<span className="visually-hidden"> {row.vendor.name}</span></button>
              : manageable.length > 0 && <button type="button" className="text-link vendors-link" onClick={() => { setMessage(null); setForm({ vendor: null, name: row.other.name }); }}>Save as vendor<span className="visually-hidden"> {row.other.name}</span></button>}</td>
          </tr>;
        })}</tbody>
        <tfoot><tr><th scope="row" colSpan={2}>Total</th><td className="pnc-num">{money(data.totals.paid_cents)}</td><td className="pnc-num">{data.totals.payouts}</td>
          <td className="pnc-num">{money(data.totals.cash_cents)}</td><td className="pnc-num">{money(data.totals.check_cents)}</td><td /><td /></tr></tfoot>
      </table>
    </div>}
    <p className="field-note">Counts Vendor payouts only (not employee payments or owner expenses); cancelled payouts are left out. “Not in list” rows are payouts typed as Other, grouped by name.
      {" "}<button type="button" className="text-link pnc-days__csv" onClick={download}>Download CSV</button></p>
    {form !== null && <VendorForm key={form.vendor?.id ?? `new:${form.name}`} data={data} manageable={manageable} vendor={form.vendor} initialName={form.name} onClose={() => setForm(null)} onDone={changed} />}
    {detail !== null && <VendorDetail row={detail} query={{ from: data.from, through: data.through, location }} periodLabel={periodLabel} canEdit={detail.kind === "vendor" ? mayEdit(detail.vendor) : manageable.length > 0}
      onClose={() => setDetail(null)} onEdit={() => { setForm(detail.kind === "vendor" ? { vendor: detail.vendor, name: detail.vendor.name } : { vendor: null, name: detail.other.name }); setDetail(null); }} />}
  </section>;
}

function VendorForm({ data, manageable, vendor, initialName, onClose, onDone }: {
  readonly data: Directory; readonly manageable: readonly Place[]; readonly vendor: Vendor | null; readonly initialName: string;
  readonly onClose: () => void; readonly onDone: (text: string) => Promise<void>;
}) {
  const linked = new Set(vendor?.locations.map((place) => place.id) ?? []);
  const [name, setName] = useState(initialName);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(vendor === null ? manageable.map((place) => place.id) : manageable.filter((place) => linked.has(place.id)).map((place) => place.id)));
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), [taken, setTaken] = useState<Summary | null>(null);
  const [confirming, setConfirming] = useState<"archive" | "delete" | null>(null);
  // FX-06: Close and Escape keep the name and the chosen locations for this vendor in this app session (opening it again brings
  // them back; the leave guard asks); a confirmed save or Discard clears them.
  const [start] = useState(() => ({ name: initialName, chosen: [...chosen].sort() }));
  const kept = useKeptState({ kind: "vendors.form", path: "", record: vendor?.id ?? `new:${initialName}`, label: vendor === null ? "New vendor" : `Vendor ${vendor.name}`,
    value: { name, chosen: [...chosen].sort() }, initial: start, restore: (value) => { setName(value.name); setChosen(new Set(value.chosen)); } });
  const renameLocked = vendor !== null && !vendor.can_change;
  const everyone = manageable.length > 0 && manageable.every((place) => chosen.has(place.id));
  const toggle = (id: string) => setChosen((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const names = (ids: readonly string[]) => data.locations.filter((place) => ids.includes(place.id)).map((place) => place.name).join(", ") || "other locations";

  async function send(join: boolean) {
    if (name.trim() === "") return setProblem("Enter the vendor name.");
    if (vendor === null && chosen.size === 0) return setProblem("Pick at least one location.");
    setBusy(true); setProblem(null); kept.markSubmitted();
    try {
      const result = await apiSend<SaveResult>("/api/v1/vendor-directory", "POST", { vendor_id: vendor?.id ?? null, name: name.trim(), location_ids: [...chosen], join_existing: join }, idempotencyKey("vendor-save"));
      if (result.status === "exists") { setTaken(result.vendor); return; }
      if (result.status === "archived") { setTaken(null); setProblem(`“${result.vendor.name}” is archived. Tick “Show archived” and restore it from there.`); return; }
      kept.confirmSaved();
      await onDone(result.status === "created" ? `Vendor “${result.vendor.name}” added.` : result.status === "linked" ? `“${result.vendor.name}” added to the locations you picked.` : "Vendor saved.");
    } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  }
  async function archive(value: boolean) {
    if (vendor === null) return;
    setBusy(true); setProblem(null);
    try { await apiSend("/api/v1/vendor-directory/archive", "POST", { vendor_id: vendor.id, archive: value }, idempotencyKey("vendor-archive")); await onDone(value ? `“${vendor.name}” archived. It no longer shows in the payout list.` : `“${vendor.name}” restored.`); }
    catch (error) { setProblem(errorText(error)); setConfirming(null); } finally { setBusy(false); }
  }
  async function remove() {
    if (vendor === null) return;
    setBusy(true); setProblem(null);
    try { await apiSend("/api/v1/vendor-directory/delete", "POST", { vendor_id: vendor.id }, idempotencyKey("vendor-delete")); await onDone(`“${vendor.name}” deleted.`); }
    catch (error) { setProblem(errorText(error)); setConfirming(null); } finally { setBusy(false); }
  }

  return <Dialog title={vendor === null ? "Add vendor" : `Edit ${vendor.name}`} onClose={onClose}>
    <form className="module-stack" onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void send(false); }}>
      <KeptNotice session={kept} />
      <label className="form-field"><span>Vendor name</span><input value={name} readOnly={renameLocked} maxLength={200} required onChange={(event) => { setName(event.target.value); setTaken(null); }} /></label>
      {vendor !== null && !renameLocked && <p className="field-note">Renaming also changes the name on old payouts.</p>}
      {renameLocked && <p className="field-note">Used at a location you don&apos;t manage, so only the owner can rename, archive or delete it. You can still choose where it is used at your locations.</p>}
      <fieldset className="vendors-locations">
        <legend>{data.owner ? "Locations" : "Your locations"}</legend>
        {manageable.length > 1 && <label className="vendors-locations__row"><input type="checkbox" checked={everyone} onChange={(event) => setChosen(event.target.checked ? new Set(manageable.map((place) => place.id)) : new Set())} /> <strong>All my locations</strong></label>}
        {manageable.map((place) => <label key={place.id} className="vendors-locations__row"><input type="checkbox" checked={chosen.has(place.id)} onChange={() => toggle(place.id)} /> {place.name}</label>)}
        {vendor !== null && vendor.locations.filter((place) => !manageable.some((mine) => mine.id === place.id)).map((place) => <label key={place.id} className="vendors-locations__row"><input type="checkbox" checked disabled /> {place.name} <small>(not yours to change)</small></label>)}
      </fieldset>
      {taken !== null && <div className="pnc-result pnc-result--warn" role="alert">
        <strong>“{taken.name}” already exists</strong>
        <p>It is used at {names(taken.location_ids)}. Add it to {chosen.size === 0 ? "your locations" : names([...chosen])} instead of making a second one?</p>
        <div className="fuel-ledger__actions pnc-result__actions">
          <button type="button" className="module-button" disabled={busy || chosen.size === 0} onClick={() => void send(true)}>Add to {chosen.size === 0 ? "my locations" : names([...chosen])}</button>
          <button type="button" className="module-button module-button--secondary" onClick={() => setTaken(null)}>Change the name</button>
        </div>
      </div>}
      {problem && <p className="module-message module-message--error" role="alert">{problem}</p>}
      <div className="fuel-ledger__actions"><button type="submit" className="module-button" disabled={busy}>{vendor === null ? "Add vendor" : "Save vendor"}</button></div>
    </form>
    {vendor !== null && vendor.can_change && <section className="pnc-section vendors-danger" aria-label="Archive or delete">
      {vendor.archived
        ? <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void archive(false)}>Restore vendor</button>
        : vendor.can_delete
          ? confirming === "delete"
            ? <div className="fuel-ledger__actions"><button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void remove()}>Yes, delete {vendor.name}</button><button type="button" className="module-button module-button--secondary" onClick={() => setConfirming(null)}>Keep it</button></div>
            : <button type="button" className="module-button module-button--secondary" onClick={() => setConfirming("delete")}>Delete vendor</button>
          : confirming === "archive"
            ? <div className="fuel-ledger__actions"><button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void archive(true)}>Yes, archive {vendor.name}</button><button type="button" className="module-button module-button--secondary" onClick={() => setConfirming(null)}>Keep it</button></div>
            : <button type="button" className="module-button module-button--secondary" onClick={() => setConfirming("archive")}>Archive vendor</button>}
      <p className="field-note">{vendor.archived ? "Archived: hidden from the payout list. Old payouts keep the name."
        : vendor.can_delete ? "No payouts yet, so it can be deleted for good."
        : "This vendor has payouts, so it is archived instead of deleted: it leaves the payout list and old payouts keep its name. You can restore it from “Show archived”."}</p>
    </section>}
  </Dialog>;
}

function VendorDetail({ row, query, periodLabel, canEdit, onClose, onEdit }: {
  readonly row: Row; readonly query: { readonly from: string; readonly through: string; readonly location: string }; readonly periodLabel: string;
  readonly canEdit: boolean; readonly onClose: () => void; readonly onEdit: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null), [failed, setFailed] = useState<string | null>(null), [all, setAll] = useState(false);
  const name = row.kind === "vendor" ? row.vendor.name : row.other.name;
  useEffect(() => {
    const parameters = new URLSearchParams({ from: query.from, through: query.through, ...(query.location ? { location: query.location } : {}),
      ...(row.kind === "vendor" ? { vendor_id: row.vendor.id } : { other: row.other.name }) });
    let live = true;
    void apiGet<Detail>(`/api/v1/vendor-directory/payouts?${parameters}`).then((value) => { if (live) setDetail(value); }).catch((error) => { if (live) setFailed(errorText(error)); });
    return () => { live = false; };
  }, [row, query.from, query.through, query.location]);
  const shown = detail === null ? [] : all ? detail.payouts : detail.payouts.slice(0, 5);
  return <Dialog title={name} sub={`${periodLabel}${row.kind === "other" ? " · typed as Other, not in the vendor list" : ""}`} onClose={onClose}>
    {failed && <p className="module-message module-message--error" role="alert">{failed}</p>}
    {detail === null && !failed && <p className="field-note">Loading payouts…</p>}
    {detail !== null && <>
      <div className="pnc-trio" aria-label="Totals"><div><span>Paid</span><strong>{money(detail.totals.amount_cents)}</strong></div><div><span>Payouts</span><strong>{detail.totals.payouts}</strong></div>
        <div><span>Average</span><strong>{detail.totals.payouts === 0 ? "—" : money(Math.round(detail.totals.amount_cents / detail.totals.payouts))}</strong></div></div>
      <section className="pnc-section" aria-label="Payouts"><h3>Payouts</h3>
        {detail.payouts.length === 0 ? <p className="field-note">No payouts in this period.</p> : <ul className="vendors-payouts">
          {shown.map((payout) => <li key={payout.record_id}><span><strong>{fullDay(payout.date)}</strong><small>{payout.location_name} · {payout.method}{payout.check_number ? ` #${payout.check_number}` : ""}{payout.invoice_number ? ` · Inv. ${payout.invoice_number}` : ""}</small></span><strong>{money(payout.amount_cents)}</strong></li>)}
        </ul>}
        {!all && detail.payouts.length > 5 && <button type="button" className="module-button module-button--secondary" onClick={() => setAll(true)}>Show all {detail.payouts.length}{detail.truncated ? "+" : ""}</button>}
        {detail.truncated && all && <p className="field-note">Showing the latest 300 payouts. The totals above include all of them.</p>}
      </section>
      {detail.by_location.length > 1 && <section className="pnc-section" aria-label="By location"><h3>By location</h3>
        <ul className="pnc-drops">{detail.by_location.map((place) => <li key={place.location_id}><span>{place.location_name}</span><span>{money(place.amount_cents)}</span></li>)}</ul></section>}
    </>}
    {canEdit && <div className="fuel-ledger__actions"><button type="button" className="module-button module-button--secondary" onClick={onEdit}>{row.kind === "vendor" ? "Edit vendor" : "Save as vendor"}</button></div>}
  </Dialog>;
}
