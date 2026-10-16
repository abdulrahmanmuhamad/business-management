import { BusinessShell, RequireLocation } from "../business-shell";
import { AdministrationClient } from "./administration-client";
import { EnrollmentInvitationsClient } from "./enrollment-invitations-client";
import { canManageEnrollment } from "../../lib/enrollment-authority";
import { canUseLocationAccessSetup } from "../../lib/operations-admin";
import { PncSettingsClient } from './pnc-settings-client';

interface AdministrationPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function AdministrationPage({ searchParams }: AdministrationPageProps) {
  return (
    <BusinessShell active="administration" searchParams={searchParams}>
      {({ selection,role,current,locations }) => selection.kind === "location" && (
        role === "primary_owner" || role === "partner" || current.policy.grants.some(grant=>
          (grant.feature==="sales_categories" && (grant.locationId===null||grant.locationId===selection.location.locationId)) ||
          (grant.feature==="memberships" && grant.locationId===null && grant.actions.includes("manage_assignments"))) ||
          canUseLocationAccessSetup(current.policy,selection.location.locationId)
      ) ? (<>
        {canManageEnrollment(current.policy)?<EnrollmentInvitationsClient/>:null}
        <PncSettingsClient key={'pnc:'+selection.location.locationId} locationId={selection.location.locationId}/>
        <AdministrationClient key={selection.location.locationId} locationId={selection.location.locationId}
          locationName={selection.location.name} role={role} locations={locations}
          fullAdministration={role === "primary_owner" || role === "partner"}
          canManageAccess={canUseLocationAccessSetup(current.policy,selection.location.locationId)}
          canManageCategories={role==="primary_owner"||current.policy.grants.some(grant=>grant.feature==="sales_categories"&&(grant.locationId===null||grant.locationId===selection.location.locationId)&&grant.actions.includes("edit"))}
          canManageDefinitions={role==="primary_owner"||current.policy.grants.some(grant=>grant.feature==="sales_categories"&&grant.locationId===null&&(grant.actions.includes("create")||grant.actions.includes("edit")))} />
      </>) : selection.kind !== "location" ? <RequireLocation selection={selection} /> : (
        <section className="module-hero module-hero--warning">
          <p className="module-eyebrow">Administration unavailable</p>
          <h1>Owner authority required</h1>
          <p>No delegated administration capability is available to this account.</p>
        </section>
      )}
    </BusinessShell>
  );
}
