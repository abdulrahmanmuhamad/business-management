"use client";

import { useState } from "react";
import { Field } from "../form-field";
import type { DayWorkTimeErrors } from "../../lib/work-times-form";

export type ExtraTimePrefill = { readonly date: string; readonly start?: string };

function longDay(date: string, plusOne: boolean): string {
  const at = Date.parse(`${date}T12:00:00Z`);
  if (!Number.isFinite(at)) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(at + (plusOne ? 86_400_000 : 0)));
}

/**
 * Day + From/To fields shared by every extra-time form (employee, manager, owner). The day is fixed on the
 * request: it defaults to today (or the day the person tapped "I worked longer"), and a finish time earlier
 * than the start means the next morning.
 */
export function ExtraTimeFields({ errors, prefill, defaultDate, reasonLabel, reasonError }: {
  readonly errors: DayWorkTimeErrors | undefined; readonly prefill: ExtraTimePrefill | null; readonly defaultDate: string;
  readonly reasonLabel: string; readonly reasonError: string | undefined;
}) {
  const formKey = prefill === null ? "blank" : `${prefill.date}:${prefill.start ?? ""}`;
  const [date, setDate] = useState(prefill?.date ?? defaultDate);
  const [start, setStart] = useState(prefill?.start ?? "");
  const [end, setEnd] = useState("");
  const overnight = start !== "" && end !== "" && end < start;
  return <>
    <Field label="Day you started" error={errors?.work_date}><input key={`d:${formKey}`} name="work_date" type="date" defaultValue={prefill?.date ?? defaultDate} max={defaultDate} onChange={(event) => setDate(event.currentTarget.value)} /></Field>
    <div className="segmented-fields">
      <Field label="From" error={errors?.start_time}><input key={`s:${formKey}`} name="start_time" type="time" defaultValue={prefill?.start ?? ""} onChange={(event) => setStart(event.currentTarget.value)} /></Field>
      <Field label="To" error={errors?.end_time}><input key={`e:${formKey}`} name="end_time" type="time" onChange={(event) => setEnd(event.currentTarget.value)} /></Field>
    </div>
    {overnight && date !== "" && <p className="field-note">Finishes the next day, {longDay(date, true)}.</p>}
    <div className="segmented-fields">
      <Field label="Break from (optional)" error={errors?.break_start_time}><input key={`bs:${formKey}`} name="break_start_time" type="time" /></Field>
      <Field label="Break to (optional)" error={errors?.break_end_time}><input key={`be:${formKey}`} name="break_end_time" type="time" /></Field>
    </div>
    <Field label={reasonLabel} error={reasonError} required><textarea name="reason" rows={3} aria-required="true" maxLength={4000} placeholder="For example: covered the night shift, stayed for a delivery" /></Field>
  </>;
}
