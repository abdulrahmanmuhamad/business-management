import { BusinessShell } from '../business-shell';
import { SalesHistoryPage } from '../landing/sales-history-page';

export default async function SalesHistory({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="home" searchParams={searchParams}>{(state) => state.role === 'primary_owner' || state.role === 'partner'
    ? <SalesHistoryPage />
    : <section className="module-hero"><h1>Upload past sales</h1><p>Only the owner can upload past sales.</p></section>}</BusinessShell>;
}
