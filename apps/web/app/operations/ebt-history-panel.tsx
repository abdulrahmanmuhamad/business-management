"use client";

import { useEffect, useMemo, useState } from "react";
import { apiGet } from "../module-client-utils";
import { csvText } from "../../lib/csv-text";

/**
 * EBT history (owners and managers, 14 Nov 2026): EBT by month with a line per shift that can be switched on and off,
 * a comparison of chosen months, and a table of every month (each shift, total, shifts with nothing entered).
 */
interface HistoryData {
  readonly today: string; readonly first_date: string | null;
  readonly days: readonly { readonly date: string; readonly shifts: readonly { readonly position: number; readonly label: string; readonly cents: number | null }[] }[];
}
interface Month { readonly index: number; readonly name: string; readonly byLabel: Readonly<Record<string, number>>; readonly total: number; readonly missing: number; readonly hasDays: boolean }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const COLORS = ["#0f7b8a", "#c26a1b", "#7a68c9", "#3d8a3a", "#b8473f", "#2f6db5"];
const MONTH_COLORS = ["#0f7b8a", "#c26a1b", "#7a68c9", "#3d8a3a", "#b8473f", "#2f6db5", "#8a6d1f", "#5b6b7a"];
const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (cents: number) => cents >= 100_000 ? `$${(cents / 100_000).toFixed(1)}k` : `$${Math.round(cents / 100)}`;

/** Months of a year from the daily history: totals per shift name, the month total and shifts with nothing entered. */
export function ebtMonths(data: HistoryData): { readonly labels: readonly string[]; readonly months: readonly Month[] } {
  const order = new Map<string, number>();
  const months = MONTHS.map((name, index) => ({ index, name, byLabel: {} as Record<string, number>, total: 0, missing: 0, hasDays: false }));
  for (const day of data.days) {
    const month = months[Number(day.date.slice(5, 7)) - 1];
    if (month === undefined) continue;
    month.hasDays = true;
    for (const shift of day.shifts) {
      if (!order.has(shift.label)) order.set(shift.label, shift.position);
      if (shift.cents === null) { if (day.date < data.today) month.missing += 1; continue; }
      month.byLabel[shift.label] = (month.byLabel[shift.label] ?? 0) + shift.cents;
      month.total += shift.cents;
    }
  }
  const labels = [...order.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([label]) => label);
  return { labels, months };
}

export function EbtHistoryPanel({ locationId, today }: { readonly locationId: string; readonly today: string }) {
  const thisYear = Number(today.slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const [result, setResult] = useState<{ year: number; data: HistoryData | null; problem: string | null } | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [picked, setPicked] = useState<ReadonlySet<number> | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void apiGet<HistoryData>(`/api/v1/locations/${locationId}/ebt-entries/history?from_date=${year}-01-01&through_date=${year}-12-31`)
      .then((value) => { if (live) setResult({ year, data: value, problem: null }); })
      .catch((error: unknown) => { if (live) setResult({ year, data: null, problem: error instanceof Error ? error.message : "EBT history is unavailable." }); });
    return () => { live = false; };
  }, [locationId, year]);
  const current = result?.year === year ? result : null;
  const data = current?.data ?? null, problem = current?.problem ?? null;
  const summary = useMemo(() => data === null ? null : ebtMonths(data), [data]);

  const head = <div className="ebt-history__head">
    <h2>EBT history</h2>
    <div className="ebt-history__tools">
      <label className="form-field"><span>Year</span>
        <select value={year} onChange={(event) => { setYear(Number(event.target.value)); setPicked(null); setOpen(null); }}>
          {[thisYear, thisYear - 1, thisYear - 2].map((value) => <option key={value} value={value}>{value}</option>)}
        </select></label>
      {summary && <button type="button" className="module-button module-button--secondary" onClick={() => download(year, summary)}>Download CSV</button>}
    </div>
  </div>;
  if (problem) return <section className="module-card ebt-history" aria-label="EBT history">{head}<p role="alert">{problem}</p></section>;
  if (summary === null || data === null) return <section className="module-card ebt-history" aria-label="EBT history">{head}<p role="status">Loading EBT history…</p></section>;

  const { labels, months } = summary;
  const shown = months.filter((month) => month.hasDays);
  const series = [{ key: "Total", color: "var(--text)", width: 3 }, ...labels.map((label, index) => ({ key: label, color: COLORS[index % COLORS.length] ?? "#0f7b8a", width: 2 }))];
  const value = (month: Month, key: string) => key === "Total" ? month.total : month.byLabel[key] ?? 0;
  const yearTotal = months.reduce((sum, month) => sum + month.total, 0);
  const thisMonth = year === thisYear ? months[Number(today.slice(5, 7)) - 1]?.total ?? 0 : null;
  const average = shown.length === 0 ? 0 : Math.round(yearTotal / shown.length);
  const missing = months.reduce((sum, month) => sum + month.missing, 0);
  const defaultPick = new Set(shown.slice(-2).map((month) => month.index));
  const chosen = months.filter((month) => (picked ?? defaultPick).has(month.index) && month.hasDays);

  if (shown.length === 0) return <section className="module-card ebt-history" aria-label="EBT history">{head}
    <p className="field-note">No EBT entered in {year} yet. The charts fill in as EBT is entered on the shifts above.</p></section>;

  return <section className="module-card ebt-history" aria-label="EBT history">
    {head}
    <div className="ebt-history__stats">
      <div><span>{year === thisYear ? "This year" : `${year} total`}</span><strong>{money(yearTotal)}</strong></div>
      {thisMonth !== null && <div><span>{LONG[Number(today.slice(5, 7)) - 1]} so far</span><strong>{money(thisMonth)}</strong></div>}
      <div><span>Average month</span><strong>{money(average)}</strong></div>
      <div><span>Shifts with no EBT entered</span><strong className={missing > 0 ? "ebt-history__warn" : ""}>{missing}</strong></div>
    </div>

    <div className="ebt-history__block">
      <div className="ebt-history__block-head">
        <h3>EBT by month</h3>
        <div className="ebt-history__chips" role="group" aria-label="Lines on the chart">
          {series.map((line) => {
            const on = !hidden.has(line.key);
            return <button key={line.key} type="button" aria-pressed={on} className={`ebt-chip${on ? " ebt-chip--on" : ""}`} style={on ? { borderColor: line.color } : undefined}
              onClick={() => setHidden((current) => { const next = new Set(current); if (on) next.add(line.key); else next.delete(line.key); return next; })}>
              <span className="ebt-chip__dot" style={{ background: on ? line.color : undefined }} aria-hidden="true" />{line.key}</button>;
          })}
        </div>
      </div>
      <LineChart months={shown} series={series.filter((line) => !hidden.has(line.key))} value={value} />
      <p className="field-note">Press a name to show or hide its line. Total is all shifts together.</p>
    </div>

    <div className="ebt-history__block">
      <div className="ebt-history__block-head">
        <h3>Compare months</h3>
        <div className="ebt-history__chips" role="group" aria-label="Months to compare">
          {shown.map((month) => {
            const on = chosen.some((item) => item.index === month.index);
            return <button key={month.index} type="button" aria-pressed={on} className={`ebt-chip ebt-chip--month${on ? " ebt-chip--picked" : ""}`}
              onClick={() => setPicked(() => { const next = new Set(picked ?? defaultPick); if (on) next.delete(month.index); else next.add(month.index); return next; })}>{month.name}</button>;
          })}
        </div>
      </div>
      {chosen.length === 0 ? <p className="field-note">Pick one or more months.</p> : <>
        <div className="ebt-bars" role="img" aria-label={`EBT compared: ${chosen.map((month) => `${month.name} ${money(month.total)}`).join(", ")}`}>
          {series.map((line) => {
            const top = Math.max(1, ...chosen.map((month) => value(month, line.key)));
            return <div key={line.key} className="ebt-bars__group">
              <div className="ebt-bars__bars">
                {chosen.map((month, index) => <div key={month.index} className="ebt-bars__bar">
                  <span>{short(value(month, line.key))}</span>
                  <i style={{ height: `${Math.max(2, Math.round((value(month, line.key) / top) * 100))}%`, background: MONTH_COLORS[index % MONTH_COLORS.length] }} />
                </div>)}
              </div>
              <strong>{line.key}</strong>
            </div>;
          })}
        </div>
        <div className="ebt-history__legend">{chosen.map((month, index) =>
          <span key={month.index}><span className="ebt-chip__dot ebt-chip__dot--square" style={{ background: MONTH_COLORS[index % MONTH_COLORS.length] }} aria-hidden="true" />{LONG[month.index]} {year}</span>)}</div>
        <p className="field-note">Each group is scaled on its own so the months can be compared within a shift.</p>
      </>}
    </div>

    <div className="ebt-history__block">
      <h3>Monthly table</h3>
      <div className="ebt-history__table-wrap">
        <table className="ebt-history__table">
          <thead><tr><th scope="col">Month</th>{labels.map((label) => <th key={label} scope="col">{label}</th>)}<th scope="col">Total</th><th scope="col">Missing shifts</th></tr></thead>
          <tbody>{shown.map((month) => <tr key={month.index} className={open === month.index ? "ebt-history__row--open" : undefined}>
            <th scope="row"><button type="button" className="text-button" aria-expanded={open === month.index} onClick={() => setOpen(open === month.index ? null : month.index)}>
              {LONG[month.index]}{year === thisYear && month.index === Number(today.slice(5, 7)) - 1 ? " (so far)" : ""}</button></th>
            {labels.map((label) => <td key={label}>{money(month.byLabel[label] ?? 0)}</td>)}
            <td><strong>{money(month.total)}</strong></td><td>{month.missing}</td>
          </tr>)}</tbody>
          <tfoot><tr><th scope="row">{year}</th>{labels.map((label) => <td key={label}>{money(months.reduce((sum, month) => sum + (month.byLabel[label] ?? 0), 0))}</td>)}
            <td>{money(yearTotal)}</td><td>{missing}</td></tr></tfoot>
        </table>
      </div>
      {open !== null && <MonthDays data={data} month={open} year={year} labels={labels} />}
      <p className="field-note">Press a month to see its days.</p>
    </div>
  </section>;
}

function LineChart({ months, series, value }: {
  readonly months: readonly Month[]; readonly series: readonly { key: string; color: string; width: number }[]; readonly value: (month: Month, key: string) => number;
}) {
  const width = 720, height = 260, left = 56, bottom = 28, top = 12;
  const max = Math.max(1, ...months.flatMap((month) => series.map((line) => value(month, line.key))));
  const step = 10 ** Math.floor(Math.log10(max / 4)), nice = Math.ceil(max / 4 / step) * step * 4;
  const x = (index: number) => left + (months.length === 1 ? (width - left) / 2 : (index * (width - left - 16)) / (months.length - 1) + 8);
  const y = (cents: number) => top + (height - top - bottom) * (1 - cents / nice);
  return <svg className="ebt-line" viewBox={`0 0 ${width} ${height}`} role="img"
    aria-label={`EBT by month: ${months.map((month) => `${month.name} ${money(month.total)}`).join(", ")}`}>
    {[0, 1, 2, 3, 4].map((tick) => <g key={tick}>
      <line x1={left} x2={width} y1={y((nice * tick) / 4)} y2={y((nice * tick) / 4)} className="ebt-line__grid" />
      <text x={left - 8} y={y((nice * tick) / 4) + 4} textAnchor="end" className="ebt-line__label">{short((nice * tick) / 4)}</text>
    </g>)}
    {months.map((month, index) => <text key={month.index} x={x(index)} y={height - 8} textAnchor="middle" className="ebt-line__label">{month.name}</text>)}
    {series.map((line) => <g key={line.key}>
      <polyline fill="none" stroke={line.color} strokeWidth={line.width} strokeLinejoin="round" strokeLinecap="round"
        points={months.map((month, index) => `${x(index)},${y(value(month, line.key))}`).join(" ")} />
      {months.map((month, index) => <circle key={month.index} cx={x(index)} cy={y(value(month, line.key))} r={3} fill={line.color}>
        <title>{`${line.key} · ${LONG[month.index]}: ${money(value(month, line.key))}`}</title></circle>)}
    </g>)}
  </svg>;
}

function MonthDays({ data, month, year, labels }: { readonly data: HistoryData; readonly month: number; readonly year: number; readonly labels: readonly string[] }) {
  const prefix = `${year}-${String(month + 1).padStart(2, "0")}`;
  const days = data.days.filter((day) => day.date.startsWith(prefix));
  return <div className="ebt-history__table-wrap ebt-history__days">
    <table className="ebt-history__table">
      <caption>{LONG[month]} {year} by day</caption>
      <thead><tr><th scope="col">Day</th>{labels.map((label) => <th key={label} scope="col">{label}</th>)}<th scope="col">Total</th></tr></thead>
      <tbody>{days.map((day) => {
        const cell = (label: string) => day.shifts.find((shift) => shift.label === label);
        const total = day.shifts.reduce((sum, shift) => sum + (shift.cents ?? 0), 0);
        return <tr key={day.date}><th scope="row">{new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", day: "numeric" }).format(new Date(`${day.date}T00:00:00Z`))}</th>
          {labels.map((label) => { const shift = cell(label); return <td key={label} className={shift !== undefined && shift.cents === null && day.date < data.today ? "ebt-history__missing" : undefined}>
            {shift === undefined ? "" : shift.cents === null ? (day.date < data.today ? "Not entered" : "") : money(shift.cents)}</td>; })}
          <td><strong>{money(total)}</strong></td></tr>;
      })}</tbody>
    </table>
  </div>;
}

function download(year: number, summary: { readonly labels: readonly string[]; readonly months: readonly Month[] }) {
  const quote = (text: string) => /^-?\d+(\.\d+)?$/u.test(text) ? text : csvText(text);
  const dollars = (cents: number) => (cents / 100).toFixed(2);
  const rows = [["Month", ...summary.labels, "Total", "Missing shifts"],
    ...summary.months.filter((month) => month.hasDays).map((month) => [`${LONG[month.index]} ${year}`, ...summary.labels.map((label) => dollars(month.byLabel[label] ?? 0)), dollars(month.total), String(month.missing)])];
  const blob = new Blob([rows.map((row) => row.map(quote).join(",")).join("\n")], { type: "text/csv" });
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  link.href = url; link.download = `ebt-${year}.csv`; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
