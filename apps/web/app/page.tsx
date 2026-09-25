import { RoleBadge, SectionCard, WelcomePanel } from "@bm/ui";
import { BusinessShell } from "./business-shell";

interface HomeProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

function firstName(name: string): string {
  return name.trim().split(/\s+/u)[0] ?? name;
}

export default async function Home({ searchParams }: HomeProps) {
  return (
    <BusinessShell active="home" searchParams={searchParams}>
      {({ role, roleLabel, selectedLabel, userName, selection, locations }) => {
        const locationHeading = role === "employee"
          ? "Your location"
          : role === "support" ? "Approved support locations" : "Locations you manage";
        const locationDescription = selection.kind === "all"
          ? "Choose a location to focus the shell. Access is still evaluated independently for every location."
          : "Only locations returned by your current server-authorized access are shown here.";
        return (
          <>
            <WelcomePanel
              eyebrow={selectedLabel}
              title={`Welcome back, ${firstName(userName)}`}
              description={role === "employee"
                ? "Your Business Management workspace keeps your authorized location and account access in one place."
                : "Your Business Management workspace is ready for the authorized locations below."
              }
            >
              <RoleBadge>{roleLabel}</RoleBadge>
              <a className="button-link button-link--secondary" href="/account/security">Manage account security</a>
            </WelcomePanel>

            <div className="welcome-grid">
              <SectionCard title="Current workspace" description="Your selected shell context">
                <div className="current-context">
                  <span className="current-context__marker" aria-hidden="true" />
                  <div>
                    <strong>{selectedLabel}</strong>
                    <span>{roleLabel}</span>
                  </div>
                </div>
                <p className="context-note">
                  Selecting a location changes navigation context only. Every operational request applies its own current access checks.
                </p>
              </SectionCard>

              <SectionCard title="Account security" description="Protect and manage your sign-in">
                <div className="security-summary">
                  <span className="security-summary__icon" aria-hidden="true">✓</span>
                  <div>
                    <strong>Security settings are available</strong>
                    <p>Review passkeys or securely sign out of this session.</p>
                  </div>
                </div>
                <a className="text-link" href="/account/security">Open account security <span aria-hidden="true">→</span></a>
              </SectionCard>
            </div>

            <SectionCard title={locationHeading} description={locationDescription} className="locations-section">
              {locations.length === 0 ? (
                <div className="empty-locations" role="status">
                  <strong>No active locations are available.</strong>
                  <p>Your current account or support scope does not expose a location to this workspace.</p>
                </div>
              ) : (
                <div className="location-grid">
                  {locations.map((location) => {
                    const selected = selection.kind === "location" && selection.location.locationId === location.locationId;
                    const label = location.name;
                    const href = `/?${new URLSearchParams({ location: location.locationId }).toString()}`;
                    return (
                      <a
                        className={`location-card${selected ? " location-card--selected" : ""}`}
                        href={href}
                        key={location.locationId}
                        aria-current={selected ? "true" : undefined}
                      >
                        <span className="location-card__mark" aria-hidden="true">{label.slice(0, 1).toUpperCase()}</span>
                        <span className="location-card__copy">
                          <strong>{label}</strong>
                          <span>{roleLabel}</span>
                        </span>
                        <span className="location-card__status">{selected ? "Selected" : "Open"}</span>
                      </a>
                    );
                  })}
                </div>
              )}
            </SectionCard>
          </>
        );
      }}
    </BusinessShell>
  );
}
