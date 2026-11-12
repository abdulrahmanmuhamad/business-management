'use client';
import { useLocationTimezone } from '../module-client-utils';
import { ShiftPatternScreen } from './shift-pattern-card';

/** The Shift pattern screen: heading, date line and the pattern form (owner/partner). */
export function PatternScreenClient({ locationId, locationName }: { readonly locationId: string; readonly locationName: string }) {
  const timezone = useLocationTimezone(locationId);
  const date = new Intl.DateTimeFormat('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', ...(timezone ? { timeZone: timezone } : {}) }).format(new Date());
  return <div className="module-stack">
    <header className="owner-heading"><p className="module-eyebrow">Make it yours</p><h1>Shift pattern</h1><p suppressHydrationWarning>{date} · {locationName}</p></header>
    <ShiftPatternScreen locationId={locationId} timezone={timezone} />
  </div>;
}
