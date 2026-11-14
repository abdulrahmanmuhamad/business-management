import { BusinessShell } from "../business-shell";
import { VendorsClient } from "./vendors-client";

interface VendorsPageProps { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }

/** Vendors (owner, 14 Nov 2026): one list for the business, what was paid to each, add / edit / archive / delete. Owners and managers. */
export default async function VendorsPage({ searchParams }: VendorsPageProps) {
  return <BusinessShell active="vendors" searchParams={searchParams}>{({ role, current }) => role === "employee" || role === "support"
    ? <section className="module-hero module-hero--warning"><h1>Vendors</h1><p>Vendors are managed by owners and managers.</p></section>
    : <VendorsClient key={`${current.session.user.id}:${current.policy.tenantId ?? ""}`} />}</BusinessShell>;
}
