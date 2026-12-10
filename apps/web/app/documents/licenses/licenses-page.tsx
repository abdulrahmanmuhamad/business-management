'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { LicenseFields, LicenseRecord, LicenseReminder, LicenseRecipient } from '@bm/database';
import { apiGet, apiSend, ApiRequestError, idempotencyKey } from '../../module-client-utils';
import { KeptNotice, useKeptState } from '../../form-session';
import { MyLicenseSms, LicenseSmsRecipients } from './license-sms';
import { PdfPages } from '../pdf-pages';
import '../../landing/landing.css';
import '../documents.css';
import './licenses.css';

interface Location { readonly id: string; readonly name: string }
interface Person { readonly membership_id: string; readonly name: string; readonly email_available: boolean }
interface Listing { readonly items: readonly LicenseRecord[]; readonly recipients: readonly Person[]; readonly timezone: string }
interface Group { readonly location: Location; readonly data: Listing | null; readonly error: string | null }
const root = (locationId: string) => `/api/v1/locations/${locationId}/licenses`;
const issue = (error: unknown) => error instanceof ApiRequestError ? error.message : error instanceof Error ? error.message : 'Something went wrong. Please retry.';
const blankFields = (): LicenseFields => ({ name: '', number: null, issuer: null, issue_date: null, effective_date: null, expiry_date: null,
  no_expiration: false, licensed_business: null, address: null, notes: null, renewal_approach: null, renewal_method: 'other', renewal_url: null, renewal_address: null });
const labels = { needs_review: 'Needs review', active: 'Active', expiring_soon: 'Expiring soon', expired: 'Expired', no_expiration: 'No expiration' };
const date = (value: string | null) => value ? new Date(`${value}T12:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : 'Not entered';
const docUrl = (locationId: string, licenseId: string, documentId: string) => `${root(locationId)}/${licenseId}/documents/${documentId}/content`;

export function LicensesPage({ locations, locationId, initialLicense }: { readonly locations: Location[]; readonly locationId: string | null; readonly initialLicense: string | null }) {
  const [groups, setGroups] = useState<Group[]>([]), [problem, setProblem] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ location: Location; record: LicenseRecord | null; renewal: boolean; people: readonly Person[]; timezone: string } | null>(null);
  const [query, setQuery] = useState(''), [filter, setFilter] = useState('all'), [loading, setLoading] = useState(true);
  const initialOpened = useRef(false), revision = useRef(0);
  const load = useCallback(async () => {
    const generation = ++revision.current;
    setLoading(true);
    const targets = locationId === null ? locations : locations.filter(location => location.id === locationId);
    const result = await Promise.all(targets.map(async location => {
      try { return { location, data: await apiGet<Listing>(root(location.id)), error: null }; }
      catch (error) { return { location, data: null, error: issue(error) }; }
    }));
    if (generation === revision.current) { setGroups(result); setLoading(false); }
  }, [locations, locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => { window.clearTimeout(timer); }; }, [load]);
  useEffect(() => {
    if (initialOpened.current || initialLicense === null || loading) return;
    const group = groups.find(group => group.data?.items.some(item => item.id === initialLicense));
    if (!group?.data) return;
    initialOpened.current = true;
    void apiGet<LicenseRecord>(`${root(group.location.id)}/${initialLicense}`).then(record => {
      setEditor({ location: group.location, record, people: group.data?.recipients ?? [], timezone: group.data?.timezone ?? 'UTC', renewal: false });
    }).catch(error => setProblem(issue(error)));
  }, [groups, initialLicense, loading]);
  async function open(group: Group, record: LicenseRecord | null) {
    if (!group.data) return;
    setProblem(null); setNotice(null);
    try {
      const detail = record === null ? null : await apiGet<LicenseRecord>(`${root(group.location.id)}/${record.id}`);
      setEditor({ location: group.location, record: detail, renewal: false, people: group.data.recipients, timezone: group.data.timezone });
    } catch (error) { setProblem(issue(error)); }
  }
  const selected = locations.find(location => location.id === locationId);
  if (editor !== null) return <LicenseEditor key={`${editor.location.id}:${editor.record?.id ?? 'new'}:${editor.renewal}`} {...editor}
    onBack={() => { setEditor(null); void load(); }}
    onSaved={record => { setEditor(null); setNotice(record.has_draft ? 'Draft saved. Review the details before activating reminders.' : 'License confirmed and reminder schedule saved.'); void load(); }} />;
  return <div className="ld dc lc">
    <div className="ld-head"><p className="ld-eyebrow">{selected?.name ?? 'All authorized locations'}</p><h1>Licenses &amp; permits</h1>
      <p>Keep the original, renewal instructions and reminders together.</p></div>
    <div className="lc-actions"><a className="dc-btn dc-btn--outline" href={`/documents${locationId ? `?location=${locationId}` : ''}`}>‹ Documents</a>
      <button className="dc-btn dc-btn--outline" type="button" onClick={() => void load()}>Refresh</button></div>
    {notice && <p className="dc-ok" role="status">{notice}</p>}{problem && <p className="dc-error" role="alert">{problem}</p>}
    <MyLicenseSms />
    <div className="lc-filters"><label>Search licenses<input type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label>Status<select value={filter} onChange={event => setFilter(event.target.value)}><option value="all">All statuses</option>{Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label></div>
    {loading && <p role="status">Loading licenses…</p>}
    {groups.map(group => <section key={group.location.id} className="lc-location" aria-label={`${group.location.name} licenses`}>
      <div className="lc-actions"><h2>{group.location.name}</h2>{group.data && <button className="dc-btn" type="button" onClick={() => void open(group, null)}>+ Add license</button>}</div>
      {group.error && <p className="dc-error" role="alert">{group.error}</p>}
      {group.data && <ul className="lc-register">{group.data.items.filter(item => (filter === 'all' || item.status === filter)
        && [item.fields.name, item.fields.number, item.fields.issuer, item.fields.licensed_business, item.current?.fields.name, item.current?.fields.number, item.current?.fields.issuer].join(' ').toLowerCase().includes(query.toLowerCase())).map(item => {
        const fields = item.current?.fields ?? item.fields;
        return <li key={item.id}><button className="lc-license" type="button" onClick={() => void open(group, item)}>
          <span className="lc-license__title"><strong>{fields.name || 'Untitled license'}</strong><span className={`lc-status lc-status--${item.status}`}>{labels[item.status]}</span></span>
          <span>{fields.number || 'Number not entered'} · {fields.issuer || 'Issuer not entered'}</span>
          <span>{fields.no_expiration ? 'No expiration' : `Expires ${date(fields.expiry_date)}`}{item.has_draft && item.current ? ' · Renewal or changes awaiting review' : ''}</span>
        </button></li>;
      })}</ul>}
      {group.data?.items.length === 0 && <p>No licenses yet. Upload a document or enter the details manually.</p>}
    </section>)}
  </div>;
}

interface EditValue { fields: LicenseFields; reminders: LicenseReminder[]; recipients: LicenseRecipient[]; documentId: string | null; renewal: boolean; baseVersion: number | null }
function LicenseEditor({ location, record, renewal, people, timezone, onBack, onSaved }: { readonly location: Location; readonly record: LicenseRecord | null; readonly renewal: boolean;
  readonly people: readonly Person[]; readonly timezone: string; readonly onBack: () => void; readonly onSaved: (record: LicenseRecord) => void }) {
  const [current, setCurrent] = useState(record), [editing, setEditing] = useState(record === null || !record.confirmed || record.has_draft);
  const [initial, setInitial] = useState<EditValue>(() => ({ fields: record?.fields ?? blankFields(), reminders: [...(record?.reminders ?? [30, 15, 7].map(days_before => ({ days_before, time: '09:00' })))], recipients: [...(record?.recipients ?? [])], documentId: record?.document_id ?? null, renewal: renewal || record?.draft_renewal === true, baseVersion: record?.version ?? null }));
  const [value, setValue] = useState<EditValue>(initial), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const [reading, setReading] = useState(false), [uploadLabel, setUploadLabel] = useState(''), [preview, setPreview] = useState<{ name: string; media_type: string } | null>(record?.document ?? null);
  const [suggestion, setSuggestion] = useState<LicenseRecord | null>(null);
  const generation = useRef(0), fileInput = useRef<HTMLInputElement>(null);
  const renewing = value.renewal;
  const kept = useKeptState({ kind: 'documents.license', path: root(location.id), record: current?.id ?? 'new', label: 'License details and renewal instructions', value, initial, restore: restored => { setValue(restored); setEditing(true); } });
  const field = (key: keyof LicenseFields, next: string | boolean) => setValue(old => ({ ...old, fields: { ...old.fields, [key]: typeof next === 'string' && key !== 'name' ? next || null : next } }));
  const source = value.documentId && current ? docUrl(location.id, current.id, value.documentId) : null;
  useEffect(() => {
    if (!current || !['queued', 'reading'].includes(current.extraction?.status ?? '')) return;
    let alive = true;
    const timer = window.setInterval(() => {
      void apiGet<LicenseRecord>(`${root(location.id)}/${current.id}`).then(next => {
        if (!alive) return;
        if (!['queued', 'reading'].includes(next.extraction?.status ?? '')) { window.clearInterval(timer); setSuggestion(next); setReading(false); }
      }).catch(() => { if (alive) { setReading(false); setProblem('Could not check document reading. Use Refresh reading or enter the details manually.'); } });
    }, 3000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [current, location.id]);
  function acceptReading(next: LicenseRecord) {
    // Extraction is a suggestion: never replace the user's renewal instructions or other typing in the background.
    const extracted = next.extraction?.fields ?? {};
    setValue(old => ({ ...old, baseVersion: next.version, fields: { ...old.fields, ...Object.fromEntries(Object.entries(extracted).filter(([key, item]) => !key.startsWith('renewal_') && item !== null)) } }));
    setCurrent(next); setSuggestion(null); setReading(false);
  }
  async function refresh() {
    if (!current) return;
    try { const next = await apiGet<LicenseRecord>(`${root(location.id)}/${current.id}`); setSuggestion(next); setReading(['queued', 'reading'].includes(next.extraction?.status ?? '')); }
    catch (error) { setProblem(issue(error)); }
  }
  async function save(confirm: boolean, documentId = value.documentId, uploaded?: { name: string; media_type: string }) {
    if (busy) return;
    setBusy(true); setProblem(null); kept.markSubmitted();
    try {
      const next = await apiSend<LicenseRecord>(`${root(location.id)}${current ? `/${current.id}` : ''}`, current ? 'PATCH' : 'POST', {
        expected_version: value.baseVersion, document_id: documentId, fields: value.fields, reminders: value.fields.no_expiration ? [] : value.reminders,
        recipients: value.recipients, confirm, renewal: renewing
      }, idempotencyKey('license'));
      kept.confirmSaved();
      if (uploaded) { const nextValue = { ...value, documentId, baseVersion: next.version }; setInitial(nextValue); setValue(nextValue); setCurrent(next); setPreview(uploaded); setEditing(true); setReading(['queued', 'reading'].includes(next.extraction?.status ?? '')); }
      else onSaved(next);
    } catch (error) { setProblem(issue(error)); }
    finally { setBusy(false); }
  }
  async function upload(file: File | undefined) {
    if (!file || busy) return;
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024 || file.size === 0) { setProblem('Choose a PDF, JPEG, PNG or WebP file up to 20 MB.'); return; }
    const token = ++generation.current;
    setBusy(true); setProblem(null); setUploadLabel('Uploading the original…');
    try {
      const started = await apiSend<{ upload_id: string; chunk_size: number; chunks: number }>('/api/v1/documents/uploads', 'POST', {
        scope: location.id, parent_id: null, name: file.name, media_type: file.type, byte_size: file.size, visibility: 'managers'
      }, idempotencyKey('license-document'));
      for (let part = 0; part < started.chunks; part++) {
        const response = await fetch(`/api/v1/documents/uploads/${started.upload_id}/parts/${part}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: file.slice(part * started.chunk_size, (part + 1) * started.chunk_size) });
        if (!response.ok) throw new Error('Part of the document did not upload. Your entries are kept; please retry.');
      }
      const done = await apiSend<{ id: string }>(`/api/v1/documents/uploads/${started.upload_id}/finish`, 'POST', {}, idempotencyKey('license-file-finish'));
      if (token !== generation.current) return;
      // Save directly here: upload and license save are separate transactions, so a failure retains the uploaded id.
      setValue(old => ({ ...old, documentId: done.id }));
      const next = await apiSend<LicenseRecord>(`${root(location.id)}${current ? `/${current.id}` : ''}`, current ? 'PATCH' : 'POST', {
        expected_version: value.baseVersion, document_id: done.id, fields: value.fields, reminders: value.fields.no_expiration ? [] : value.reminders,
        recipients: value.recipients, confirm: false, renewal: renewing
      }, idempotencyKey('license-read'));
      const nextValue = { ...value, documentId: done.id, baseVersion: next.version }; setInitial(nextValue); setValue(nextValue); setCurrent(next); setPreview({ name: file.name, media_type: file.type });
      setReading(['queued', 'reading'].includes(next.extraction?.status ?? '')); kept.confirmSaved();
    } catch (error) { setProblem(issue(error)); }
    finally { setBusy(false); setUploadLabel(''); if (fileInput.current) fileInput.current.value = ''; }
  }
  function renew() {
    setEditing(true); setValue(old => ({ ...old, renewal: true, documentId: null, fields: { ...old.fields, issue_date: null, effective_date: null, expiry_date: null, no_expiration: false } }));
    setPreview(null); setSuggestion(null);
  }
  const textField = (key: keyof LicenseFields, label: string, type = 'text', maxLength = 300) => <label key={key}>{label}<input name={key} type={type} maxLength={maxLength} value={String(value.fields[key] ?? '')}
    disabled={busy || !editing || (key === 'expiry_date' && value.fields.no_expiration)} required={key === 'name' || (key === 'expiry_date' && !value.fields.no_expiration)} onChange={event => field(key, event.target.value)} /></label>;
  const submit = (event: FormEvent) => { event.preventDefault(); void save(true); };
  const readingOnlyChange = suggestion !== null && value.baseVersion !== null && (suggestion.version === value.baseVersion
    || (suggestion.version === value.baseVersion + 1 && suggestion.history[0]?.action === 'extracted'));
  return <div className="ld dc lc">
    <div className="ld-head"><p className="ld-eyebrow">{location.name}</p><h1>{renewing ? 'Renew license' : current?.fields.name || 'Add license'}</h1>
      <p>{renewing ? 'Your current license and reminders stay active until this renewal is confirmed.' : 'Review the document and details before activating reminders.'}</p></div>
    <div className="lc-actions"><button className="dc-btn dc-btn--outline" type="button" disabled={busy} onClick={onBack}>‹ Licenses &amp; permits</button>
      {!editing && <><button className="dc-btn" type="button" onClick={() => setEditing(true)}>Edit details &amp; reminders</button><button className="dc-btn dc-btn--outline" type="button" onClick={renew}>Upload renewal</button></>}</div>
    {problem && <p className="dc-error" role="alert">{problem}</p>}
    <KeptNotice session={kept} />
    <div className="lc-review">
      <aside className="lc-original" aria-label="Original document"><h2>Original document</h2>
        {editing && <label className="lc-upload">Upload a license<input ref={fileInput} type="file" accept="application/pdf,image/jpeg,image/png,image/webp" disabled={busy} onChange={event => void upload(event.target.files?.[0])} /></label>}
        {uploadLabel && <p role="status">{uploadLabel}</p>}
        <p>Photos and PDFs up to 20 MB. You can also enter the details manually.</p>
        {source && <><a className="dc-btn dc-btn--outline" href={source}>Download original</a>
          {preview?.media_type === 'application/pdf' ? <PdfPages url={`${source}?view=1`} name={preview.name} />
            : preview?.media_type.startsWith('image/') ? <LicenseImage url={`${source}?view=1`} name={preview.name} /> : <a href={`${source}?view=1`} target="_blank" rel="noreferrer">Open original</a>}</>}
        {!source && <p>No document attached yet.</p>}
        {(reading || ['queued', 'reading'].includes(current?.extraction?.status ?? '')) && <p role="status">Document reading is pending. You can enter details now and check back for the reading.</p>}
        {current?.extraction?.status === 'failed' && <p>The document could not be read. Enter the details manually or upload a clearer copy.</p>}
        {current && <button className="dc-btn dc-btn--outline" type="button" disabled={busy} onClick={() => void refresh()}>{current.extraction ? 'Refresh reading' : 'Compare saved version'}</button>}
        {suggestion && editing && <div className="lc-suggestion"><p>The latest saved version is {suggestion.version}. Review any changes before saving. Applying the reading replaces printed details in this form. Your renewal instructions stay as entered.</p>
          {readingOnlyChange ? <>{suggestion.extraction?.fields && <button className="dc-btn" type="button" onClick={() => acceptReading(suggestion)}>Apply document reading</button>}
            <button className="dc-btn dc-btn--outline" type="button" onClick={() => { setValue(old => ({ ...old, baseVersion: suggestion.version })); setCurrent(suggestion); setSuggestion(null); setReading(false); }}>Keep my entries</button></>
            : <><p>Someone saved changes while you were editing. Your entries have not been overwritten.</p><dl>{Object.keys(value.fields).filter(key => value.fields[key as keyof LicenseFields] !== suggestion.fields[key as keyof LicenseFields]).map(key => <div key={key}><dt>{key.replaceAll('_', ' ')}</dt><dd>Saved: {String(suggestion.fields[key as keyof LicenseFields] ?? 'Not entered')}</dd><dd>Your entry: {String(value.fields[key as keyof LicenseFields] ?? 'Not entered')}</dd></div>)}</dl>
              <button className="dc-btn dc-btn--outline" type="button" onClick={() => { const latest = { fields: suggestion.fields, reminders: [...suggestion.reminders], recipients: [...suggestion.recipients], documentId: suggestion.document_id, renewal: suggestion.draft_renewal, baseVersion: suggestion.version }; kept.cancel(); setInitial(latest); setValue(latest); setCurrent(suggestion); setPreview(suggestion.document); setSuggestion(null); }}>Replace my entries with saved version</button></>}
        </div>}
      </aside>
      <form className="lc-form" onSubmit={submit}>
        <h2>License details</h2><div className="lc-fields">{textField('name', 'License name / type')}{textField('number', 'License number')}{textField('issuer', 'Issuer')}
          {textField('issue_date', 'Issue date', 'date')}{textField('effective_date', 'Effective date', 'date')}{textField('expiry_date', 'Expiration date', 'date')}
          <label className="lc-check"><input type="checkbox" checked={value.fields.no_expiration} disabled={busy || !editing} onChange={event => setValue(old => ({ ...old, fields: { ...old.fields, no_expiration: event.target.checked, expiry_date: event.target.checked ? null : old.fields.expiry_date } }))} />This license has no expiration</label>
          {textField('licensed_business', 'Licensed business')}{textField('address', 'Licensed address', 'text', 1000)}</div>
        <label htmlFor="license-notes">Additional details</label><textarea id="license-notes" name="notes" maxLength={4000} value={value.fields.notes ?? ''} disabled={busy || !editing} onChange={event => field('notes', event.target.value)} />
        <h2>Renewal approach</h2><p>Your instructions for renewing this license. Document reading never overwrites these.</p>
        <label htmlFor="license-renewal-method">Renewal method</label><select id="license-renewal-method" name="renewal_method" value={value.fields.renewal_method} disabled={busy || !editing} onChange={event => field('renewal_method', event.target.value)}>
          <option value="other">Other / not specified</option><option value="online">Online</option><option value="in_person">In person</option></select>
        <label htmlFor="license-renewal-approach">Renewal approach</label><textarea id="license-renewal-approach" name="renewal_approach" maxLength={4000} placeholder="For example: renew online, or visit the licensing office with the current permit and payment." value={value.fields.renewal_approach ?? ''} disabled={busy || !editing} onChange={event => field('renewal_approach', event.target.value)} />
        {textField('renewal_url', 'Renewal website (https://)', 'url', 2000)}{textField('renewal_address', 'Renewal office address', 'text', 1000)}
        {!editing && value.fields.renewal_url && <a href={value.fields.renewal_url} target="_blank" rel="noreferrer noopener">Open renewal website ↗</a>}
        <h2>Expiration reminders</h2><p>Up to three occasions, using {timezone}. Each selected channel is sent independently.</p>
        {value.fields.no_expiration ? <p>No expiration reminders for this license.</p> : <div className="lc-reminders">{value.reminders.map((reminder, index) => <fieldset key={index} disabled={busy || !editing}><legend>Reminder {index + 1}</legend>
          <label>Days before expiration<input type="number" min={0} max={3650} required value={reminder.days_before} onChange={event => setValue(old => ({ ...old, reminders: old.reminders.map((item, i) => i === index ? { ...item, days_before: Number(event.target.value) } : item) }))} /></label>
          <label>Local time<input type="time" required value={reminder.time} onChange={event => setValue(old => ({ ...old, reminders: old.reminders.map((item, i) => i === index ? { ...item, time: event.target.value } : item) }))} /></label>
          {value.fields.expiry_date && <span>Scheduled date: {date(new Date(Date.parse(`${value.fields.expiry_date}T12:00:00Z`) - reminder.days_before * 86400000).toISOString().slice(0, 10))}</span>}
          <button className="dc-btn dc-btn--outline" type="button" onClick={() => setValue(old => ({ ...old, reminders: old.reminders.filter((_, i) => i !== index) }))}>Remove reminder {index + 1}</button>
        </fieldset>)}{editing && value.reminders.length < 3 && <button className="dc-btn dc-btn--outline" type="button" disabled={busy} onClick={() => setValue(old => ({ ...old, reminders: [...old.reminders, { days_before: [30, 15, 7, 1, 0].find(days => !old.reminders.some(item => item.days_before === days)) ?? 0, time: '09:00' }] }))}>+ Add reminder</button>}</div>}
        <fieldset disabled={busy || !editing}><legend>Who receives reminders?</legend><p>Only people who can currently access this location and license are eligible. Selecting Email enables license reminder emails for that person.</p>
          {people.map(person => { const selected = value.recipients.find(item => item.membership_id === person.membership_id); const toggle = (channel: 'email' | 'app', checked: boolean) => setValue(old => {
            const next = { membership_id: person.membership_id, email: false, app: false, ...old.recipients.find(item => item.membership_id === person.membership_id), [channel]: checked };
            return { ...old, recipients: [...old.recipients.filter(item => item.membership_id !== person.membership_id), ...(next.app || next.email ? [next] : [])] };
          }); return <div className="lc-person" key={person.membership_id}><strong>{person.name}</strong>
            <label className="lc-check"><input type="checkbox" aria-label={`App for ${person.name}`} checked={selected?.app ?? false} onChange={event => toggle('app', event.target.checked)} />App notification</label>
            <label className="lc-check"><input type="checkbox" aria-label={`Email for ${person.name}`} checked={selected?.email ?? false} disabled={!person.email_available} onChange={event => toggle('email', event.target.checked)} />Email{!person.email_available && ' (verified address needed)'}</label></div>;
          })}</fieldset>
        {editing && <div className="lc-actions"><button className="dc-btn" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Confirm license & reminders'}</button>
          <button className="dc-btn dc-btn--outline" type="button" disabled={busy} onClick={() => void save(false)}>Save draft</button></div>}
      </form>
    </div>
    {current?.confirmed && !editing && <LicenseSmsRecipients key={current.id} locationId={location.id} licenseId={current.id} />}
    {current && <section className="lc-history"><h2>History</h2><ul>{current.history.map(item => <li key={item.version}>Version {item.version} · {item.action} · {new Date(item.created_at).toLocaleString()}
      {item.document_id && <> · <a href={docUrl(location.id, current.id, item.document_id)}>Original document</a></>}</li>)}</ul>
      <h2>Reminder delivery history</h2>{current.deliveries.length === 0 ? <p>No reminders sent yet.</p> : <ul>{current.deliveries.map((item, index) => <li key={index}>{item.recipient_name} · {item.channel} · {item.days_before} days before expiration · {item.status} · {new Date(item.scheduled_at).toLocaleString()}</li>)}</ul>}</section>}
  </div>;
}

function LicenseImage({ url, name }: { readonly url: string; readonly name: string }) {
  // Private originals stay on the authenticated streaming route, including its live access checks.
  // eslint-disable-next-line @next/next/no-img-element -- private image streamed by the app
  return <img className="lc-image" src={url} alt={name} loading="lazy" decoding="async" />;
}
