"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { apiGet } from "../module-client-utils";
import { longDate, lotMoney, lotSigned, overShort, toneOf, type LotteryData } from "./lottery-days";
import { csvText } from "../../lib/csv-text";

/**
 * Lottery month (owners and managers, 15 Nov 2026): totals per line, a comparison month, over / short per day as a chart
 * (lines switched on and off: teal = lotto sales, orange = scratch-off, purple = paid out, readable in light and dark
 * mode), every day in a table and a CSV download.
 */
interface Day { readonly date: string; readonly entered: boolean; readonly lines: LotteryData["lines"]; readonly machine_photos: number; readonly register_photos: number; readonly saved_by: string | null }
type Key = "lotto" | "scratch" | "payout";
const LINES: { key: Key; label: string; color: string }[] = [
  { key: "lotto", label: "Lotto sales", color: "#0f7b8a" }, { key: "scratch", label: "Scratch-off", color: "#c26a1b" }, { key: "payout", label: "Paid out", color: "#7a68c9" }];
const LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (month: string) => `${LONG[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
function previousMonth(month: string, back = 1): string {
  const date = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 - back, 1));
  return date.toISOString().slice(0, 7);
}
function sums(days: readonly Day[]) {
  const total = (key: Key, field: "register" | "actual") => days.reduce((sum, day) => sum + (day.lines[key][field] ?? 0), 0);
  const os = (key: Key) => days.reduce((sum, day) => sum + (overShort(day.lines[key]) ?? 0), 0);
  return Object.fromEntries(LINES.map(({ key }) => [key, { register: total(key, "register"), actual: total(key, "actual"), os: os(key) }])) as Record<Key, { register: number; actual: number; os: number }>;
}

export function LotteryMonth({ root, today, onDate }: { readonly root: string; readonly today: string; readonly onDate: (date: string) => void }) {
  const [month, setMonth] = useState(today.slice(0, 7)), [compare, setCompare] = useState<string>(previousMonth(today.slice(0, 7)));
  const [shown, setShown] = useState<ReadonlySet<Key>>(new Set(["lotto", "scratch", "payout"]));
  const [loaded, setLoaded] = useState<Record<string, readonly Day[] | null>>({});
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    for (const which of [month, compare].filter((item) => item !== "" && loaded[item] === undefined)) {
      void apiGet<{ days: Day[] }>(`${root}/period?from_date=${which}-01&through_date=${lastDay(which)}`)
        .then((value) => { if (live) setLoaded((current) => ({ ...current, [which]: value.days })); })
        .catch((error: unknown) => { if (live) { setLoaded((current) => ({ ...current, [which]: null })); setProblem(error instanceof Error ? error.message : "Lottery history is unavailable."); } });
    }
    return () => { live = false; };
  }, [root, month, compare, loaded]);
  const days = loaded[month] ?? null, other = compare === "" ? null : loaded[compare] ?? null;
  const total = useMemo(() => days === null ? null : sums(days), [days]), before = useMemo(() => other === null ? null : sums(other), [other]);
  const months = Array.from({ length: 12 }, (_, index) => previousMonth(today.slice(0, 7), index));
  const dayOs = (day: Day) => LINES.reduce((sum, { key }) => sum + (overShort(day.lines[key]) ?? 0), 0);
  const monthOs = total === null ? 0 : LINES.reduce((sum, { key }) => sum + total[key].os, 0);
  const beforeOs = before === null ? null : LINES.reduce((sum, { key }) => sum + before[key].os, 0);
  const scale = Math.max(100, ...(days ?? []).flatMap((day) => LINES.filter(({ key }) => shown.has(key)).map(({ key }) => Math.abs(overShort(day.lines[key]) ?? 0))));

  function csv() {
    if (days === null) return;
    const head = ["Date", "Lotto register", "Lotto actual", "Lotto over/short", "Scratch register", "Scratch actual", "Scratch over/short",
      "Paid out register", "Paid out actual", "Paid out over/short", "Machine photos", "Register photos", "Saved by"];
    const cents = (value: number | null) => value === null ? "" : (value / 100).toFixed(2);
    const lines = days.map((day) => [day.date, ...LINES.flatMap(({ key }) => [cents(day.lines[key].register), cents(day.lines[key].actual), cents(overShort(day.lines[key]))]),
      String(day.machine_photos), String(day.register_photos)].map((cell) => `"${cell}"`).concat(csvText(day.saved_by ?? "")).join(","));
    const url = URL.createObjectURL(new Blob([[head.join(","), ...lines].join("\n")], { type: "text/csv" }));
    const link = document.createElement("a"); link.href = url; link.download = `lottery-${month}.csv`; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <div className="module-stack lottery-month">
    <div className="module-card lottery-month__controls">
      <label className="form-field"><span>Month</span><select value={month} onChange={(event) => setMonth(event.target.value)}>{months.map((item) => <option key={item} value={item}>{monthName(item)}</option>)}</select></label>
      <label className="form-field"><span>Compare with</span><select value={compare} onChange={(event) => setCompare(event.target.value)}>
        <option value="">No comparison</option>{months.filter((item) => item !== month).map((item) => <option key={item} value={item}>{monthName(item)}</option>)}</select></label>
      <button type="button" className="module-button module-button--secondary" disabled={days === null || days.length === 0} onClick={csv}>Download CSV</button>
    </div>
    {problem !== null && <p className="module-message module-message--error" role="alert">{problem}</p>}
    {days === null ? <p role="status">Loading {monthName(month)}…</p> : <>
      <div className="lottery-month__tiles">
        {LINES.map(({ key, label }) => <div key={key} className="module-card"><span>{label} (actual)</span><strong>{lotMoney(total?.[key].actual ?? 0)}</strong>
          <small className={`lottery-os ${toneOf(total?.[key].os ?? 0)}`}>Over / short {lotSigned(total?.[key].os ?? 0)}{before ? ` · ${monthName(compare)} ${lotSigned(before[key].os)}` : ""}</small></div>)}
        <div className="module-card lottery-month__tile--dark"><span>Month over / short</span><strong>{lotSigned(monthOs)}</strong>
          {beforeOs !== null && <small>{monthName(compare)}: {lotSigned(beforeOs)}</small>}</div>
      </div>
      <section className="module-card" aria-label="Over / short per day">
        <div className="section-heading-row"><h2>Over / short per day</h2>
          <div className="lottery-month__toggles" role="group" aria-label="Lines shown">{LINES.map(({ key, label, color }) =>
            <button key={key} type="button" className="lottery-month__toggle" aria-pressed={shown.has(key)} style={shown.has(key) ? { background: color, borderColor: color, color: "#fff" } : { borderColor: color }}
              onClick={() => setShown((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; })}>{label}</button>)}</div></div>
        {days.length === 0 ? <p className="field-note">Nothing entered this month.</p>
          : <div className="lottery-month__chart-box"><svg className="lottery-month__chart" viewBox={`0 0 ${Math.max(days.length, 31) * 30} 200`} role="img"
              aria-label={`Over / short per day in ${monthName(month)}. Bars above the middle line are over, below are short.`} preserveAspectRatio="none">
            <line x1="0" x2={Math.max(days.length, 31) * 30} y1="100" y2="100" stroke="currentColor" strokeOpacity="0.35" />
            {days.map((day, index) => {
              const keys = LINES.filter(({ key }) => shown.has(key)), width = 24 / Math.max(keys.length, 1);
              return <g key={day.date}>{keys.map(({ key, color }, k) => {
                const value = overShort(day.lines[key]); if (value === null || value === 0) return null;
                const height = Math.max(2, Math.abs(value) / scale * 90);
                return <rect key={key} x={index * 30 + 3 + k * width} width={Math.max(width - 1, 1)} y={value > 0 ? 100 - height : 100} height={height} fill={color} rx="1">
                  <title>{`${longDate(day.date)} · ${LINES.find((line) => line.key === key)?.label}: ${lotSigned(value)}`}</title></rect>;
              })}</g>;
            })}
          </svg><p className="field-note">Bars above the line are over, below are short. Teal = lotto sales, orange = scratch-off, purple = paid out.</p></div>}
      </section>
      <section className="module-card" aria-label="Every day">
        <h2>Every day</h2>
        <div className="lottery-scratch__scroll"><table className="lottery-table lottery-month__table">
          <thead><tr><th scope="col">Day</th>{LINES.map(({ key, label }) => <th key={key} scope="col" colSpan={3}>{label}</th>)}<th scope="col">Photos</th><th scope="col">Day ±</th></tr>
            <tr><th scope="col"><span className="visually-hidden">Date</span></th>{LINES.map(({ key }) => <Fragment key={key}><th scope="col">Reg.</th><th scope="col">Actual</th><th scope="col">±</th></Fragment>)}<th /><th /></tr></thead>
          <tbody>{[...days].reverse().map((day) => <tr key={day.date}>
            <th scope="row"><button type="button" className="text-link lottery-month__day" onClick={() => onDate(day.date)}>{longDate(day.date)}</button></th>
            {LINES.map(({ key }) => { const os = overShort(day.lines[key]); return <Fragment key={key}><td>{lotMoney(day.lines[key].register)}</td><td>{lotMoney(day.lines[key].actual)}</td>
              <td className={`lottery-os ${toneOf(os)}`}>{os === null ? "—" : lotSigned(os)}</td></Fragment>; })}
            <td className={day.machine_photos === 0 || day.register_photos === 0 ? "lottery-os--short" : undefined}>{(day.machine_photos > 0 ? 1 : 0) + (day.register_photos > 0 ? 1 : 0)} of 2</td>
            <td className={`lottery-os ${toneOf(day.entered ? dayOs(day) : null)}`}>{day.entered ? lotSigned(dayOs(day)) : "Not entered"}</td>
          </tr>)}</tbody>
          <tfoot><tr><th scope="row">Month</th>{LINES.map(({ key }) => <Fragment key={key}><td>{lotMoney(total?.[key].register ?? 0)}</td><td>{lotMoney(total?.[key].actual ?? 0)}</td>
            <td className={`lottery-os ${toneOf(total?.[key].os ?? 0)}`}>{lotSigned(total?.[key].os ?? 0)}</td></Fragment>)}<td /><td className={`lottery-os ${toneOf(monthOs)}`}>{lotSigned(monthOs)}</td></tr></tfoot>
        </table></div>
      </section>
    </>}
  </div>;
}
