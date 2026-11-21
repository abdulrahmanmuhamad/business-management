import { readQuickbooksOwner } from "@bm/database";
import { BusinessShell } from "../../business-shell";
import { canManageAccountants } from "../../../lib/accountant-http";
import { intuitAddresses } from "../../../lib/quickbooks";
import { policyPool } from "../../../lib/server-context";
import { OwnerQuickbooksClient } from "./owner-quickbooks-client";
import "./owner-quickbooks.css";

export const dynamic = "force-dynamic";

/** Settings → QuickBooks (owner, 21 Nov 2026; canvas "Owner · Settings → QuickBooks"): the business's Intuit app keys. */
export default async function OwnerQuickbooksPage({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }) {
  return <BusinessShell active="settings" searchParams={searchParams}>{async ({ current }) => {
    if (!canManageAccountants(current.policy)) return <section className="module-hero module-hero--warning"><h1>QuickBooks</h1><p>Only the owner sets up QuickBooks.</p></section>;
    const page = await readQuickbooksOwner(policyPool(), current.session.session.id).catch(() => null);
    return page === null ? <p role="alert" className="module-message module-message--error">QuickBooks settings could not be loaded. Try again in a moment.</p>
      : <OwnerQuickbooksClient initial={page} addresses={intuitAddresses()} />;
  }}</BusinessShell>;
}
