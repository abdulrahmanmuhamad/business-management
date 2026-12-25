'use client';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { apiGet, apiSend, ApiRequestError, idempotencyKey } from '../module-client-utils';
import { PinAnnouncements } from '../messages/pin-access';
import { areaGroups, areaWords, choiceHelp, choiceName, levelText, type AreaId, type ChoiceId } from './access-words';

interface Area { readonly area: AreaId; readonly available: boolean; readonly on: boolean; readonly choices: readonly ChoiceId[]; readonly chosen: readonly ChoiceId[]; readonly normal: readonly ChoiceId[] }
interface Access { readonly role: string; readonly can_edit: boolean; readonly version: string; readonly areas: readonly Area[] }
type Draft = Partial<Record<AreaId, { readonly on: boolean; readonly chosen: readonly ChoiceId[] }>>;
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(item => b.includes(item));

/** The "i" next to a permission: opens on hover with a mouse, and on a press everywhere. On a phone it is a sheet. */
export function Explain({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false), pinned = useRef(false), box = useRef<HTMLSpanElement>(null), note = useRef<HTMLSpanElement>(null), id = useId();
  const close = useCallback(() => { pinned.current = false; setOpen(false); }, []);
  useEffect(() => {
    if (!open) return;
    // Near the bottom of the window the explanation would be cut off: bring it into view.
    note.current?.scrollIntoView?.({ block: 'nearest' });
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open, close]);
  return <span className="explain" ref={box} onPointerEnter={event => { if (event.pointerType === 'mouse') setOpen(true); }}
    onPointerLeave={event => { if (event.pointerType === 'mouse' && !pinned.current) setOpen(false); }}>
    <button type="button" className="explain__button" aria-label={`What does ${label} mean?`} aria-expanded={open} aria-controls={id}
      onClick={() => { if (open && pinned.current) close(); else { pinned.current = true; setOpen(true); } }}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="9" cy="9" r="7.4" /><path d="M9 8.2v4.4M9 5.2v.9" strokeLinecap="round" /></svg>
    </button>
    <span id={id} ref={note} role="note" className="explain__box" hidden={!open}><strong>{label}</strong>{children}<button type="button" className="module-button explain__close" onClick={close}>Got it</button></span>
  </span>;
}

export function PersonAccessEditor({ membershipId, name, locationId, locationName, onDirty, onSaved }: { readonly membershipId: string; readonly name: string; readonly locationId: string | null;
  readonly locationName: string; readonly onDirty: (dirty: boolean) => void; readonly onSaved: () => void }) {
  const [access, setAccess] = useState<Access | null>(null), [draft, setDraft] = useState<Draft>({}), [open, setOpen] = useState<AreaId | null>(null);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<{ readonly tone: 'success' | 'error'; readonly text: string } | null>(null);
  const alive = useRef(true), first = name.split(/\s+/u)[0] ?? name;
  const load = useCallback(async () => {
    try {
      const value = await apiGet<Access>(`/api/v1/person-access?${new URLSearchParams({ membership: membershipId, ...(locationId === null ? {} : { location: locationId }) })}`);
      if (alive.current) setAccess(value);
    } catch (error) { if (alive.current) { setAccess(null); setMessage({ tone: 'error', text: error instanceof Error ? error.message : 'Access could not be loaded.' }); } }
  }, [membershipId, locationId]);
  useEffect(() => { alive.current = true; const timer = window.setTimeout(() => void load(), 0); return () => { alive.current = false; window.clearTimeout(timer); }; }, [load]);

  const areas = access?.areas ?? [], now = (area: Area) => draft[area.area] ?? { on: area.on, chosen: area.chosen };
  const changed = areas.filter(area => { const value = now(area); return value.on !== area.on || !same(value.chosen, area.chosen); });
  const dirty = changed.length > 0;
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);
  if (access === null) return message === null ? <p role="status">Loading access…</p> : <p role="alert" className="module-message module-message--error">{message.text}</p>;
  const locked = !access.can_edit || busy;
  const set = (area: Area, on: boolean, chosen: readonly ChoiceId[]) => { setMessage(null); setDraft(value => ({ ...value, [area.area]: { on, chosen: area.choices.filter(item => chosen.includes(item)) } })); };
  const flip = (area: Area) => { const value = now(area); if (value.on) { set(area, false, []); if (open === area.area) setOpen(null); } else set(area, true, area.on ? area.chosen : area.normal); };
  const pick = (area: Area, choice: ChoiceId, on: boolean) => {
    const value = now(area);
    if (!on && choice === 'see') { set(area, false, []); setOpen(null); return; }
    set(area, true, on ? [...value.chosen, 'see', choice] : value.chosen.filter(item => item !== choice));
  };
  async function save() {
    if (access === null || !dirty) return;
    setBusy(true); setMessage(null);
    try {
      const value = await apiSend<Access>('/api/v1/person-access', 'PUT', { membership_id: membershipId, location_id: locationId, version: access.version,
        changes: changed.map(area => ({ area: area.area, ...now(area) })) }, idempotencyKey('person-access'));
      if (!alive.current) return;
      setAccess(value); setDraft({}); setMessage({ tone: 'success', text: `Saved. ${name}’s access is updated.` }); onSaved();
    } catch (error) {
      if (!alive.current) return;
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : 'Not saved. Try again.' });
      if (error instanceof ApiRequestError && error.status === 409) { setDraft({}); await load(); }
    } finally { if (alive.current) setBusy(false); }
  }
  const usable = areas.filter(area => area.available), where = locationId === null ? 'every store' : locationName;
  return <div className="person-access">
    <p className="person-access__summary"><strong>{access.role === 'primary_owner' ? 'The owner always has full access.' : `${first} can use ${usable.filter(area => now(area).on).length} of ${usable.length} ${usable.length === 1 ? 'area' : 'areas'} at ${where}.`}</strong>
      {access.can_edit ? ' Press the i next to anything to see what it does.' : access.role === 'primary_owner' ? ' It can’t be changed.' : ' Only the owner can change it.'}</p>
    {areaGroups.map(group => { const rows = group.areas.flatMap(id => areas.filter(area => area.area === id && (area.available || access.role === 'employee' && id !== 'invite')));
      return rows.length === 0 ? null : <section key={group.label} className="person-access__group" aria-label={group.label}><h3>{group.label}</h3>
      {rows.map(area => { const value = now(area), text = areaWords[area.area], showing = open === area.area && value.on;
        const isDefault = access.role === 'employee' && value.on && same(value.chosen, area.normal);
        return <div key={area.area} className="access-row" data-off={area.available ? undefined : ''}>
          <div className="access-row__line">
            <div className="access-row__text"><span className="access-row__name"><strong>{text.name}</strong>
              <Explain label={text.name}><span><b>They can:</b> {text.can}</span><span><b>They still can’t:</b> {text.cannot}</span></Explain></span><small>{text.short}</small></div>
            <span className="access-row__level">{levelText({ ...area, ...value }, access.role)}</span>
            {area.choices.length > 0 && value.on && <button type="button" className="module-button module-button--secondary access-row__choose" aria-expanded={showing}
              aria-label={`${showing ? 'Close' : 'Choose'} what they can do in ${text.name}`} onClick={() => setOpen(showing ? null : area.area)}>{showing ? 'Close' : 'Choose'}</button>}
            {area.available && <button type="button" role="switch" className="access-switch" aria-checked={value.on} aria-label={text.name} disabled={locked} onClick={() => flip(area)}><span /></button>}
          </div>
          {showing && <div className="access-choices" role="group" aria-label={`What they can do in ${text.name}`}>
            {area.choices.map(choice => <div key={choice} className="access-choice"><label><input type="checkbox" checked={value.chosen.includes(choice)} disabled={locked}
              onChange={event => pick(area, choice, event.target.checked)} />{choiceName(choice)}</label><Explain label={choiceName(choice)}><span>{choiceHelp(choice, area.area)}</span></Explain></div>)}
            {access.role === 'employee' && <p className="access-choices__note">Every new employee starts with See, Add, Fix and Cancel.
              {!isDefault && !locked && <button type="button" className="module-button module-button--secondary" onClick={() => set(area, true, area.normal)}>Back to default</button>}</p>}
          </div>}
        </div>; })}
    </section>; })}
    {access.role === 'employee' && locationId !== null && <PinAnnouncements membershipId={membershipId} locationId={locationId} name={name} />}
    {access.role === 'employee' && <p className="field-note">The other areas are for managers. To give them to {first}, change the role first.</p>}
    {message !== null && <p role={message.tone === 'error' ? 'alert' : 'status'} className={`module-message module-message--${message.tone}`}>{message.text}</p>}
    {dirty && <div className="access-save" role="region" aria-label="Unsaved changes"><p><strong>{changed.length === 1 ? '1 change not saved' : `${changed.length} changes not saved`}</strong>
      <small>{changed.map(area => `${areaWords[area.area].name}: ${levelText({ ...area, ...now(area) }, access.role)}`).join(' · ')}</small></p>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => { setDraft({}); setMessage(null); }}>Undo</button>
      <button type="button" className="module-button" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save changes'}</button></div>}
  </div>;
}
