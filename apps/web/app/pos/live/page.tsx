import { BusinessShell, RequireLocation } from '../../business-shell';
import { LiveSales } from './live-sales';
import '../../settings/register/register.css';

/** POS → Live sales (owner, 6 Dec 2026): the day's sales as the register sends them. */
export default async function LiveSalesPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly date?: string }> }) {
  const query = await searchParams;
  const date = typeof query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(query.date) ? query.date : null;
  return <BusinessShell active="pos" searchParams={searchParams}>{({ selection }) => selection.kind === 'location'
    ? <LiveSales key={`${selection.location.locationId}:${date ?? ''}`} locationId={selection.location.locationId} locationName={selection.location.name} initialDate={date} />
    : <RequireLocation selection={selection} />}</BusinessShell>;
}
