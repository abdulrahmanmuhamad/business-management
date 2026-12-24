"use client";

import type { ClockHistoryItem, HoursRecordRef, HoursRequestItem } from "@bm/database";
import { useState, type ReactNode } from "react";
import { apiGet, apiSend, idempotencyKey, intentAt } from "../module-client-utils";
import { clockTime, duration } from "./clock-panel";
import { dayLabel } from "./hours-days";
import { authorizedWorkBreaks, editedWorkInstant, workInstantInput, type WorkBreak } from "../../lib/work-record-edit";

/** Hours redesign (owner, 19 Dec 2026): the pieces the Week, Day and Requests views share. */
export type Span = readonly [number, number];
const ms = (value: string) => Date.parse(value);

/** The part of an asked range that is not already clocked: one piece, several, or none. */
export function newParts(ask: Span, recorded: readonly Span[]): Span[] {
  let parts: Span[] = [ask];
  for (const [a, b] of recorded) parts = parts.flatMap(([s, e]) => b <= s || a >= e ? [[s, e] as Span] : [...(a > s ? [[s, a] as Span] : []), ...(b < e ? [[b, e] as Span] : [])]);
  return parts.filter(([s, e]) => e - s >= 60_000);
}
const seconds = (parts: readonly Span[]) => parts.reduce((total, [s, e]) => total + (e - s) / 1000, 0);
export const initials = (name: string) => { const parts = name.trim().split(/\s+/u).filter(Boolean); const first = parts[0] ?? "", last = parts[parts.length - 1] ?? ""; return (parts.length > 1 ? `${first.slice(0, 1)}${last.slice(0, 1)}` : first.slice(0, 2)).toUpperCase() || "?"; };
export const firstName = (name: string) => name.trim().split(/\s+/u)[0] ?? name;

/** What a reviewer sees about one request: asked, already clocked, new. */
export interface AskSummary { readonly askSeconds: number; readonly clockedSeconds: number; readonly parts: readonly Span[]; readonly newSeconds: number }
export function askSummary(ask: { readonly starts_at: string; readonly ends_at: string }, recorded: readonly Span[]): AskSummary {
  const span: Span = [ms(ask.starts_at), ms(ask.ends_at)], parts = newParts(span, recorded), askSeconds = (span[1] - span[0]) / 1000, newSeconds = seconds(parts);
  return { askSeconds, clockedSeconds: askSeconds - newSeconds, parts, newSeconds };
}
export function askLine(summary: AskSummary): string {
  if (summary.clockedSeconds < 60) return `Asked ${duration(summary.askSeconds)}`;
  if (summary.newSeconds < 60) return `Asked ${duration(summary.askSeconds)} · all of it is already clocked`;
  return `Asked ${duration(summary.askSeconds)} · ${duration(summary.clockedSeconds)} already clocked · ${duration(summary.newSeconds)} is new`;
}
export function rangeText(start: string | number, end: string | number, timeZone: string): string {
  const a = new Date(start).toISOString(), b = new Date(end).toISOString();
  return `${clockTime(a, timeZone)} – ${clockTime(b, timeZone)}`;
}

/** The request's own record (with its breaks), then the decision: approve the new part only, or decline. */
export async function decideAsk(ask: { readonly id: string; readonly version: number; readonly location_id: string }, decision: "approve" | "reject", keep?: Span): Promise<void> {
  let version = ask.version;
  if (decision === "approve" && keep) {
    const record = await apiGet<{ version: number; starts_at: string; ends_at: string; breaks: WorkBreak[]; reason: string }>(`/api/v1/unscheduled-work/${ask.id}`);
    if (ms(record.starts_at) !== keep[0] || ms(record.ends_at) !== keep[1]) {
      // Only breaks inside the part being kept stay; the rest were in time that is already clocked.
      const breaks = authorizedWorkBreaks(record.breaks).filter((item) => ms(item.starts_at) >= keep[0] && ms(item.ends_at) <= keep[1]);
      const trimmed = await apiSend<{ version: number }>(`/api/v1/unscheduled-work/${ask.id}/corrections`, "POST", { expected_version: record.version,
        starts_at: new Date(keep[0]).toISOString(), ends_at: new Date(keep[1]).toISOString(), breaks, reason: record.reason }, idempotencyKey("hours-trim"), undefined, undefined, intentAt("hours.unscheduled", ask.location_id));
      version = trimmed.version;
    } else version = record.version;
  }
  await apiSend(`/api/v1/unscheduled-work/${ask.id}/decision`, "POST", { expected_version: version, decision, notes: "" }, idempotencyKey("hours-decision"), undefined, undefined, intentAt("hours.unscheduled", ask.location_id));
}

/** Approve 4h / Decline, with the plain reason when nothing can be approved. */
export function AskActions({ ask, summary, who, onDone, extra }: { readonly ask: { readonly id: string; readonly version: number; readonly location_id: string }; readonly summary: AskSummary; readonly who: string; readonly onDone: (text: string) => void; readonly extra?: ReactNode }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const one = summary.parts.length === 1 ? summary.parts[0] : undefined;
  const run = async (decision: "approve" | "reject") => {
    setBusy(true); setProblem(null);
    try { await decideAsk(ask, decision, decision === "approve" ? one : undefined); onDone(decision === "approve" ? `Approved ${duration(summary.newSeconds)} for ${who}.` : "Declined."); }
    catch (error) { setProblem(error instanceof Error ? error.message : "That did not work."); }
    finally { setBusy(false); }
  };
  return <>
    <div className="hp-request__actions">
      {one && <button type="button" className="hp-button hp-button--small" disabled={busy} onClick={() => void run("approve")}>Approve {duration(summary.newSeconds)}</button>}
      <button type="button" className="hp-button hp-button--small hp-button--secondary" disabled={busy} onClick={() => void run("reject")}>Decline</button>
      {extra}
    </div>
    {summary.newSeconds < 60 && <p className="hp-muted">This time is already clocked, so there is nothing new to approve.</p>}
    {summary.parts.length > 1 && <p className="hp-muted">The new time is in {summary.parts.length} pieces around the clocked time. Change the clock times instead, or decline.</p>}
    {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
  </>;
}

/** Bars on one shared hour scale. */
export interface TimelineRow { readonly label: string; readonly kind: "plan" | "clock" | "ask"; readonly spans: readonly Span[] }
export function Timeline({ rows, timeZone }: { readonly rows: readonly TimelineRow[]; readonly timeZone: string }) {
  const all = rows.flatMap((row) => row.spans);
  if (all.length === 0) return null;
  const hour = 3_600_000, from = Math.floor(Math.min(...all.map((span) => span[0])) / hour) * hour, to = Math.ceil(Math.max(...all.map((span) => span[1])) / hour) * hour, width = Math.max(hour, to - from);
  const pct = (value: number) => `${((value - from) / width) * 100}%`;
  const ticks = [0, 1, 2, 3].map((n) => from + (width * n) / 3);
  return <div className="hp-timeline" aria-hidden="true">
    {rows.filter((row) => row.spans.length > 0).map((row) => <div key={row.label} className="hp-timeline__row"><span>{row.label}</span><span className="hp-timeline__track">
      {row.spans.map(([s, e]) => <span key={s} className={`hp-timeline__bar${row.kind === "clock" ? " hp-timeline__bar--clock" : row.kind === "ask" ? " hp-timeline__bar--ask" : ""}`} style={{ left: pct(s), width: `calc(${pct(e)} - ${pct(s)})` }} />)}
    </span></div>)}
    <div className="hp-timeline__ticks">{ticks.map((tick) => <span key={tick}>{clockTime(new Date(tick).toISOString(), timeZone)}</span>)}</div>
  </div>;
}

/** A time record as the detail list gives it: with its breaks and version. */
interface TimeLogDetail { readonly id: string; readonly version: number; readonly starts_at: string; readonly ends_at: string; readonly breaks: WorkBreak[] }
async function readTimeLog(locationId: string, id: string): Promise<TimeLogDetail> {
  let cursor: string | null = null;
  do {
    const page: { items?: TimeLogDetail[]; next_cursor?: string | null } = await apiGet(`/api/v1/locations/${locationId}/time-logs?limit=100${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
    const found = (page.items ?? []).find((item) => String(item.id) === id);
    if (found) return found;
    cursor = page.next_cursor ?? null;
  } while (cursor !== null);
  throw new Error("This record can't be opened any more. Refresh and try again.");
}

/** Change clock times: start and end, a reason; breaks stay as they are. Up to 12 hours either side of the shift. */
export function ChangeClockTimes({ locationId, record, timeZone, onSaved }: { readonly locationId: string; readonly record: HoursRecordRef; readonly timeZone: string; readonly onSaved: (text: string) => void }) {
  const input = (value: string) => { try { return workInstantInput(value, timeZone).slice(0, 16); } catch { return ""; } };
  const [start, setStart] = useState(() => input(record.starts_at)), [end, setEnd] = useState(() => input(record.ends_at)), [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const save = async () => {
    setBusy(true); setProblem(null);
    try {
      if (why.trim() === "") throw new Error("Say why the times change.");
      const detail = await readTimeLog(locationId, record.id);
      const startsAt = editedWorkInstant(start, detail.starts_at, timeZone), endsAt = editedWorkInstant(end, detail.ends_at, timeZone);
      if (ms(endsAt) <= ms(startsAt)) throw new Error("The end must be after the start.");
      await apiSend(`/api/v1/locations/${locationId}/time-logs/${record.id}/corrections`, "POST", { expected_version: Number(detail.version), starts_at: startsAt, ends_at: endsAt,
        breaks: authorizedWorkBreaks(detail.breaks), notes: why.trim() }, idempotencyKey("hours-clock-times"), undefined, undefined, intentAt("hours.time-log", locationId));
      onSaved("New times saved.");
    } catch (error) { setProblem(error instanceof Error ? error.message : "The new times were not saved."); }
    finally { setBusy(false); }
  };
  return <section className="hp-card" aria-label="Change clock times">
    <h3>Change clock times</h3>
    <div className="hp-two">
      <label className="hp-field">Start<input type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} /></label>
      <label className="hp-field">End<input type="datetime-local" value={end} onChange={(event) => setEnd(event.target.value)} /></label>
    </div>
    <p className="hp-muted">Owners, partners and managers can set a start up to 12 hours before the shift and an end up to 12 hours after it. Breaks stay as they are.</p>
    <label className="hp-field">Why<input value={why} maxLength={400} placeholder="Came in early to receive the fuel delivery" onChange={(event) => setWhy(event.target.value)} /></label>
    {problem && <p role="alert" className="module-message module-message--error">{problem}</p>}
    <div><button type="button" className="hp-button" disabled={busy} onClick={() => void save()}>Save new times</button></div>
  </section>;
}

/** One request card for Hours › Requests. */
export function RequestCard({ item, onDone, onOpenDay }: { readonly item: HoursRequestItem; readonly onDone: (text: string) => void; readonly onOpenDay?: (item: HoursRequestItem) => void }) {
  const recorded = item.recorded.map((log) => [ms(log.starts_at), ms(log.ends_at)] as Span);
  const summary = askSummary(item, recorded);
  return <article className="hp-card hp-request hours-ask" aria-label={`${item.name}: extra time`}>
    <div className="hp-request__who"><span className="hp-avatar" aria-hidden="true">{initials(item.name)}</span>
      <span><strong>{item.name} · {item.location_name}</strong><small>{dayLabel(item.starts_at, item.timezone)} · {rangeText(item.starts_at, item.ends_at, item.timezone)}</small></span>
      <span className="hp-chip hp-chip--wait">{item.pressed_at ? "Earlier start" : "Waiting"}</span></div>
    <Timeline timeZone={item.timezone} rows={[{ label: "Clocked", kind: "clock", spans: recorded }, { label: "Asked to add", kind: "ask", spans: [[ms(item.starts_at), ms(item.ends_at)]] }]} />
    {item.pressed_at && <div className="hp-facts">
      <div className="hp-fact"><span>Pressed Clock in</span><strong>{clockTime(item.pressed_at, item.timezone)}</strong></div>
      <div className="hp-fact"><span>Says the start was</span><strong>{clockTime(item.starts_at, item.timezone)}</strong></div></div>}
    <p className="hp-muted"><strong>{askLine(summary)}</strong>{summary.parts.length === 1 && summary.clockedSeconds >= 60 && summary.parts[0] ? ` — only ${rangeText(summary.parts[0][0], summary.parts[0][1], item.timezone)} is new` : ""}</p>
    <p className="hp-muted">“{item.reason}”</p>
    {item.can_decide ? <AskActions ask={item} summary={summary} who={item.name} onDone={onDone}
      extra={onOpenDay && <button type="button" className="hp-link" onClick={() => onOpenDay(item)}>Open the day</button>} />
      : <p className="hp-muted">You can see this request, but only someone who approves at {item.location_name} can decide it.</p>}
  </article>;
}

const dayTime = (value: string, timeZone: string) => `${dayLabel(value, timeZone)} ${clockTime(value, timeZone)}`;
/** A clock that started before it was pressed: possible only before 23 Dec 2026, when that needed no approval. */
export const startedBeforePress = (clock: ClockHistoryItem) => Date.parse(clock.pressed_at) - Date.parse(clock.started_at) >= 60_000;

/** Later starts, discarded clocks and old earlier starts, newest first (owner, 23 Dec 2026). Nothing here waits for a decision. */
export function ClockChanges({ clocks }: { readonly clocks: readonly ClockHistoryItem[] }) {
  const rows = clocks.flatMap((clock) => [
    ...(startedBeforePress(clock) ? [{ key: `${clock.id}-early`, at: clock.pressed_at, clock, chip: "Earlier, no approval", tone: "bad", text: "moved the start earlier",
      line: `Pressed ${dayTime(clock.pressed_at, clock.timezone)}, counted from ${clockTime(clock.started_at, clock.timezone)}` }] : []),
    ...clock.changes.map((change, index) => change.kind === "discarded"
      ? { key: `${clock.id}-${index}`, at: change.at, clock, chip: "Discarded", tone: "bad", text: "discarded a clock", line: `${dayTime(change.at, clock.timezone)}, started ${clockTime(change.from_at, clock.timezone)} · “${change.reason ?? ""}”` }
      : { key: `${clock.id}-${index}`, at: change.at, clock, chip: "Start changed", tone: "warn", text: "changed the start", line: `${dayTime(change.from_at, clock.timezone)} to ${clockTime(change.to_at, clock.timezone)}` })
  ]).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return <section className="hp-card" aria-label="Clock changes"><h2>Clock changes</h2><p className="hp-muted">For your information. Nothing to approve.</p>
    {rows.length === 0 ? <p className="field-note">No clock was changed or discarded.</p> : <ul className="hp-list">{rows.map((row) => <li key={row.key}>
      <span className="hp-avatar" aria-hidden="true">{initials(row.clock.name)}</span>
      <span><span><strong>{row.clock.name}</strong> {row.text}</span><small>{row.clock.location_name} · {row.line}</small></span>
      <span className={`hp-chip hp-chip--${row.tone}`}>{row.chip}</span></li>)}</ul>}
  </section>;
}

/** One day's clocks, step by step: pressed, start changes, clocked out or discarded. */
export function ClockSteps({ clocks }: { readonly clocks: readonly ClockHistoryItem[] }) {
  if (clocks.length === 0) return null;
  const steps = [...clocks].reverse().flatMap((clock) => {
    const at = (value: string) => dayTime(value, clock.timezone);
    return [{ key: `${clock.id}-in`, title: "Pressed Clock in", line: at(clock.pressed_at) },
      ...(startedBeforePress(clock) ? [{ key: `${clock.id}-early`, title: `Start moved earlier, to ${clockTime(clock.started_at, clock.timezone)}`, line: "Before earlier starts needed approval" }] : []),
      ...clock.changes.map((change, index) => change.kind === "discarded" ? { key: `${clock.id}-${index}`, title: "Discarded the clock", line: `${at(change.at)} · “${change.reason ?? ""}”` }
        : { key: `${clock.id}-${index}`, title: `Start changed from ${clockTime(change.from_at, clock.timezone)} to ${clockTime(change.to_at, clock.timezone)}`, line: at(change.at) }),
      ...(clock.stopped_at && clock.status !== "cancelled" ? [{ key: `${clock.id}-out`, title: "Clocked out", line: at(clock.stopped_at) }] : [])];
  });
  return <section className="hp-card" aria-label="Clock history"><h3>Clock history</h3>
    <ol className="hp-steps">{steps.map((step) => <li key={step.key}><strong>{step.title}</strong><small>{step.line}</small></li>)}</ol></section>;
}
