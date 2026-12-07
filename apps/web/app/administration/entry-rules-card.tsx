'use client';
import { KeptForm } from "../form-session";
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { LastChanged } from './last-changed';
import { apiGet, apiSend, idempotencyKey, moneyMinorUnits } from '../module-client-utils';

interface ShiftAccess { readonly shift_only: boolean; readonly grace_minutes: number; readonly version: number; readonly can_edit: boolean }
interface Limit { readonly large_amount_minor_units: string; readonly version: number; readonly can_edit: boolean }
interface PhotoRule { readonly required: boolean; readonly version: number; readonly can_edit: boolean }
interface Rules { readonly access: ShiftAccess | null; readonly limit: Limit | null; readonly photo: PhotoRule | null }
const dollars = (minor: string) => (Number(minor) / 100).toFixed(2);
const editable = <T extends { readonly can_edit: boolean }>(value: T | null): T | null => value !== null && value.can_edit ? value : null;

/**
 * Owner/partner: the entry rules for a location on one card with one Save. Each rule keeps its own
 * endpoint, version and authorization; only the rules that changed are sent.
 */
export function EntryRulesCard({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const [rules, setRules] = useState<Rules | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const root = `/api/v1/locations/${locationId}`;
    const [access, limit, photo] = await Promise.allSettled([
      apiGet<ShiftAccess>(`${root}/shift-access`), apiGet<Limit>(`${root}/amount-limit`), apiGet<PhotoRule>(`${root}/entry-photo-rule`)
    ]);
    setRules({
      access: access.status === 'fulfilled' ? editable(access.value) : null,
      limit: limit.status === 'fulfilled' ? editable(limit.value) : null,
      photo: photo.status === 'fulfilled' ? editable(photo.value) : null
    });
  }, [locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (rules === null) return;
    const form = new FormData(event.currentTarget), root = `/api/v1/locations/${locationId}`;
    const jobs: Array<{ name: string; run: () => Promise<unknown> }> = [];
    if (rules.access) {
      const shiftOnly = form.get('shift_only') === 'on', grace = Number(form.get('grace')), access = rules.access;
      if (!Number.isInteger(grace) || grace < 0 || grace > 240) return setMessage('Enter a grace between 0 and 240 minutes.');
      if (shiftOnly !== access.shift_only || grace !== access.grace_minutes) {
        jobs.push({ name: 'Shift-only entry', run: () => apiSend(`${root}/shift-access`, 'PUT',
          { shift_only: shiftOnly, grace_minutes: grace, expected_version: access.version }, idempotencyKey('shift-access')) });
      }
    }
    if (rules.limit) {
      const minor = moneyMinorUnits(String(form.get('limit') ?? '')), limit = rules.limit;
      if (minor === null || Number(minor) < 100) return setMessage('Enter an amount of at least $1.00.');
      if (minor !== limit.large_amount_minor_units) {
        jobs.push({ name: 'Large-amount limit', run: () => apiSend(`${root}/amount-limit`, 'PUT',
          { large_amount_minor_units: minor, expected_version: limit.version }, idempotencyKey('amount-limit')) });
      }
    }
    if (rules.photo) {
      const required = form.get('required') === 'on', photo = rules.photo;
      if (required !== photo.required) {
        jobs.push({ name: 'Photo with entries', run: () => apiSend(`${root}/entry-photo-rule`, 'PUT',
          { required, expected_version: photo.version }, idempotencyKey('entry-photo-rule')) });
      }
    }
    if (jobs.length === 0) return setMessage('No changes to save.');
    setBusy(true); setMessage('');
    const saved: string[] = [];
    try {
      for (const job of jobs) { await job.run(); saved.push(job.name); }
      await load(); setMessage('Entry rules saved.');
    } catch (error) {
      await load();
      setMessage(`${saved.length > 0 ? `Saved: ${saved.join(', ')}. ` : ''}Not saved: ${jobs.filter(job => !saved.includes(job.name)).map(job => job.name).join(', ')}. ${error instanceof Error ? error.message : 'Refresh and try again.'}`);
    } finally { setBusy(false); }
  }
  if (rules === null || (rules.access === null && rules.limit === null && rules.photo === null)) return null;
  const version = `${rules.access?.version ?? 'x'}-${rules.limit?.version ?? 'x'}-${rules.photo?.version ?? 'x'}`;
  return <KeptForm kind="setup.entry-rules" locationId={locationId} label="Entry rules" className="module-card module-form setup-card" onSubmit={event => void save(event)} aria-label={`Entry rules · ${locationName}`} key={version}>
    <h2>Entry rules</h2>
    {rules.access && <>
      <div className="setup-row"><div><strong>Shift-only entry</strong><small>Off-shift employees cannot add Safe Drops, Payouts or Lottery when enabled. Hours, pay and correcting their own entries within 36 hours stay open; managers and owners are never locked.</small></div>
        <label className="setup-toggle"><input type="checkbox" name="shift_only" defaultChecked={rules.access.shift_only} aria-label="Employees enter only during their shift" /></label></div>
      <label className="form-field">Shift grace before and after (minutes)<input name="grace" type="number" min={0} max={240} step={1} inputMode="numeric" required defaultValue={rules.access.grace_minutes} /></label>
    </>}
    {rules.limit && <label className="form-field">Large-amount limit ($)<input name="limit" inputMode="decimal" required defaultValue={dollars(rules.limit.large_amount_minor_units)} /><small className="field-note">Safe Drops and Payouts above this amount need a manager, partner or owner to confirm. Employees cannot save them.</small></label>}
    {rules.photo && <div className="setup-row"><div><strong>Photo with employee entries</strong><small>Required for new Safe Drops and Payouts. Corrections and management entries are exempt.</small></div>
      <label className="setup-toggle"><input type="checkbox" name="required" defaultChecked={rules.photo.required} aria-label="Require a photo with employee Safe Drops and Payouts" /></label></div>}
    <div className="setup-actions"><button className="module-button" disabled={busy}>Save entry rules</button></div>
    {message !== '' && <p role="status">{message}</p>}
    <LastChanged locationId={locationId} box="entry_rules" />
  </KeptForm>;
}
