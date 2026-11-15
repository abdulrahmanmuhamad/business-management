'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiGet } from '../module-client-utils';
import '../guests/guests.css';

/** Guest work days on the schedule (owner, 15 Nov 2026): a purple dashed card with the Guest tag, next two weeks. */
interface Item { readonly pass_id: string; readonly name: string; readonly status: string; readonly date: string; readonly start: string | null; readonly end: string | null; readonly last_day: boolean }
const DAY = 86_400_000;
const clock = (time: string) => { const [h = 0, m = 0] = time.split(':').map(Number); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`; };
const label = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

export function GuestShifts({ locationId, timezone, manage }: { readonly locationId: string; readonly timezone: string; readonly manage: boolean }) {
  const [items, setItems] = useState<readonly Item[] | null>(null);
  useEffect(() => {
    let live = true;
    const from = new Date().toLocaleDateString('en-CA', { timeZone: timezone }), through = new Date(Date.parse(`${from}T00:00:00Z`) + 13 * DAY).toISOString().slice(0, 10);
    void apiGet<{ items: Item[] }>(`/api/v1/locations/${locationId}/guests/schedule?from=${from}&through=${through}`)
      .then((value) => { if (live) setItems(value.items); }).catch(() => { if (live) setItems([]); });
    return () => { live = false; };
  }, [locationId, timezone]);
  if (items === null || items.length === 0) return null;
  const dates = [...new Set(items.map((item) => item.date))];
  return <section className="module-card gs-chip" aria-label="Guests on the schedule">
    <div className="section-heading-row"><h2>Guests on the schedule</h2>{manage && <Link href={`/guests?location=${locationId}`}>Manage guests ›</Link>}</div>
    <div className="gs-schedule">{dates.map((date) => <div key={date}><h3 className="gs-label">{label(date)}</h3>
      {items.filter((item) => item.date === date).map((item) => <div key={item.pass_id + date} className="gs-shift">
        <strong>{item.name} <span className="gs-tag">Guest</span></strong>
        <span className="gs-sub">{item.start && item.end ? `${clock(item.start)} – ${clock(item.end)}` : 'Whole day'}{item.last_day ? ' · last day' : ''}{item.status === 'invited' ? ' · not signed up yet' : ''}</span>
      </div>)}</div>)}</div>
    <p className="field-note">Guests clock in only on these days. Their access closes by itself after the last day.</p>
  </section>;
}
