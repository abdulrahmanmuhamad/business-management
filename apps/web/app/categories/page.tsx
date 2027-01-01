import { authorize } from "@bm/domain";
import { readAuthorizedLocationAbout } from "@bm/database";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { policyPool } from "../../lib/server-context";
import { CategoriesClient } from "./categories-client";

type Parameters = { readonly location?: string | readonly string[]; readonly category?: string | readonly string[]; readonly period?: string | readonly string[]; readonly from?: string | readonly string[]; readonly through?: string | readonly string[] };
const one = (value: string | readonly string[] | undefined) => typeof value === "string" ? value : "";

/** Categories (owner, 31 Dec 2026): what each safe drop and payout category came to, today or in a period, and its entries. Owners and managers. */
export default async function CategoriesPage({ searchParams }: { readonly searchParams: Promise<Parameters> }) {
  const query = await searchParams;
  return <BusinessShell active="categories" searchParams={searchParams}>{({ selection, current, role }) => {
    if (role === "employee" || role === "support") return <section className="module-hero module-hero--warning"><h1>Categories</h1><p>Categories are for owners and managers.</p></section>;
    if (selection.kind !== "location") return <RequireLocation selection={selection} />;
    const { locationId, name } = selection.location;
    if (!authorize(current.policy, { locationId, feature: "operations", action: "view", fields: ["operations.*"] }).allowed) return <section className="module-hero module-hero--warning"><h1>Categories</h1><p>Your current access does not include this location’s transactions.</p></section>;
    return <Loaded key={locationId} current={current} locationId={locationId} locationName={name} query={query} />;
  }}</BusinessShell>;
}

/** "Today" is the store's business day, read on the server. */
async function Loaded({ current, locationId, locationName, query }: { readonly current: BusinessShellState["current"]; readonly locationId: string; readonly locationName: string; readonly query: Parameters }) {
  const about = await readAuthorizedLocationAbout(policyPool(), { tenantId: current.policy.tenantId as string, actorUserId: current.session.user.id, locationId }).catch(() => null);
  if (about?.current_business_date == null) return <section className="module-hero module-hero--warning"><h1>Categories</h1><p role="alert">This store’s day could not be read. Reload to try again.</p></section>;
  return <CategoriesClient locationId={locationId} locationName={locationName} timezone={about.timezone} today={about.current_business_date}
    initial={{ category: one(query.category), period: one(query.period), from: one(query.from), through: one(query.through) }} />;
}
