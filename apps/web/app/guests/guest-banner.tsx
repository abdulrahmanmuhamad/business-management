'use client';

import { useEffect, useState } from 'react';
import { apiGet } from '../module-client-utils';
import './guests.css';

/** A guest's own home page (owner, 15 Nov 2026): their access, their days, and whether today is a work day. */
interface Day { readonly date: string; readonly start: string | null; readonly end: string | null; readonly ends_at: string }
interface Mine { readonly status: 'invited' | 'active' | 'ended'; readonly ends_at: string; readonly location_name: string; readonly timezone: string; readonly days: readonly Day[] }
const clock = (time: string) => { const [h = 0, m = 0] = time.split(':').map(Number); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`; };
const label = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const hours = (day: Day) => day.start && day.end ? `${clock(day.start)} – ${clock(day.end)}` : 'all day';

export function GuestBanner() {
  const [mine, setMine] = useState<Mine | null>(null), [now, setNow] = useState(0);
  useEffect(() => {
    let live = true;
    void apiGet<{ guest: Mine | null }>('/api/v1/me/guest').then((value) => { if (live) { setNow(Date.now()); setMine(value.guest); } }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  if (mine === null || mine.status !== 'active') return null;
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: mine.timezone });
  const work = mine.days.find((day) => day.date === today), next = mine.days.find((day) => day.date > today && Date.parse(day.ends_at) > now);
  const left = Math.max(0, Math.ceil((Date.parse(mine.ends_at) - now) / 86_400_000));
  const midnight = new Intl.DateTimeFormat('en-US', { timeZone: mine.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(mine.ends_at)) === '00:00';
  const ends = midnight ? `end of ${new Date(Date.parse(mine.ends_at) - 1000).toLocaleDateString('en-US', { timeZone: mine.timezone, weekday: 'short', month: 'short', day: 'numeric' })}`
    : new Date(mine.ends_at).toLocaleString('en-US', { timeZone: mine.timezone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return <section className="gs-chip" aria-label="Guest access">
    <div className="gs-banner"><strong>Guest access · {mine.location_name}</strong><span>Ends {ends}{left > 0 ? ` · ${left} day${left === 1 ? '' : 's'} left` : ''}</span>
      <span>{work ? `Today you work ${hours(work)}.` : next ? `You're not working today. Your next day is ${label(next.date)} (${hours(next)}).` : 'No more work days.'}</span>
      <span>Your days: {mine.days.map((day) => label(day.date)).join(' · ')}</span></div>
  </section>;
}
