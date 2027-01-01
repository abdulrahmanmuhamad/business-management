"use client";

import { useState } from "react";
import type { AccountantPayout, AccountantPayouts } from "@bm/database";
import { count, dayText, usd } from "../../../lib/accountant-view";

/** `category:<name>`: a category a store added; the same name at several stores is one filter. */
type Kind = "all" | "vendor" | "pay" | "owner" | `category:${string}`;
const purposeOf: Readonly<Record<string, AccountantPayout["purpose"]>> = { vendor: "Vendor", pay: "Payroll", owner: "Owner Expense" };
const same = (a: string | null | undefined, b: string) => (a ?? "").toLowerCase() === b.toLowerCase();
const isKind = (p: AccountantPayout, k: Kind) => k === "all" || (k.startsWith("category:") ? same(p.category_name, k.slice(9)) : p.purpose === purposeOf[k]);
const kindText = (p: AccountantPayout) => p.purpose === "Vendor" ? (p.other ? "Vendor · Other" : "Vendor") : p.purpose === "Payroll" ? "Employee pay" : p.purpose === "Owner Expense" ? "Owner expense" : p.category_name ?? "Other";
const paidBy = (p: AccountantPayout) => p.method === "Check" ? `Check${p.check_number ? ` #${p.check_number}` : ""}` : "Cash";

/** The payouts table, its filters and the selected payout (canvas "Payouts"). Filters work on the loaded period. */
export function PayoutsClient({ data, initialKind, initialRecord, vendorsHref }: {
  readonly data: AccountantPayouts; readonly initialKind: Kind; readonly initialRecord: string | null; readonly vendorsHref: string;
}) {
  const [kind, setKind] = useState<Kind>(initialKind === "pay" && !data.pay_allowed ? "all" : initialKind);
  const [vendor, setVendor] = useState(""), [method, setMethod] = useState(""), [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(initialRecord ?? data.items[0]?.record_id ?? null);
  const name = new Map(data.locations.map(l => [l.id, l.name]));
  const vendors = [...new Set(data.items.filter(p => p.purpose === "Vendor").map(p => p.paid_to))].sort((a, b) => a.localeCompare(b));
  const needle = search.trim().toLowerCase();
  const shown = data.items.filter(p => isKind(p, kind)
    && (vendor === "" || (p.purpose === "Vendor" && p.paid_to === vendor)) && (method === "" || p.method === method)
    && (needle === "" || p.paid_to.toLowerCase().includes(needle) || (p.invoice_number ?? "").toLowerCase().includes(needle) || (p.note ?? "").toLowerCase().includes(needle)));
  const n = (k: Kind) => data.items.filter(p => isKind(p, k)).length;
  const pick = shown.find(p => p.record_id === selected) ?? data.items.find(p => p.record_id === selected) ?? null;
  const filters: [Kind, string][] = [["all", "All"], ["vendor", "Vendors"], ...(data.pay_allowed ? [["pay", "Employee pay"] as [Kind, string]] : []), ["owner", "Owner expenses"],
    ...[...new Map(data.items.filter(p => p.category_name).map(p => [(p.category_name ?? "").toLowerCase(), p.category_name ?? ""]))].sort((a, b) => a[0].localeCompare(b[0])).map(([, label]) => [`category:${label}`, label] as [Kind, string])];
  const others = data.vendors_year.filter(v => v.other);
  const year = [...data.vendors_year.filter(v => !v.other).map(v => ({ name: v.name, cents: v.cents })),
    ...(others.length > 0 ? [{ name: "\"Other\" (not in list)", cents: others.reduce((t, v) => t + v.cents, 0) }] : [])];
  return <>
    {data.pay_allowed ? null : <p className="acct-small acct-muted" role="note">Employee pay payouts are not shown: your access does not include Employee pay.</p>}
    <div className="acct-filters">
      {filters.map(([k, label]) => <button key={k} type="button" className="acct-filter" aria-pressed={same(kind, k)} onClick={() => setKind(k)}>{label} · {count(n(k))}</button>)}
      <select aria-label="Vendor" value={vendor} onChange={e => setVendor(e.target.value)}><option value="">Any vendor</option>{vendors.map(v => <option key={v}>{v}</option>)}</select>
      <select aria-label="Paid by" value={method} onChange={e => setMethod(e.target.value)}><option value="">Cash or check</option><option>Cash</option><option>Check</option></select>
      <input type="search" aria-label="Search vendor or invoice" placeholder="Vendor or invoice #" value={search} onChange={e => setSearch(e.target.value)} />
    </div>
    <div className="acct-split">
      <div className="acct-table-card">
        <table className="acct-payouts">
          <thead><tr><th scope="col">Date</th><th scope="col">Location</th><th scope="col">Paid to</th><th scope="col">Note</th><th scope="col">Invoice</th><th scope="col">Paid by</th><th scope="col" className="num">Amount</th><th scope="col">Receipt</th></tr></thead>
          <tbody>
            {shown.map(p => <tr key={p.record_id} aria-selected={p.record_id === pick?.record_id} onClick={() => setSelected(p.record_id)}>
              <td style={{ whiteSpace: "nowrap" }}>{dayText(p.date, false)}</td>
              <td>{name.get(p.location_id)}</td>
              <td><div className="acct-to">{p.paid_to}</div><div className="acct-kind">{kindText(p)}</div></td>
              <td className="acct-note-cell">{p.note ?? ""}</td>
              <td className="acct-nowrap">{p.invoice_number ?? "—"}</td>
              <td style={{ whiteSpace: "nowrap" }}>{paidBy(p)}</td>
              <td className="num" style={{ fontWeight: 600 }}>{usd(p.amount_cents)}</td>
              <td>{data.photos_allowed && p.photos.length > 0
                ? <button type="button" className="acct-link" onClick={event => { event.stopPropagation(); setSelected(p.record_id); }}>{p.photos.length} photo{p.photos.length === 1 ? "" : "s"}</button>
                : "—"}</td>
            </tr>)}
            {shown.length === 0 ? <tr><td colSpan={8} className="acct-muted">No payouts match.</td></tr> : null}
          </tbody>
          <tfoot><tr><td colSpan={6}>{count(shown.length)} payout{shown.length === 1 ? "" : "s"} · fuel is never paid here</td><td className="num">{usd(shown.reduce((t, p) => t + p.amount_cents, 0))}</td><td /></tr></tfoot>
        </table>
      </div>
      {pick ? <aside className="acct-aside" aria-label="Selected payout">
        <div className="acct-aside__head"><h2>{pick.paid_to}</h2><span className="num">{usd(pick.amount_cents)}</span></div>
        {data.photos_allowed ? pick.photos.length > 0
          ? <div className="acct-photos">{pick.photos.map((id, i) => <a key={id} className="acct-photo" href={`/api/v1/accountant/photos/${id}`} target="_blank" rel="noreferrer" style={{ flex: "1 1 100%" }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- private photo stream */}
            <img src={`/api/v1/accountant/photos/${id}?thumb=1`} alt={`Receipt photo ${i + 1} · tap to zoom`} /></a>)}</div>
          : <div className="acct-photo acct-photo--none" role="img" aria-label="No receipt photo">No receipt photo</div> : null}
        <dl className="acct-dl">
          <dt>Location</dt><dd>{name.get(pick.location_id)}</dd>
          <dt>Date</dt><dd>{dayText(pick.date)}</dd>
          <dt>Note</dt><dd>{pick.note ?? "—"}</dd>
          <dt>Invoice</dt><dd>{pick.invoice_number ?? "—"}</dd>
          <dt>Paid by</dt><dd>{paidBy(pick)}</dd>
          <dt>Recorded by</dt><dd>{pick.recorded_by ?? "—"}</dd>
        </dl>
        {pick.change ? <div className="acct-changed">Changed {pick.change.when.split(",")[0]} after {new Date(`${pick.change.month}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long" })} closed: {pick.change.before} → {pick.change.after}.{pick.change.why ? ` Reason: "${pick.change.why}"` : ""}</div> : null}
      </aside> : null}
    </div>
    <section className="acct-vendors" aria-labelledby="vt">
      <div className="acct-vendors__head"><h2 id="vt">Paid per vendor · {data.year} so far</h2><a href={vendorsHref}>Download for 1099s</a></div>
      {year.length > 0 ? <div className="acct-vendors__grid">{year.map(v => <div key={v.name}><div className="acct-muted">{v.name}</div><div className="num">{usd(v.cents)}</div></div>)}</div>
        : <p className="acct-note" style={{ marginTop: 12 }}>No vendor payouts this year yet.</p>}
    </section>
  </>;
}
