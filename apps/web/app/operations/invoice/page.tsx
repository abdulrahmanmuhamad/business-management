import { BusinessShell, RequireLocation } from '../../business-shell';
import { FuelInvoiceClient } from './fuel-invoice-client';
import './fuel-invoice.css';

/** Delivery invoice (owner, 19 Nov 2026; canvas "DeliveryCost"): the invoice cost of one fuel delivery. */
export default async function FuelInvoicePage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly record?: string | readonly string[] }> }) {
  const query = await searchParams;
  const record = typeof query.record === 'string' && /^[0-9a-f-]{36}$/u.test(query.record) ? query.record : '';
  return <BusinessShell active="operations" searchParams={searchParams}>{({ selection }) => selection.kind !== 'location'
    ? <RequireLocation selection={selection} />
    : record === '' ? <p role="alert">This delivery could not be found.</p>
    : <FuelInvoiceClient key={`${selection.location.locationId}:${record}`} locationId={selection.location.locationId} recordId={record} />}</BusinessShell>;
}
