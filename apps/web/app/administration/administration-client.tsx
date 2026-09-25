"use client";

interface AdministrationClientProps { readonly locationId: string; readonly locationName: string }

const dependencies = [
  {
    title: "Membership and location access",
    workflow: "Find a person, add or update their membership, assign this location, and delegate or revoke permissions.",
    missing: "A tenant-scoped user and membership search/list projection, plus bounded permission-grant discovery with current versions.",
    rules: "Owners may see only their tenant; protected primary-owner and delegation rules remain server enforced. Search must be bounded and must not reveal foreign users."
  },
  {
    title: "Support grants",
    workflow: "Choose a platform administrator, request access, review or extend an existing grant, revoke it, and activate an approved support session.",
    missing: "Authorized administrator discovery and owner-visible support-grant list/detail projections. Session activation also needs an approved tenant/grant pair selected from that projection.",
    rules: "Only tenant owners see business grant detail. Platform administrators see grants addressed to them; location, mode, field, expiry, status, and version filters must be applied server-side."
  }
] as const;

export function AdministrationClient({ locationId, locationName }: AdministrationClientProps) {
  return <div className="module-stack" data-location-context={locationId}>
    <section className="module-hero module-hero--warning" aria-labelledby="admin-heading">
      <p className="module-eyebrow">{locationName}</p>
      <h1 id="admin-heading">Access And Support Administration</h1>
      <p>Administrative commands exist, but the authorized discovery projections needed to choose people, grants, and support sessions do not. Raw identifiers are intentionally not accepted here.</p>
    </section>
    <div className="module-grid module-grid--two">
      {dependencies.map((item) => <section className="module-card dependency-card" key={item.title}>
        <h2>{item.title}</h2>
        <dl className="detail-grid detail-grid--single">
          <div><dt>User workflow blocked</dt><dd>{item.workflow}</dd></div>
          <div><dt>Missing capability</dt><dd>{item.missing}</dd></div>
          <div><dt>Authorization and privacy</dt><dd>{item.rules}</dd></div>
          <div><dt>Smallest repair</dt><dd>Add one bounded cursor-based read projection with search, active/status filters, human-readable labels, stable IDs, and current versions; retain all existing command routes unchanged.</dd></div>
          <div><dt>Acceptance</dt><dd>Cross-tenant results are concealed, revoked or expired records disappear on refresh, pagination cannot widen authority, and selected versions produce normal stale-state conflicts.</dd></div>
        </dl>
      </section>)}
    </div>
  </div>;
}
