'use client';
import { useCallback, useEffect, useState } from 'react';
import type { MsgPerson } from '@bm/database';
import { API, apiGet, readProblem } from './messages-api';
import { initials, whenText } from './model';

interface Readers { readonly read: readonly { readonly person: MsgPerson; readonly at: string }[]; readonly not_yet: readonly MsgPerson[] }
export function Avatar({ name, square = false }: { readonly name: string; readonly square?: boolean }) {
  return <span aria-hidden="true" className={`msg-avatar${square ? ' msg-avatar--square' : ''}`}>{initials(name)}</span>;
}
/** Someone who is at the store for a set time (owner, 26 Dec 2026). The same purple mark as on the schedule. */
export function GuestTag({ person }: { readonly person: { readonly guest: boolean } }) { return person.guest ? <> <span className="msg-guest">Guest</span></> : null; }
/** Who read one's own message. The server answers its author only; it is asked for nothing else. */
export function ReaderList({ id }: { readonly id: string }) {
  const [readers, setReaders] = useState<Readers | null>(null), [problem, setProblem] = useState('');
  const load = useCallback(() => { setProblem(''); return apiGet<Readers>(`${API}/items/${id}/readers`).then(setReaders, error => setProblem(readProblem(error))); }, [id]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  if (problem !== '') return <p role="alert" className="msg-problem">{problem} <button type="button" className="msg-link" onClick={() => void load()}>Try again</button></p>;
  if (readers === null) return <p role="status" className="msg-note">Loading names…</p>;
  const now = new Date();
  return <div className="msg-readers"><p className="msg-note">Only you can see this.</p>
    {readers.read.length === 0 ? <p>Nobody yet.</p> : <ul aria-label="Read by">{readers.read.map(({ person, at }) => <li key={person.user_id}><Avatar name={person.name} /><strong>{person.name}<GuestTag person={person} /></strong><span>{whenText(at, now).replace(/^today, /u, '')}</span></li>)}</ul>}
    {readers.not_yet.length > 0 && <><h3>Not yet</h3><ul aria-label="Not yet">{readers.not_yet.map(person => <li key={person.user_id}><Avatar name={person.name} /><strong>{person.name}<GuestTag person={person} /></strong></li>)}</ul></>}</div>;
}
