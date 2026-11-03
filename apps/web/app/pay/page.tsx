import { BusinessShell, RequireLocation } from "../business-shell";
import { PayClient } from "./pay-client";
import { WithLocationTimezone } from "../../lib/location-timezone";
import { authorize } from '@bm/domain';

interface PayPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

function managerPayAuthority(policy: Parameters<typeof authorize>[0], locationId: string) {
  const allowed = (action: 'view' | 'create' | 'approve', fields: readonly string[]) => authorize(policy, { locationId, feature: 'operations', action, fields, mutation: action !== 'view' }).allowed;
  const discoverPeople = allowed('view', ['operations.*', 'payroll']);
  return { view: allowed('view', ['payroll']), create: allowed('create', ['payroll']), approve: allowed('approve', ['payroll']), discoverPeople, recordPayment: discoverPeople && allowed('create', ['operations.*']) };
}

export default async function PayPage({ searchParams }: PayPageProps) {
  return (
    <BusinessShell active="pay" searchParams={searchParams}>
      {({ current, role, selection }) => selection.kind === "location" ? (
        <WithLocationTimezone current={current} locationId={selection.location.locationId}>{(timezone) => <PayClient {...(timezone === undefined ? {} : { timezone })} key={`${selection.location.locationId}:${JSON.stringify(current.policy.grants.filter(grant => grant.locationId === null || grant.locationId === selection.location.locationId))}`} locationId={selection.location.locationId} locationName={selection.location.name} role={role}
          {...(role === 'manager' ? { managerAuthority: managerPayAuthority(current.policy, selection.location.locationId) } : {})} />}</WithLocationTimezone>
      ) : selection.kind === "none" && role !== "support" ? (
        <PayClient key={`${current.session.user.id}:${current.policy.tenantId}:${current.session.session.id}:personal`} locationId="" locationName="Personal pay" role={role} personalOnly />
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
