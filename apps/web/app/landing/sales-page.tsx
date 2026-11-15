'use client';

import { useRouter } from 'next/navigation';
import { SalesChart } from './sales-chart';
import './landing.css';

/** The full sales chart (owner, 15 Nov 2026): every switch, zoom from days to years, last year for one location. */
export function SalesPage({ selection, today, owner, canPickAll, locations }: {
  readonly selection: string; readonly today: string; readonly owner: boolean; readonly canPickAll: boolean;
  readonly locations: readonly { readonly id: string; readonly name: string }[];
}) {
  const router = useRouter();
  const name = locations.find((location) => location.id === selection)?.name;
  return <div className="ld" style={{ maxWidth: 900 }}>
    <div className="ld-head"><a className="ld-back" href={`/?location=${selection}`}>‹ Back</a><h1>Sales</h1></div>
    <div className="ld-pickers" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
      <label>Location<select aria-label="Show location" value={selection} onChange={(event) => router.push(`/sales?location=${event.target.value}`)}>
        {canPickAll && <option value="all">All stations</option>}
        {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
      </select></label>
    </div>
    <SalesChart key={selection} location={selection} anchor={today} single={selection !== 'all'} full heading={selection === 'all' ? 'All gas stations' : name ?? 'Sales'} />
    {owner && <a className="ld-card" href="/sales-history" style={{ textDecoration: 'none', flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 44 }}>
      <span><strong>Upload past sales</strong><br /><span className="ld-note">So “Compare with last year” works before a full year is in the system.</span></span><b aria-hidden="true">›</b></a>}
  </div>;
}
