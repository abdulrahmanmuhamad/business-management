"use client";

import { useEffect, useRef, useState } from 'react';
import { authorizedWorkBreaks, workInstantInput } from '../../lib/work-record-edit';
import { useKeptState } from '../form-session';
import type { ApiRecord } from '../module-client-utils';

export function WorkCorrectionFields({ record, timezone, busy, locationId }: {
  readonly record: ApiRecord; readonly timezone: string; readonly busy: boolean; readonly locationId: string;
}) {
  const [draft] = useState(() => {
    try {
      const breaks = authorizedWorkBreaks(record.breaks);
      return { starts: workInstantInput(record.starts_at, timezone), ends: workInstantInput(record.ends_at, timezone),
        breaks: breaks.map((item, index) => ({ index, start: workInstantInput(item.starts_at, timezone), end: workInstantInput(item.ends_at, timezone) })), error: '' };
    } catch (error) { return { starts: '', ends: '', breaks: [], error: error instanceof Error ? error.message : 'Work detail unavailable.' }; }
  });
  const [rows, setRows] = useState(draft.breaks);
  const [nextIndex, setNextIndex] = useState(draft.breaks.length);
  const fieldset = useRef<HTMLFieldSetElement>(null);
  const kept = useKeptState({ kind: 'hours.correction-breaks', path: `/api/v1/locations/${locationId}`, record: String(record.id), label: 'Time correction breaks',
    value: { rows, nextIndex }, initial: { rows: draft.breaks, nextIndex: draft.breaks.length }, restore: (value) => { setRows(value.rows); setNextIndex(value.nextIndex); } });
  const session = useRef(kept), submission = useRef<object | null>(null);
  useEffect(() => { session.current = kept; });
  useEffect(() => {
    const form = fieldset.current?.form;
    const discard = () => session.current.discard();
    const submitted = (event: Event) => { submission.current = (event as CustomEvent<{ submission: object }>).detail.submission; session.current.markSubmitted(); };
    const saved = (event: Event) => {
      const token = (event as CustomEvent<{ submission?: object | null }>).detail?.submission;
      if (token && token === submission.current) { submission.current = null; session.current.confirmSaved(); }
    };
    form?.addEventListener('reset', discard); form?.addEventListener('bm:kept-submit', submitted); window.addEventListener('bm:saved-change', saved);
    return () => { form?.removeEventListener('reset', discard); form?.removeEventListener('bm:kept-submit', submitted); window.removeEventListener('bm:saved-change', saved); };
  }, []);
  if (draft.error) return <p role="alert">{draft.error}</p>;
  return <>
    <p className="field-note">Times use {timezone}. Unchanged values retain their exact instants. Changed ambiguous or nonexistent local times must be replaced with an unambiguous time.</p>
    <label className="form-field">Start<input name="starts_at" type="datetime-local" step="any" required defaultValue={draft.starts} /></label>
    <label className="form-field">End<input name="ends_at" type="datetime-local" step="any" required defaultValue={draft.ends} /></label>
    <fieldset ref={fieldset}><legend>Breaks</legend>{rows.map(row => <div className="segmented-fields" key={row.index}>
      <input type="hidden" name="break_index" value={row.index} />
      <label className="form-field">Break start<input name={`break_start_${row.index}`} type="datetime-local" step="any" required value={row.start} onChange={(event) => setRows(current => current.map(item => item.index === row.index ? { ...item, start: event.target.value } : item))} /></label>
      <label className="form-field">Break end<input name={`break_end_${row.index}`} type="datetime-local" step="any" required value={row.end} onChange={(event) => setRows(current => current.map(item => item.index === row.index ? { ...item, end: event.target.value } : item))} /></label>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setRows(rows.filter(item => item.index !== row.index))}>Remove break</button>
    </div>)}<button type="button" className="module-button module-button--secondary" disabled={busy || rows.length >= 30} onClick={() => {
      setRows([...rows, { index: nextIndex, start: '', end: '' }]); setNextIndex(nextIndex + 1);
    }}>Add break</button></fieldset>
    <input type="hidden" name="complete_work_draft" value="yes" />
    {record.reason !== undefined ? <label className="form-field">Reason<textarea name="reason" required defaultValue={String(record.reason)} /></label> :
      <label className="form-field">{record.authorization_basis === 'approved_exception' ? 'Notes / re-review reason' : 'Notes'}<textarea name="notes" required={record.authorization_basis === 'approved_exception'} defaultValue={String(record.notes ?? '')} /></label>}
    <button className="module-button" disabled={busy}>Save Correction</button>
  </>;
}
