import { readAuthorizedLocationAbout } from "@bm/database";
import { BusinessShell, RequireLocation, type BusinessShellState } from "../business-shell";
import { policyPool } from "../../lib/server-context";
import { PosReports } from "./pos-reports";

interface PosPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly date?: string; readonly tab?: string; readonly doc?: string }>;
}
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** POS reports (owner, 18 Nov 2026): the day report and the shift tills of one store. */
export default async function PosPage({ searchParams }: PosPageProps) {
  const query = await searchParams;
  return (
    <BusinessShell active="pos" searchParams={searchParams}>
      {({ selection, current }) => selection.kind === "location"
        ? <PosForLocation current={current} locationId={selection.location.locationId} locationName={selection.location.name} query={query} />
        : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}

async function PosForLocation({ current, locationId, locationName, query }: {
  readonly current: BusinessShellState["current"]; readonly locationId: string; readonly locationName: string;
  readonly query: { readonly date?: string; readonly tab?: string; readonly doc?: string };
}) {
  const about = await readAuthorizedLocationAbout(policyPool(), {
    tenantId: current.policy.tenantId as string, actorUserId: current.session.user.id, locationId,
    ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
  }).catch(() => null);
  const today = about?.current_business_date ?? new Date().toISOString().slice(0, 10);
  const date = query.date !== undefined && DATE.test(query.date) && query.date <= today ? query.date : today;
  const tab = query.tab === "day" || query.tab === "tills" ? query.tab : undefined;
  return <div className="module-stack">
    <section className="module-hero"><p className="module-eyebrow">POS</p><h1>POS reports</h1><p>{locationName} · <a className="text-link" href={`/pos/live?location=${locationId}`}>Live sales from the register</a></p></section>
    <PosReports key={`${locationId}:${date}`} locationId={locationId} locationName={locationName} date={date} standalone
      {...(tab === undefined ? {} : { initialTab: tab })} {...(query.doc !== undefined && UUID.test(query.doc) ? { focusDoc: query.doc } : {})} />
  </div>;
}
