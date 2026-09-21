import {
  AccessBadge,
  AppShell,
  NavigationItem,
  RoleBadge,
  SectionCard,
  Sidebar,
  TopBar,
  WelcomePanel
} from "@bm/ui";
import { redirect } from "next/navigation";
import { authenticatedContext, policyPool } from "../lib/server-context";
import {
  canSelectAllManagedLocations,
  locationHref,
  resolveLocationSelection,
  roleLabel,
  shellNavigation,
  type ShellRole
} from "../lib/ui-shell";
import { authorizedShellLocations } from "../lib/ui-shell-server";
import { LocationSwitcher, MobileNavigation } from "./app-shell-interactions";
import { withTenantTransaction } from "@bm/database";
import { demoBoundaryActive } from "../lib/demo-boundary";

interface HomeProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

function firstName(name: string): string {
  return name.trim().split(/\s+/u)[0] ?? name;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  return parts.slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "BM";
}

export default async function Home({ searchParams }: HomeProps) {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (current.policy.pending) redirect("/pending");

  const parameters = await searchParams;
  const requestedLocation = typeof parameters.location === "string"
    ? parameters.location
    : parameters.location === undefined ? undefined : "invalid-selection";
  const locations = await authorizedShellLocations(current);
  const tenantName = current.policy.tenantId === undefined ? "No business selected" : await withTenantTransaction(
    policyPool(), current.policy.tenantId, async (client) => (await client.query<{ name: string }>("SELECT name FROM bm.tenants WHERE id=$1", [current.policy.tenantId])).rows[0]?.name ?? "Current business"
  );
  const selection = resolveLocationSelection(locations, requestedLocation);
  if (selection.invalidRequest) redirect(locationHref(selection.value));

  const supportActive = current.policy.support !== undefined;
  const role: ShellRole | undefined = supportActive ? "support" : current.policy.membership?.role;
  if (role === undefined) redirect("/pending");

  const userName = current.session.user.name || current.session.user.email;
  const humanRole = roleLabel(role);
  const homeHref = locationHref(selection.value);
  const navigation = shellNavigation(role);
  const selectedLabel = selection.kind === "all"
    ? "All Managed Locations"
    : selection.kind === "location" ? selection.location.name : "No active location";
  const options = [
    ...(canSelectAllManagedLocations(locations)
      ? [{ value: "all", label: "All Managed Locations" }]
      : []),
    ...locations.map((location) => ({ value: location.locationId, label: location.name }))
  ];

  const locationHeading = role === "employee"
    ? "Your location"
    : role === "support" ? "Approved support locations" : "Locations you manage";
  const locationDescription = selection.kind === "all"
    ? "Choose a location to focus the shell. Access is still evaluated independently for every location."
    : "Only locations returned by your current server-authorized access are shown here.";

  const sidebar = (
    <Sidebar footer={
      <div className="sidebar-profile">
        <span className="sidebar-profile__avatar" aria-hidden="true">{initials(userName)}</span>
        <span className="sidebar-profile__copy">
          <strong>{userName}</strong>
          <span>{humanRole}</span>
        </span>
      </div>
    }>
      <nav className="primary-navigation" aria-label="Primary navigation">
        <p className="navigation-label">Workspace</p>
        {navigation.map((item) => (
          <NavigationItem
            key={item.id}
            label={item.label}
            {...(item.id === "home" ? { href: homeHref } : item.href === undefined ? {} : { href: item.href })}
            active={item.id === "home"}
            {...(item.supportingText === undefined ? {} : { supportingText: item.supportingText })}
          />
        ))}
      </nav>
      <nav className="account-navigation" aria-label="Account navigation">
        <p className="navigation-label">Account</p>
        <NavigationItem label="Account security" href="/account/security" />
      </nav>
    </Sidebar>
  );

  const topBar = (
    <TopBar
      leading={
        <MobileNavigation
          items={navigation}
          homeHref={homeHref}
          userName={userName}
          role={humanRole}
        />
      }
      context={<LocationSwitcher key={selection.value} options={options} selectedValue={selection.value} />}
      account={
        <a className="top-bar-profile" href="/account/security" aria-label={`Account security for ${userName}`}>
          <span className="top-bar-profile__avatar" aria-hidden="true">{initials(userName)}</span>
          <span className="top-bar-profile__copy">
            <strong>{userName}</strong>
            <span>{humanRole}</span>
          </span>
        </a>
      }
    />
  );

  return (
    <>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <AppShell sidebar={sidebar} topBar={topBar}>
        {supportActive ? (
          <div className="support-banner" role="status">
            <span className="support-banner__icon" aria-hidden="true">i</span>
            <div>
              <strong>Support access is active</strong>
              <p>Actions remain attributed to your administrator identity. This is not impersonation.</p>
            </div>
            <AccessBadge mode={current.policy.support?.mode ?? "READ_ONLY"} />
          </div>
        ) : null}

        <WelcomePanel
          eyebrow={tenantName}
          title={`Welcome back, ${firstName(userName)}`}
          description={role === "employee"
            ? "Your Business Management workspace keeps your authorized location and account access in one place."
            : "Your Business Management workspace is ready for the authorized locations below."
          }
        >
          <RoleBadge>{humanRole}</RoleBadge>
          <a className="button-link button-link--secondary" href="/account/security">Manage account security</a>
        </WelcomePanel>

        <div className="welcome-grid">
          <SectionCard title="Current workspace" description="Your selected shell context">
            <div className="current-context">
              <span className="current-context__marker" aria-hidden="true" />
              <div>
                <strong>{selectedLabel}</strong>
                <span>{humanRole}</span>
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

        <SectionCard title="Owner Demo workflows" description="Only completed capabilities through BM-013" className="locations-section">
          <div className="shortcut-grid">
            <a href={`/operations?${new URLSearchParams({ location: selection.value }).toString()}`}><strong>Operations</strong><span>Safe Drops, vendors, and payouts</span></a>
            <a href={`/schedule?${new URLSearchParams({ location: selection.value }).toString()}`}><strong>{role === "employee" ? "My Schedule" : "Schedule"}</strong><span>Published shifts and temporary coverage</span></a>
            {role === "primary_owner" || role === "partner" ? <a href={`/administration?${new URLSearchParams({ location: selection.value }).toString()}`}><strong>Administration</strong><span>People, permissions, and support</span></a> : null}
            {demoBoundaryActive() ? <a href="/demo/accounts"><strong>Demo accounts</strong><span>Fictional identities and presentation roles</span></a> : null}
          </div>
        </SectionCard>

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
                return (
                  <a
                    className={`location-card${selected ? " location-card--selected" : ""}`}
                    href={locationHref(location.locationId)}
                    key={location.locationId}
                    aria-current={selected ? "true" : undefined}
                  >
                    <span className="location-card__mark" aria-hidden="true">{location.name.slice(0, 1).toUpperCase()}</span>
                    <span className="location-card__copy">
                      <strong>{location.name}</strong>
                      <span>{roleLabel(location.role)}</span>
                    </span>
                    <span className="location-card__status">{selected ? "Selected" : "Open"}</span>
                  </a>
                );
              })}
            </div>
          )}
        </SectionCard>
      </AppShell>
    </>
  );
}
