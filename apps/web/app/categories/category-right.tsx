'use client';
import { useEffect, useState } from 'react';
import type { CategoryManager } from '@bm/database';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { AutoSwitch } from '../virtual/auto-clock';

/** On a manager's page: may this manager change safe drop and payout categories at the store shown (owner, 31 Dec 2026)? Off until someone allows it. */
export function CategoryRight({ locationId, membershipId, name }: { readonly locationId: string; readonly membershipId: string; readonly name: string }) {
  const url = `/api/v1/locations/${locationId}/category-access/${membershipId}`;
  const [saved, setSaved] = useState<CategoryManager | null>(null), [busy, setBusy] = useState(false), [note, setNote] = useState(''), [problem, setProblem] = useState('');
  useEffect(() => { let live = true; apiGet<CategoryManager>(url).then((value) => { if (live) setSaved(value); }).catch(() => undefined); return () => { live = false; }; }, [url]);
  if (saved === null) return null;
  async function change(allowed: boolean) {
    setBusy(true); setProblem(''); setNote('');
    try { setSaved(await apiSend<CategoryManager>(url, 'PUT', { allowed }, idempotencyKey('category-access'))); setNote('Saved.'); }
    catch (error) { setProblem(error instanceof Error && error.message !== '' ? error.message : 'This was not saved.'); } finally { setBusy(false); }
  }
  return <section className="ve-block" aria-label="Change categories"><div className="ve-row"><span><strong>Change categories</strong><small>Add, rename and remove safe drop and payout categories at this store</small></span>
    <AutoSwitch on={saved.allowed} label={`Change categories for ${name}`} disabled={!saved.can_edit || busy} onChange={(on) => void change(on)} /></div>
    {problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}{note !== '' && <p role="status" className="field-note">{note}</p>}
  </section>;
}
