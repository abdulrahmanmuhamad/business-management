'use client';
import type { MyWork, MyWorkItem, MyWorkState } from '@bm/database';
import { useEffect } from 'react';
import { useAuthorizedRead } from './use-authorized-read';

/**
 * "My work" (owner, 23 Nov 2026; Codex DASH-01): only what this person still owes on their own shifts here, each
 * for its own date. A task that is not due yet is "To do", never "Missing". Store-wide status stays on managers' pages.
 */
export const workLabels: Record<MyWorkState, string> = { todo: 'To do', reading: 'Reading', check: 'Check the numbers', sent: 'Sent to manager', done: 'Done' };
const gradeNames: Record<string, string> = { regular: 'Regular', premium: 'Premium', mid: 'Mid', diesel: 'Diesel' };

const dayLabel = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const timeLabel = (at: string, timezone: string) => new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(at));

export function workTitle(item: MyWorkItem): string {
  if (item.kind === 'pos_day') return 'POS day report';
  if (item.kind === 'pos_till') return `Till ${item.register ?? ''} · ${item.shift ?? 'Shift'}`;
  if (item.kind === 'pnc') return 'PNC receipt';
  if (item.kind === 'ebt') return `EBT · ${item.shift ?? 'Shift'}`;
  return 'Fuel tank closing';
}

/** The second line: what to do now, in plain words. */
export function workDetail(item: MyWorkItem, timezone: string): string {
  if (item.state === 'done') return 'Done';
  if (item.state === 'reading') return item.note === 'rescan' ? 'Reading your new photo' : 'Reading the photo…';
  if (item.state === 'check') return 'Read. Check the numbers and save';
  if (item.state === 'sent') return item.note === 'rescan' ? 'Your new photo is waiting for a manager'
    : item.note === 'flagged' ? 'Waiting for a manager to fix it'
    : item.note === 'unreadable' ? 'Couldn’t be read. A manager will type it in' : 'With a manager';
  const grades = item.kind === 'fuel' && item.missing && item.missing.length > 0 ? `${item.missing.map((grade) => gradeNames[grade] ?? grade).join(', ')} · ` : '';
  if (item.note === 'unreadable') return 'Couldn’t be read. Take a clearer photo';
  if (item.phase === 'ended') return `${grades}Your shift ended. Do it now`;
  return `${grades}${item.kind === 'pnc' ? 'After' : 'Before'} ${timeLabel(item.due_at, timezone)}`;
}

/** The exact page for the task, on its own date. */
export function workHref(item: MyWorkItem, locationId: string): string {
  const doc = item.doc_id ? `&doc=${item.doc_id}` : '';
  if (item.kind === 'pos_day') return `/pos?location=${locationId}&date=${item.date}&tab=day${doc}`;
  if (item.kind === 'pos_till') return `/pos?location=${locationId}&date=${item.date}&tab=tills${doc}`;
  if (item.kind === 'pnc') return `/operations?location=${locationId}&module=pnc${item.doc_id ? `&receipt=${item.doc_id}` : ''}`;
  return `/operations?location=${locationId}&date=${item.date}&module=${item.kind}`;
}

export function MyWorkRows({ work, locationId }: { readonly work: MyWork; readonly locationId: string }) {
  return <>{work.items.map((item) => <a className="employee-task my-work-task" data-state={item.state} href={workHref(item, locationId)} key={item.key}>
    <span><strong>{workTitle(item)}</strong><small>{item.date === work.today ? 'Today' : dayLabel(item.date)} · {workDetail(item, work.timezone)}</small></span>
    <span className={`my-work-state my-work-state--${item.state}`}>{workLabels[item.state]}</span></a>)}</>;
}

/** Reads My work. The server decides today's date and the duties; the read repeats on return to the tab and on back/forward. */
export function useMyWork(locationId: string) {
  return useAuthorizedRead<MyWork>(`/api/v1/locations/${locationId}/my-work`, undefined, { refreshOnSave: true });
}

export function MyWorkCard({ locationId, heading = 'My work', hideWhenEmpty = false, onWork }: {
  readonly locationId: string; readonly heading?: string; readonly hideWhenEmpty?: boolean;
  /** Gives the page the server's today and duties, so its shortcuts follow them. */
  readonly onWork?: (work: MyWork) => void;
}) {
  const read = useMyWork(locationId);
  const work = read.data;
  useEffect(() => { if (work !== null) onWork?.(work); }, [work, onWork]);
  if (hideWhenEmpty && (work === null || work.items.length === 0)) return null;
  // Audit UXN-06: only what the person still has to do counts as left; a report sent to a manager or still being
  // read is waiting on someone else.
  const open = work?.items.filter((item) => item.state !== 'done' && item.state !== 'sent' && item.state !== 'reading').length ?? 0;
  const waiting = work?.items.filter((item) => item.state === 'sent' || item.state === 'reading').length ?? 0;
  return <section className="module-card my-work" aria-labelledby={`my-work-${locationId}`}>
    <div className="section-heading-row"><h2 id={`my-work-${locationId}`}>{heading}</h2>
      <button className="module-button module-button--quiet" disabled={read.loading} onClick={() => void read.refresh()}>Refresh tasks</button></div>
    {read.loading && work === null && <p role="status">Checking your work…</p>}
    {read.error && <p role="alert">{read.error}</p>}
    {work && read.checkedAt > 0 && <p className="field-note my-work__checked">Checked {new Date(read.checkedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</p>}
    {work && <>{work.items.length > 0 && <p className="field-note">{open === 0 ? (waiting === 0 ? 'All done for your shift.' : `Nothing left for you. ${waiting} waiting on a manager or the reader.`)
      : `${open} left for your shift.${waiting > 0 ? ` ${waiting} waiting on a manager or the reader.` : ''}`}</p>}
      <MyWorkRows work={work} locationId={locationId} />
      {work.items.length === 0 && <p className="field-note">{work.shifts.length === 0 ? 'No shift here today, so nothing is waiting for you.' : 'Nothing is waiting for you right now.'}</p>}</>}
  </section>;
}
