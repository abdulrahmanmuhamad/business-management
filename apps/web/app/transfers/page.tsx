import { BusinessShell } from '../business-shell';
import { TransfersPage } from './transfers-page';

/** Money transfers (owner, 16 Nov 2026): owners and allowed managers move cash between locations. */
export default async function Transfers({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="transfers" searchParams={searchParams}>{() => <TransfersPage />}</BusinessShell>;
}
