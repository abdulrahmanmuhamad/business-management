import { listCustomerExports } from "@bm/database";
import { BusinessShell } from "../../business-shell";
import { policyPool } from "../../../lib/server-context";
import { customerExportAvailability } from "../../../lib/customer-export-availability";
import { CustomerExportClient } from "./customer-export-client";

export const dynamic = "force-dynamic";
export default async function CustomerExportPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="settings" searchParams={searchParams}>{async ({ current, supportActive }) => {
    const tenantId = current.policy.tenantId;
    if (supportActive || tenantId === undefined || current.policy.membership?.role !== "primary_owner") {
      return <section className="module-card"><h1>Customer data export</h1><p>The verified primary owner prepares the complete business export.</p></section>;
    }
    const exports = await listCustomerExports(policyPool(), current.session.session.id, tenantId)
      .then(async result=>({items:await Promise.all(result.items.map(item=>customerExportAvailability(policyPool(),current.session.session.id,tenantId,item,false)))})).catch(() => null);
    return exports === null ? <section className="module-card"><h1>Customer data export</h1><p role="alert">Export status is unavailable. Reload to check your current access and requests.</p></section>
      : <CustomerExportClient key={`${tenantId}:${current.session.user.id}`} tenantId={tenantId} actorId={current.session.user.id} initial={exports.items} />;
  }}</BusinessShell>;
}
