'use client';
import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';

// Owner, 17 Nov 2026: a manager has everything the owner has at their store. The owner switches areas off here.
type Area = 'operations' | 'schedules' | 'pay' | 'cash' | 'reports' | 'team' | 'settings' | 'invite';
type Access = { readonly areas: readonly { readonly area: Area; readonly on: boolean }[] };
const names: Record<Area, [string, string]> = {
  operations: ['Daily operations', 'Entries, Safe Drops, payouts, lottery, fuel, PNC, EBT and photos'],
  schedules: ['Schedules & hours', 'Build and publish schedules, approve hours and extra time'],
  pay: ['Pay & payroll', 'Employee pay, rates and advances'],
  cash: ['Cash & transfers', '1’s and 5’s, weekend money, transfers, bank accounts and who owes whom'],
  reports: ['Reports & profit', 'Reports, profit, margins and tax review'],
  team: ['Team & access', 'Add people, change Employee/Manager roles and their store access'],
  settings: ['Store settings', 'Store setup, integrations and record keeping'],
  // Owner, 18 Nov 2026: off until the owner turns it on. People the manager invites join the business at this store.
  invite: ['Invite people', 'Invite employees and managers to this store. Off until you turn it on']
};

export function ManagerAccessCard({ location, locationName, membership }: { readonly location: string; readonly locationName: string; readonly membership: string }) {
  const [access, setAccess] = useState<Access | null>(null), [busy, setBusy] = useState<Area | null>(null), [message, setMessage] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setAccess(await apiGet<Access>(`/api/v1/manager-access?${new URLSearchParams({ location, membership })}`)); }
    catch { setAccess(null); }
  }, [location, membership]);
  useEffect(() => { const timer = setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]);
  if (access === null) return null;
  async function flip(area: Area, on: boolean) {
    setBusy(area); setMessage(null);
    try {
      setAccess(await apiSend<Access>('/api/v1/manager-access', 'PUT', { location_id: location, membership_id: membership, area, on }, idempotencyKey('manager-access')));
      setMessage(`${names[area][0]} is ${on ? 'on' : 'off'} for this manager at ${locationName}.`);
    } catch (caught) { setMessage(caught instanceof Error ? caught.message : 'Could not save. Try again.'); }
    finally { setBusy(null); }
  }
  return <section className="manager-access" aria-label="Manager access">
    <h3>Manager access at {locationName}</h3>
    <p>A manager has everything you have at this store. Switch off what they should not use. Invite people stays off until you turn it on.</p>
    <ul className="manager-access__list">
      {access.areas.map(({ area, on }) => <li key={area}>
        <label className="manager-access__row">
          <span><strong>{names[area][0]}</strong><small>{names[area][1]}</small></span>
          <input type="checkbox" role="switch" checked={on} disabled={busy !== null} aria-label={names[area][0]} onChange={event => void flip(area, event.target.checked)} />
        </label>
      </li>)}
    </ul>
    {message !== null && <p className="module-message" role="status">{message}</p>}
  </section>;
}
