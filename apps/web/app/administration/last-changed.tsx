'use client';
import { useEffect, useState } from 'react';
import { apiGet, savedChangeEvent } from '../module-client-utils';

/**
 * Owner, 18 Nov 2026: every setup box shows who changed it last and when. The line is highlighted when the
 * other side made the change (an owner sees a manager's change, a manager sees an owner's).
 */
export type SetupBox = 'entry_rules' | 'shift_pattern' | 'cash_settings' | 'modules' | 'sales_categories' | 'pnc_setup' | 'location_settings' | 'pos_setup';
interface Change { readonly by: string; readonly role: string; readonly at: string }
interface Changes { readonly mine: string; readonly changes: Partial<Record<SetupBox, Change>> }

// One read per store, shared by every box; any saved change on the page makes it stale.
const loads = new Map<string, { readonly at: number; readonly value: Promise<Changes | null> }>();
let lastSaved = 0;
if (typeof window !== 'undefined') window.addEventListener(savedChangeEvent, () => { lastSaved = Date.now(); });
function load(locationId: string): Promise<Changes | null> {
  const cached = loads.get(locationId);
  if (cached && cached.at > lastSaved) return cached.value;
  const value = apiGet<Changes>(`/api/v1/locations/${locationId}/setup-changes`).catch(() => null);
  loads.set(locationId, { at: Date.now(), value });
  return value;
}
const roleName: Record<string, string> = { primary_owner: 'owner', partner: 'partner', manager: 'manager', employee: 'employee' };
const side = (role: string) => role === 'manager' ? 'manager' : role === 'primary_owner' || role === 'partner' ? 'owner' : 'other';
const when = (value: string) => new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function LastChanged({ locationId, box }: { readonly locationId: string; readonly box: SetupBox }) {
  const [data, setData] = useState<Changes | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => void load(locationId).then(value => { if (alive) setData(value); });
    const timer = window.setTimeout(read, 0);
    // The change and its audit line are saved together, so a read right after any save shows it.
    const saved = () => { window.setTimeout(read, 0); };
    window.addEventListener(savedChangeEvent, saved);
    return () => { alive = false; window.clearTimeout(timer); window.removeEventListener(savedChangeEvent, saved); };
  }, [locationId]);
  const change = data?.changes[box];
  if (!data || !change) return null;
  const other = side(change.role) !== side(data.mine);
  return <p className={`setup-last-change${other ? ' setup-last-change--other' : ''}`} data-testid={`last-change-${box}`}>
    Last changed by {change.by} ({roleName[change.role] ?? 'former member'}) · {when(change.at)}
  </p>;
}
