"use client";

import { useEffect, useState } from "react";
import { apiGet } from "../module-client-utils";

/**
 * FX-11 (UX-09): before an open month closes, what is still missing at each location, with where to fix it.
 * Server-derived (bm.month_preclose_checklist, migration 242) with the same rule the close applies, so the list shows
 * exactly what would be flagged "Closed with missing inputs". Missing stays missing (never shown as zero).
 */
interface ChecklistLocation {
  readonly location_id: string; readonly location_name: string; readonly closes_at: string; readonly reopened: boolean;
  readonly pos: { readonly in_use: boolean | null; readonly not_sent: readonly string[]; readonly waiting: readonly string[]; readonly later: number };
  readonly fuel: { readonly no_cost: readonly { readonly record_id: string; readonly business_date: string }[] };
}
interface Checklist { readonly month: string; readonly locations: readonly ChecklistLocation[] }

const dayText = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const listText = (dates: readonly string[]) => `${dates.slice(0, 8).map(dayText).join(", ")}${dates.length > 8 ? ` and ${String(dates.length - 8)} more` : ""}`;
const closesText = (at: string, tz: string) => new Date(at).toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function MonthChecklist({ months, monthName, timezoneOf }: {
  readonly months: readonly string[];
  readonly monthName: (month: string) => string;
  readonly timezoneOf: (locationId: string) => string;
}) {
  const [month, setMonth] = useState(months[0] ?? "");
  const [state, setState] = useState<{ readonly month: string; readonly data: Checklist | null; readonly error: string }>({ month: "", data: null, error: "" });
  useEffect(() => {
    if (month === "") return;
    let live = true;
    apiGet<Checklist>(`/api/v1/months/checklist?month=${encodeURIComponent(month)}`)
      .then((data) => { if (live) setState({ month, data, error: "" }); })
      .catch((problem: unknown) => { if (live) setState({ month, data: null, error: problem instanceof Error ? problem.message : "The checklist could not be loaded." }); });
    return () => { live = false; };
  }, [month]);
  if (months.length === 0) return null;
  const current = state.month === month ? state : { month, data: null, error: "" };
  return <section className="months-card months-checklist" aria-labelledby="months-checklist-title">
    <div className="months-checklist__head">
      <h2 id="months-checklist-title">Before {monthName(month)} closes</h2>
      {months.length > 1 ? <label className="months-checklist__pick">Open month
        <select value={month} onChange={(event) => setMonth(event.target.value)}>{months.map((value) => <option key={value} value={value}>{monthName(value)}</option>)}</select>
      </label> : null}
    </div>
    <p className="field-note">What is still missing at each location. A month still closes on time with things missing; it is then marked &quot;Closed with missing inputs&quot; and fixing it means reopening it.</p>
    {current.error !== "" ? <p className="module-message module-message--error" role="alert">{current.error}</p> : null}
    {current.data === null && current.error === "" ? <p className="muted" role="status">Checking…</p> : null}
    {current.data !== null && current.data.locations.length === 0 ? <p role="status">{monthName(month)} is closed everywhere. Nothing is open to check.</p> : null}
    {current.data !== null ? <ul className="months-checklist__list">{current.data.locations.map((place) => {
      const tz = timezoneOf(place.location_id), pos = place.pos, costs = place.fuel.no_cost;
      const missing = pos.not_sent.length + pos.waiting.length + costs.length;
      const posHref = (date: string) => `/pos?location=${encodeURIComponent(place.location_id)}&date=${encodeURIComponent(date)}`;
      return <li key={place.location_id} className="months-checklist__place">
        <p><strong>{place.location_name}</strong> · {place.reopened ? "reopened for fixes" : `closes ${closesText(place.closes_at, tz)}`} ·{" "}
          <span className={`months-chip months-chip--${missing > 0 ? "warn" : "open"}`}>{missing > 0 ? `${String(missing)} to fix` : "Nothing missing so far"}</span></p>
        <ul className="months-checklist__items">
          {pos.in_use === false ? <li>POS day reports: not in use at this location yet, so no day is counted as missing.</li> : null}
          {pos.not_sent.length > 0 ? <li><span className="months-checklist__status">Missing</span> POS day report not sent for {listText(pos.not_sent)}.{" "}
            <a className="months-link" href={posHref(pos.not_sent[0] ?? "")}>Send the first one</a></li> : null}
          {pos.waiting.length > 0 ? <li><span className="months-checklist__status">To check</span> POS day report sent but not checked for {listText(pos.waiting)}.{" "}
            <a className="months-link" href={posHref(pos.waiting[0] ?? "")}>Check the first one</a></li> : null}
          {costs.map((cost) => <li key={cost.record_id}><span className="months-checklist__status">Missing</span> Fuel delivery on {dayText(cost.business_date)} has no invoice cost.{" "}
            <a className="months-link" href={`/operations/invoice?location=${encodeURIComponent(place.location_id)}&record=${encodeURIComponent(cost.record_id)}`}>Add the cost</a></li>)}
          {pos.later > 0 ? <li className="muted">{pos.later} {pos.later === 1 ? "day is" : "days are"} not due yet.</li> : null}
        </ul>
      </li>;
    })}</ul> : null}
  </section>;
}
