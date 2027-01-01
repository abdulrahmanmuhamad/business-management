"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CategoryEntries, CategoryKind, CategoryTotals } from "@bm/database";
import { apiGet } from "../module-client-utils";
import { useRefreshSignal } from "../refresh-signal";
import { dayLabel } from "../../lib/pnc-day";
import { moneyText } from "../../lib/transactions-day";
import { categoryHref, entryCount, kindName, periodLabel, periodNames, periodOf, periodProblem, type Period, type PeriodName } from "./model";
import "./categories.css";

const money = (cents: number) => moneyText(BigInt(cents));
const said = (error: unknown, fallback: string) => error instanceof Error && error.message !== "" ? error.message : fallback;

export function CategoriesClient({ locationId, locationName, timezone, today, initial }: {
  readonly locationId: string; readonly locationName: string; readonly timezone: string; readonly today: string;
  readonly initial: { readonly category: string; readonly period: string; readonly from: string; readonly through: string };
}) {
  const [category, setCategory] = useState(initial.category), [period, setPeriod] = useState<Period>(() => periodOf(initial.period, initial.from, initial.through, today));
  const [picked, setPicked] = useState({ from: period.from, through: period.through }), signal = useRefreshSignal();
  const [totals, setTotals] = useState<{ readonly of: string; readonly data: CategoryTotals } | null>(null), [list, setList] = useState<{ readonly of: string; readonly data: CategoryEntries } | null>(null);
  const [problem, setProblem] = useState(""), [more, setMore] = useState(false), turn = useRef(0);
  const url = `/api/v1/locations/${locationId}/categories`, range = `from=${period.from}&through=${period.through}`, wanted = `${category}:${range}`;
  const wrong = period.name === "pick" ? periodProblem(picked.from, picked.through) : "";

  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const [all, one] = await Promise.all([apiGet<CategoryTotals>(`${url}/totals?${range}`), category === "" ? null : apiGet<CategoryEntries>(`${url}/entries?key=${encodeURIComponent(category)}&${range}`)]);
      if (mine !== turn.current) return;
      setTotals({ of: range, data: all }); setList(one === null ? null : { of: wanted, data: one }); setProblem("");
    } catch (error) { if (mine === turn.current) setProblem(said(error, "The categories could not be loaded.")); }
  }, [category, range, url, wanted]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load, signal.tick]);
  useEffect(() => () => { turn.current++; }, []);
  // The address keeps what is shown, so Back from an entry returns to it.
  useEffect(() => {
    const next = category === "" ? `/categories?location=${locationId}&period=${period.name}${period.name === "pick" ? `&${range}` : ""}` : categoryHref(locationId, category, period);
    window.history.replaceState(null, "", next);
  }, [category, locationId, period, range]);

  function choose(name: PeriodName) {
    const next = name === "pick" ? { name, from: period.from, through: period.through } : periodOf(name, "", "", today);
    setPeriod(next); setPicked({ from: next.from, through: next.through });
  }
  function pick(next: { from: string; through: string }) { setPicked(next); if (periodProblem(next.from, next.through) === "") setPeriod({ name: "pick", ...next }); }
  async function loadMore(shown: CategoryEntries) {
    const mine = turn.current; setMore(true);
    try {
      const next = await apiGet<CategoryEntries>(`${url}/entries?key=${encodeURIComponent(category)}&${range}&skip=${shown.items.length}`);
      if (mine === turn.current) { const have = new Set(shown.items.map((item) => item.id)); setList({ of: wanted, data: { ...next, items: [...shown.items, ...next.items.filter((item) => !have.has(item.id))] } }); }
    } catch (error) { setProblem(said(error, "The rest could not be loaded.")); } finally { setMore(false); }
  }

  const data = totals?.of === range ? totals.data : null, entries = list?.of === wanted ? list.data : null, label = periodLabel(period);
  const of = (kind: CategoryKind) => (totals?.data.items ?? []).filter((item) => item.kind === kind);
  const option = (kind: CategoryKind) => of(kind).map((item) => <option key={item.key} value={item.key}>{item.name}{item.removed ? " (removed)" : ""}</option>);
  const card = (kind: CategoryKind, title: string, sum: number) => <section className="tx-card cat-card" aria-label={title}><div className="tx-row"><h2>{title}</h2><strong className="tx-figure">{money(sum)}</strong></div>
    <ul className="cat-rows">{of(kind).filter((item) => !item.removed || item.entries > 0).map((item) => <li key={item.key}><button type="button" onClick={() => { setCategory(item.key); window.scrollTo({ top: 0 }); }}><span><strong>{item.name}{item.removed && <em className="tx-pill">Removed</em>}</strong><small>{entryCount(item.entries)}</small></span>
      <b>{item.cents === null ? "Private" : money(item.cents)}</b></button></li>)}
      {kind === "payout" && data !== null && data.ebt_cents !== null && <li><div><span><strong>EBT</strong><small>From the EBT tab</small></span><b>{money(data.ebt_cents)}</b></div></li>}</ul></section>;

  return <div className="tx-page cat-page">
    <header className="cat-head"><h1>Categories</h1>{totals?.data.can_change === true && <a className="module-button module-button--secondary" href={`/operations?location=${locationId}&module=cash#names-and-alerts`}>Add category</a>}</header>
    <div className="cat-filters"><div className="tx-chips" role="group" aria-label="Period">{periodNames.map(([name, text]) => <button key={name} type="button" className="tx-chip" aria-pressed={period.name === name} onClick={() => choose(name)}>{text}</button>)}</div>
      {period.name === "pick" && <div className="cat-dates"><label className="form-field">From<input type="date" value={picked.from} max={today} onChange={(event) => pick({ ...picked, from: event.target.value })} /></label><label className="form-field">To<input type="date" value={picked.through} max={today} onChange={(event) => pick({ ...picked, through: event.target.value })} /></label></div>}
      {wrong !== "" && <p role="alert" className="field-error">{wrong}</p>}
      <div className="form-field"><label htmlFor="cat-which">Category</label><select id="cat-which" value={category} onChange={(event) => setCategory(event.target.value)}><option value="">All categories</option>
        {category !== "" && !(totals?.data.items ?? []).some((item) => item.key === category) && <option value={category}>{entries?.name ?? "This category"}</option>}
        <optgroup label="Safe drops">{option("safe_drop")}</optgroup><optgroup label="Payouts">{option("payout")}</optgroup></select></div></div>
    {problem !== "" && <section className="tx-card tx-state" role="alert"><strong>{problem}</strong><div className="tx-row"><button type="button" className="module-button module-button--secondary" onClick={() => void load()}>Try again</button>{category !== "" && <button type="button" className="module-button module-button--secondary" onClick={() => { setProblem(""); setCategory(""); }}>All categories</button>}</div></section>}
    {category === "" ? data === null ? problem === "" && <p className="field-note" role="status">Loading categories…</p>
      : <><p className="cat-when">{label} · {locationName}</p><div className="cat-cards">{card("safe_drop", "Safe drops", data.safe_drops_cents)}{card("payout", "Payouts", data.payouts_cents)}</div>
        {data.items.some((item) => item.cents === null) && <p className="tx-small">{data.items.find((item) => item.cents === null)?.name} amounts are private and not in the total.</p>}</>
      : entries === null ? problem === "" && <p className="field-note" role="status">Loading entries…</p> : one(entries)}
  </div>;

  function one(shown: CategoryEntries) {
    return <><section className="tx-card" aria-label={shown.name}><span className="tx-small">{shown.name}{shown.removed ? " (removed)" : ""} · {kindName(shown.kind)} · {label}</span><strong className="tx-figure">{shown.hidden ? "Private" : money(shown.cents)}</strong><span className="tx-small">{entryCount(shown.entries)}</span></section>
      {shown.hidden ? <p className="tx-small">Only people who may see pay can see these entries.</p> : shown.items.length === 0 ? <p className="field-note">Nothing was recorded here in this period.</p>
        : <><ul className="tx-list cat-entries" aria-label="Entries">{shown.items.map((item) => <li key={item.id}><a href={`/operations?location=${locationId}&date=${item.date}&module=cash&open=${shown.kind}:${item.id}`}>
          <span className="tx-row"><strong>{dayLabel(item.date)}{item.date.slice(0, 4) === today.slice(0, 4) ? "" : `, ${item.date.slice(0, 4)}`}</strong><strong className="tx-money">{shown.kind === "payout" ? "−" : ""}{money(item.cents)}</strong></span>
          <small>{[new Date(item.occurred_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: timezone }), item.for_person === null ? item.by : `For ${item.for_person} · entered by ${item.by}`, item.payee, item.method, item.photos === 0 ? null : "Photo"].filter(Boolean).join(" · ")}</small></a></li>)}</ul>
          {shown.items.length < shown.entries && <button type="button" className="module-button module-button--secondary" disabled={more} onClick={() => void loadMore(shown)}>{more ? "Loading…" : `Show more (${shown.items.length} of ${shown.entries})`}</button>}
          <p className="tx-small">Tap an entry to open it, with its photo and changes.</p></>}</>;
  }
}
