import { posCapabilities } from "../../lib/pos-capabilities";
import { BusinessShell, RequireLocation } from "../business-shell";
import { WithLocationTimezone } from "../../lib/location-timezone";

import { PosClient } from "./pos-client";

interface PosPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function PosPage({ searchParams }: PosPageProps) {
  return (
    <BusinessShell active="pos" searchParams={searchParams}>
      {({ selection,current }) => selection.kind === "location" ? (
        <WithLocationTimezone current={current} locationId={selection.location.locationId}>{(timezone) => <PosClient authorityContext={`${current.session.user.id}:${current.session.session.id}:${current.policy.supportGrantId ?? "member"}`} key={selection.location.locationId} locationId={selection.location.locationId} locationName={selection.location.name}
          capabilities={posCapabilities(current.policy, selection.location.locationId)} {...(timezone === undefined ? {} : { timezone })} />}</WithLocationTimezone>
      ) : <RequireLocation selection={selection} />}
    </BusinessShell>
  );
}
