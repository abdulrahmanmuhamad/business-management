'use client';
import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';

interface PinAccess { readonly on: boolean; readonly editable: boolean }
/** "Pin announcements" for one employee at one store (owner, 25 Dec 2026). Everyone can post, so there is no switch for that. */
export function PinAnnouncements({ membershipId, locationId, name }: { readonly membershipId: string; readonly locationId: string; readonly name: string }) {
  const [access, setAccess] = useState<PinAccess | null>(null), [busy, setBusy] = useState(false), [note, setNote] = useState<{ readonly tone: 'success' | 'error'; readonly text: string } | null>(null);
  const load = useCallback(() => apiGet<PinAccess>(`/api/v1/messages/pin-access?${new URLSearchParams({ membership: membershipId, location: locationId }).toString()}`), [membershipId, locationId]);
  useEffect(() => { let live = true; void load().then(value => { if (live) setAccess(value); }, () => { if (live) setNote({ tone: 'error', text: 'The message access could not be loaded.' }); }); return () => { live = false; }; }, [load]);
  async function flip() {
    if (access === null || busy) return;
    const on = !access.on;
    setBusy(true); setNote(null);
    try { setAccess(await apiSend<PinAccess>('/api/v1/messages/pin-access', 'PUT', { membership_id: membershipId, location_id: locationId, on }, idempotencyKey('pin-access'))); setNote({ tone: 'success', text: on ? `Saved. ${name} can pin announcements.` : `Saved. ${name} can’t pin announcements.` }); }
    catch (error) { setNote({ tone: 'error', text: error instanceof Error ? error.message : 'Not saved. Try again.' }); } finally { setBusy(false); }
  }
  return <section className="person-access__group" aria-label="Messages"><h3>Messages</h3>
    <div className="access-row"><div className="access-row__line"><div className="access-row__text"><span className="access-row__name"><strong>Pin announcements</strong></span><small>Every employee can post. Pinning keeps a post at the top. Off until you turn it on. Saved right away.</small></div>
      {access !== null && <button type="button" role="switch" className="access-switch" aria-checked={access.on} aria-label="Pin announcements" disabled={busy || !access.editable} onClick={() => void flip()}><span /></button>}</div></div>
    <p className="field-note">Private chats stay private: no access setting opens another person’s private chat, not even for the owner.</p>
    {note !== null && <p role={note.tone === 'error' ? 'alert' : 'status'} className={`module-message module-message--${note.tone}`}>{note.text}</p>}</section>;
}
