"use client";

import type { HoursDay, HoursPerson } from "@bm/database";
import { clockTime, duration } from "./clock-panel";

/** "Mon, Nov 9" in the location's time zone. */
export function dayLabel(value: string | null, timezone: string): string {
  if (!value) return "";
  try { return new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", month: "short", day: "numeric" }).format(new Date(value)); }
  catch { return value.slice(0, 10); }
}
export function lateMinutes(day: HoursDay): number { return day.late_seconds === null ? 0 : Math.floor(Number(day.late_seconds) / 60); }
export function earlyLeaveMinutes(day: HoursDay): number { return day.early_leave_seconds === null ? 0 : Math.floor(Number(day.early_leave_seconds) / 60); }

/** The badges for one day: Late 3m, Left 20m early, Missing, Still clocked in… */
export function DayBadges({ day, onTime }: { readonly day: HoursDay; readonly onTime: number }) {
  const late = lateMinutes(day), early = earlyLeaveMinutes(day);
  const badges: { text: string; tone: string }[] = [];
  if (day.status === "missing") badges.push({ text: "No time recorded", tone: "danger" });
  if (day.status === "not_clocked_in") badges.push({ text: "Not clocked in", tone: "warn" });
  if (day.status === "still_clocked_in") badges.push({ text: "Still clocked in", tone: "warn" });
  if (day.status === "on_shift") badges.push({ text: "On shift", tone: "info" });
  if (day.status === "planned") badges.push({ text: "Planned", tone: "quiet" });
  if (day.kind === "extra") badges.push({ text: "Extra time", tone: "info" });
  if (day.auto_stop === "auto") badges.push({ text: "Auto clocked out", tone: "warn" });
  if (day.auto_stop === "forced") badges.push({ text: "Clocked out by a manager", tone: "info" });
  if (late >= 1) badges.push({ text: `Late ${late}m`, tone: "warn" });
  if (early > onTime) badges.push({ text: `Left ${early}m early`, tone: "warn" });
  if (day.status === "recorded" && late < 1 && early <= onTime) badges.push({ text: "On time", tone: "ok" });
  return <span className="hours-badges">{badges.map((badge) => <span key={badge.text} className={`hours-badge hours-badge--${badge.tone}`}>{badge.text}</span>)}</span>;
}

/** One row per shift (or extra time) in a person's week. */
export function DayList({ person, onFix, onLonger, showPaid = true }: { readonly person: HoursPerson; readonly onFix?: (day: HoursDay) => void; readonly onLonger?: (day: HoursDay) => void; readonly showPaid?: boolean }) {
  const tz = person.timezone;
  if (person.days.length === 0) return <p className="field-note">No shifts this week.</p>;
  return <ul className="hours-days">
    {person.days.map((day, index) => {
      const planned = day.planned_start ? `${clockTime(day.planned_start, tz)} – ${clockTime(day.planned_end, tz)}` : "";
      const recorded = day.recorded_start ? `${clockTime(day.recorded_start, tz)} – ${clockTime(day.recorded_end, tz)}` : day.clock_started_at ? "clock" : "";
      const paidDiffers = day.recorded_start !== null && day.paid_seconds !== day.worked_seconds;
      return <li key={`${day.shift_id ?? "extra"}-${index}`} className="hours-day">
        <div className="hours-day__top"><strong>{dayLabel(day.planned_start ?? day.recorded_start, tz)}{day.kind === "extra" ? " · extra" : ""}</strong>
          <span className="hours-day__hours">{day.recorded_start ? duration(showPaid ? day.paid_seconds : day.worked_seconds) : day.planned_start ? duration(day.planned_seconds) : ""}</span></div>
        <div className="hours-day__detail">
          {planned && <span>Planned {planned}</span>}{recorded && <span>{day.kind === "extra" ? "Approved " : day.recorded_start ? "Recorded " : ""}{day.recorded_start ? recorded : `Clocked in ${clockTime(day.clock_started_at, tz)}`}</span>}
          {day.auto_stop === "auto" && <span>Ended by the system at the end of the shift.</span>}
          {Number(day.break_seconds) > 0 && <span>Break {duration(day.break_seconds)}</span>}
          {showPaid && paidDiffers && <span>{Number(day.paid_seconds) > Number(day.worked_seconds) ? `Within ${person.on_time_minutes} min, paid as scheduled` : "Paid as recorded"}</span>}
        </div>
        <div className="hours-day__foot"><DayBadges day={day} onTime={person.on_time_minutes} />
          {onLonger && day.auto_stop && <button type="button" className="text-link pnc-days__csv" onClick={() => onLonger(day)}>I worked longer</button>}
          {onFix && day.records.length > 0 && <button type="button" className="text-link pnc-days__csv" onClick={() => onFix(day)}>Fix this time</button>}</div>
      </li>;
    })}
  </ul>;
}
