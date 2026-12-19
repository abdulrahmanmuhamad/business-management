'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { MyShiftStatus } from '@bm/database';
import { countdownText } from '../../lib/shift-countdown';

const time = (iso: string, timezone: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
const money = (minor: string, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(minor) / 100);

/** Ticks once a second and refreshes the page when `targetIso` is reached, so the lock follows the shift. */
function useCountdown(targetIso: string | null): number | null {
  const router = useRouter();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (targetIso === null) return;
    const target = Date.parse(targetIso);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    // Refresh a moment after the boundary so the server sees the new state.
    const refresh = window.setTimeout(() => router.refresh(), Math.max(0, target - Date.now()) + 1500);
    return () => { window.clearInterval(tick); window.clearTimeout(refresh); };
  }, [targetIso, router]);
  return targetIso === null ? null : Date.parse(targetIso) - now;
}

/** Employee, shift-only switch on, not on a live shift: entry is locked until the next shift opens. */
export function ShiftLocked({ status, locationName, timezone }: {
  readonly status: MyShiftStatus; readonly locationName: string; readonly timezone: string;
}) {
  const next = status.next_shift, previous = status.previous_shift, totals = status.previous_totals;
  const remaining = useCountdown(next?.opens_at ?? null);
  return <section className="shift-lock" aria-labelledby="shift-lock-title">
    <div className="shift-lock__veil" aria-hidden="true"><span /><span /><span /><span /></div>
    <div className="shift-lock__panel module-card">
      <h1 id="shift-lock-title">Entry opens with your shift</h1>
      <p>{locationName} accepts Safe Drops, Payouts and Lottery from employees only during their shift, {status.grace_minutes} minutes before it starts until {status.grace_minutes} minutes after it ends.</p>
      {next === null
        ? <p role="status">No upcoming shift is published for you here in the next 14 days.</p>
        : <p role="status" className="shift-lock__countdown">
            Opens in <strong>{countdownText(remaining ?? 0)}</strong> <span className="field-note">at {time(next.opens_at, timezone)} · shift {time(next.starts_at, timezone)} to {time(next.ends_at, timezone)}</span>
          </p>}
      {previous !== null && <div className="shift-lock__previous" aria-label="Your previous shift">
        <h3>Your previous shift</h3>
        <p className="field-note">{time(previous.starts_at, timezone)} to {time(previous.ends_at, timezone)}</p>
        {totals !== null && <dl className="detail-grid">
          <div><dt>Safe Drops since {time(totals.since, timezone)}</dt>
          <dd>{totals.safe_drops.count} · {money(totals.safe_drops.total_minor_units, totals.currency)}</dd></div>
          <div><dt>Payouts since {time(totals.since, timezone)}</dt>
          <dd>{totals.payouts.count} · {money(totals.payouts.total_minor_units, totals.currency)}</dd></div>
        </dl>}
      </div>}
      <p className="field-note">You can still correct or cancel your own entries for 36 hours, and record your hours, from <Link href="/my-entries">My entries</Link>.</p>
    </div>
  </section>;
}

/** Employee on a live shift at a shift-only location: when entry closes, and lock the page then. */
export function ShiftWindowNotice({ status, timezone }: { readonly status: MyShiftStatus; readonly timezone: string }) {
  const closes = status.current_shift?.closes_at ?? null;
  useCountdown(closes);
  if (closes === null) return null;
  const until = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(closes));
  return <p className="tx-note tx-note--quiet" role="status">Your entries are open until <strong>{until}</strong>, {status.grace_minutes === 0 ? 'when your shift ends' : `${status.grace_minutes} minutes after your shift ends`}.</p>;
}
