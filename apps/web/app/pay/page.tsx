import { BusinessShell, RequireLocation } from "../business-shell";
import { PayClient } from "./pay-client";
import { WithLocationTimezone } from "../../lib/location-timezone";
import { authorize } from '@bm/domain';
import { MyPay } from "./my-pay";
import { TeamPay } from "./team-pay";

interface PayPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

function managerPayAuthority(policy: Parameters<typeof authorize>[0], locationId: string) {
  const allowed = (action: 'view' | 'create' | 'approve', fields: readonly string[]) => authorize(policy, { locationId, feature: 'operations', action, fields, mutation: action !== 'view' }).allowed;
  const discoverPeople = allowed('view', ['operations.*', 'payroll']);
  return { view: allowed('view', ['payroll']), create: allowed('create', ['payroll']), approve: allowed('approve', ['payroll']), discoverPeople, recordPayment: discoverPeople && allowed('create', ['operations.*']) };
}

/** Pay (owner, 14 Nov 2026): owners and managers see team pay across their locations; employees see their own pay and advances. */
export default async function PayPage({ searchParams }: PayPageProps) {
  return (
    <BusinessShell active="pay" searchParams={searchParams}>
      {({ current, role, selection }) => ['primary_owner', 'partner', 'manager'].includes(current.policy.membership?.role ?? '') && current.policy.supportGrantId === undefined ? (
        <TeamPay key={`${current.session.user.id}:${current.policy.tenantId}`} initialLocationId={selection.kind === "location" ? selection.location.locationId : ""} />
      ) : role === "employee" || (selection.kind === "none" && role !== "support") ? (
        <div className="module-stack">
          <header className="employee-page-heading"><p className="kicker">Your pay</p><h1>My pay</h1><p>Your pay period, how it adds up, and your advances.</p></header>
          <MyPay key={`${current.session.user.id}:${current.policy.tenantId}:my-pay`} />
          <PayClient key={`${current.session.user.id}:${current.policy.tenantId}:${current.session.session.id}:personal`} locationId={selection.kind === "location" ? selection.location.locationId : ""}
            locationName={selection.kind === "location" ? selection.location.name : "Personal pay"} role={role} personalOnly embedded />
        </div>
      ) : selection.kind === "location" ? (
        <WithLocationTimezone current={current} locationId={selection.location.locationId}>{(timezone) => <PayClient {...(timezone === undefined ? {} : { timezone })} key={`${selection.location.locationId}:${JSON.stringify(current.policy.grants.filter(grant => grant.locationId === null || grant.locationId === selection.location.locationId))}`} locationId={selection.location.locationId} locationName={selection.location.name} role={role}
          {...(role === 'manager' ? { managerAuthority: managerPayAuthority(current.policy, selection.location.locationId) } : {})} />}</WithLocationTimezone>
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
