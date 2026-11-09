import { ThemeToggle } from "./theme-switch";
import {
  AccessBadge,
  AppShell,
  NavigationItem,
  OutlineIcon,
  RoleBadge,
  Sidebar,
  TopBar
} from "@bm/ui";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { authenticatedContext } from "../lib/server-context";
import {
  canSelectAllManagedLocations,
  locationHref,
  resolveLocationSelection,
  roleLabel,
  shellNavigation,
  navigationGroups,
  type LocationSelection,
  type ShellNavigationItem,
  type ShellLocation,
  type ShellRole
} from "../lib/ui-shell";
import { authorizedShellLocations } from "../lib/ui-shell-server";
import { AccountMenu, LocationSwitcher, MobileNavigation } from "./app-shell-interactions";
import { activeSupportExpiry } from '../lib/support-ui';
import { authorizedNavigation } from '../lib/shell-capabilities';
import { listAccessibleMemberships } from '@bm/database';
import { policyPool } from '../lib/server-context';
import { SupportBoundary, SupportDetails } from './support-boundary';

export interface BusinessShellState {
  readonly current: NonNullable<Awaited<ReturnType<typeof authenticatedContext>>>;
  readonly role: ShellRole;
  readonly roleLabel: string;
  readonly userName: string;
  readonly selection: LocationSelection;
  readonly selectedLabel: string;
  readonly locations: readonly ShellLocation[];
  readonly supportActive: boolean;
}

interface BusinessShellProps {
  readonly active: ShellNavigationItem["id"] | 'account';
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
  readonly children: (state: BusinessShellState) => ReactNode;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  return parts.slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "BM";
}

export async function BusinessShell({ active, searchParams, children }: BusinessShellProps) {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (current.policy.pending) redirect("/pending");

  const parameters = await searchParams;
  const requestedLocation = typeof parameters.location === "string"
    ? parameters.location
    : parameters.location === undefined ? undefined : "invalid-selection";
  const locations = await authorizedShellLocations(current,active==='reports');
  const selection = resolveLocationSelection(locations, requestedLocation);
  if (selection.invalidRequest) redirect(locationHref(selection.value));

  const supportActive = current.policy.support !== undefined;
  const role: ShellRole | undefined = supportActive ? "support" : current.policy.membership?.role;
  if (role === undefined) redirect("/pending");

  const userName = current.session.user.name || current.session.user.email;
  const humanRole = roleLabel(role);
  const selectedLabel = selection.kind === "all"
    ? "All Managed Locations"
    : selection.kind === "location" ? selection.location.name : "No active location";
  const navigation = authorizedNavigation(shellNavigation(role, selection.value), role, current.policy,
    locations.filter(location => selection.kind !== 'location' || selection.location.locationId === location.locationId).map(location => location.locationId));
  const businesses = supportActive ? [] : await listAccessibleMemberships(policyPool(), current.session.user.id);
  const owner = role === 'primary_owner' || role === 'partner';
  // Owners and managers: every destination in the sidebar, grouped; notifications live in the top bar.
  const primaryNavigation = role === 'manager' || owner ? navigation.filter(item => item.id !== 'notifications') : navigation;
  const primaryActive = active;
  const options = [
    ...(canSelectAllManagedLocations(locations)
      ? [{ value: "all", label: "All Managed Locations" }]
      : []),
    ...locations.map((location) => ({ value: location.locationId, label: location.name }))
  ];

  const supportExpiry = supportActive ? await activeSupportExpiry(current) : undefined;
  const sidebar = (
    <Sidebar footer={
      <>
        <div className="sidebar-profile">
          <span className="sidebar-profile__avatar" aria-hidden="true">{initials(userName)}</span>
          <span className="sidebar-profile__copy">
            <strong>{userName}</strong>
            <span>{humanRole}</span>
          </span>
        </div>
      </>
    }>
      <nav className="primary-navigation" aria-label="Primary navigation">
        {navigationGroups(primaryNavigation).map(([group, items]) => <div className="navigation-group" key={group || 'workspace'}>
          <p className="navigation-label">{group || 'Workspace'}</p>
          {items.map((item) => (
            <NavigationItem
              key={item.id}
              label={item.label}
              icon={item.id}
              active={item.id === primaryActive}
              {...(item.href === undefined ? {} : { href: item.href })}
              {...(item.supportingText === undefined ? {} : { supportingText: item.supportingText })}
            />
          ))}
        </div>)}
      </nav>
      <nav className="account-navigation" aria-label="Account navigation">
        <p className="navigation-label">Account</p>
        <NavigationItem label="Account security" icon="account" href="/account/security" active={active === 'account'} />
        {supportActive ? <NavigationItem label="Technical dashboard" icon="settings" href="/platform" /> : null}
      </nav>
    </Sidebar>
  );

  const topBar = (
    <TopBar
      leading={role === 'employee' ? undefined :
        <MobileNavigation
          items={primaryNavigation}
          activeId={primaryActive}
          userName={userName}
          role={humanRole}
        />
      }
      context={<LocationSwitcher key={selection.value} options={options} selectedValue={selection.value} />}
      account={
        <>
          <ThemeToggle />
          {navigation.some(item => item.id === 'notifications') ? <a className="header-notifications" href="/notifications" aria-label="Notifications"><OutlineIcon name="notifications" /></a> : null}
          <AccountMenu userName={userName} initials={initials(userName)} role={humanRole}
            businesses={businesses.map(business => ({ tenantId: business.tenantId, role: business.role }))}
            selectedTenant={current.policy.tenantId ?? ''} support={supportActive} />
        </>
      }
    />
  );

  const content = children({ current, role, roleLabel: humanRole, userName, selection, selectedLabel, locations, supportActive });
  const shell = (
    <>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <div className={role === 'employee' ? 'employee-shell' : undefined}><AppShell sidebar={sidebar} topBar={topBar}>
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
        {supportActive && supportExpiry ? <SupportDetails mode={current.policy.support?.mode ?? 'READ_ONLY'} expiresAt={supportExpiry} names={locations.map(location => location.name)} /> : null}
        {role === 'employee' ? <div className="employee-surface">{content}</div> : role === 'manager' ? <div className="manager-surface">
          {active !== 'home' && <p className="manager-context">{selectedLabel} · Manager workspace</p>}
          {['schedule', 'workforce', 'pay'].includes(active) && <nav className="daily-navigation" aria-label="Team workspace">{navigation.filter(item => ['schedule', 'workforce', 'pay'].includes(item.id)).map(item => <a key={item.id} href={item.href} className="module-button module-button--secondary" aria-current={item.id === active ? 'page' : undefined}>{item.id === 'schedule' ? 'Team schedule' : item.label}</a>)}</nav>}
          {content}
        </div> : owner ? <div className="owner-surface">
          {['schedule', 'workforce', 'pay'].includes(active) && <nav className="daily-navigation" aria-label="Team">{navigation.filter(item => ['schedule', 'workforce', 'pay'].includes(item.id)).map(item => <a key={item.id} href={item.href} className="module-button module-button--secondary" aria-current={item.id === active ? 'page' : undefined}>{item.id === 'schedule' ? 'Team schedule' : item.label}</a>)}</nav>}
          {active === 'settings' && <a className="text-link" href={`/administration?location=${selection.value}&view=modules`}>Administration →</a>}
          {content}
        </div> : content}
      </AppShell>
      {role === 'employee' ? <MobileNavigation items={navigation} activeId={active} userName={userName} role={humanRole} employeeTabs /> : null}</div>
    </>
  );
  return supportActive && supportExpiry
    ? <SupportBoundary key={`${current.session.user.id}:${current.policy.supportGrantId}`} contextKey={`${active}:${selection.value}`} evaluatedAt={new Date().toISOString()} expiresAt={supportExpiry}>{shell}</SupportBoundary>
    : shell;
}

export function RequireLocation({ selection }: { readonly selection: LocationSelection }) {
  if (selection.kind === "location") return null;
  return (
    <section className="module-hero module-hero--warning" aria-labelledby="location-required-heading">
      <p className="module-eyebrow">Location required</p>
      <h1 id="location-required-heading">Choose a location</h1>
      <p>Business actions run against one authorized location at a time. Select a location in the top bar to continue.</p>
      <RoleBadge>Server-authorized locations only</RoleBadge>
    </section>
  );
}
