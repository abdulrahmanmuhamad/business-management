import { ThemeToggle } from "./theme-switch";
import { NotificationBell } from "./notification-bell";
import {
  AccessBadge,
  AppShell,
  NavigationItem,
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
import { AccountMenu, LocationSwitcher, MobileNavigation, WorkspaceSync } from "./app-shell-interactions";
import { OutstandingSaves } from "./outstanding-saves";
import { activeSupportExpiry } from '../lib/support-ui';
import { authorizedNavigation } from '../lib/shell-capabilities';
import { readBusinessDirectory, readNavigationCapabilities, msgUnread, readUnreadNotificationCount } from '@bm/database';
import { Suspense } from 'react';
import { PageReturn } from './page-return';
import { employeeReportDuties } from '../lib/report-duties';
import { policyPool } from '../lib/server-context';
import { MessagesNavigationItem } from './messages/unread';
import { MessagesButton } from './messages/entry';
import { badge } from './messages/model';
import { SupportBoundary, SupportDetails } from './support-boundary';

export interface BusinessShellState {
  readonly current: NonNullable<Awaited<ReturnType<typeof authenticatedContext>>>;
  readonly role: ShellRole;
  /** A partner with only some stores (migration 283). `role` is "manager"; every location he can pick is his. */
  readonly storePartner: boolean;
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
  const storePartner = !supportActive && current.policy.membership?.storePartner === true;
  const humanRole = storePartner ? "Partner" : roleLabel(role);
  const selectedLabel = selection.kind === "all"
    ? "All Managed Locations"
    : selection.kind === "location" ? selection.location.name : "No active location";
  const selectedLocationIds = locations.filter(location => selection.kind !== 'location' || selection.location.locationId === location.locationId).map(location => location.locationId);
  // These reads don't depend on each other: run them together (PR 5). The bell needs only its count.
  const [duties, unread, unreadMessages, businesses, capabilities] = await Promise.all([
    role === 'employee' ? employeeReportDuties(current.session.session.id, selectedLocationIds) : Promise.resolve(undefined),
    supportActive ? Promise.resolve(undefined) : readUnreadNotificationCount(policyPool(), current.session.session.id)
      .then(page => page.unread_count > 0 ? `${page.unread_count}${page.unread_capped ? '+' : ''}` : undefined).catch(() => undefined),
    // Messages: the menu count over all their locations. Support has no messages; a failed read shows no count.
    supportActive ? Promise.resolve(undefined) : msgUnread(policyPool(), { sessionId: current.session.session.id }).then(value => badge(value.unread, value.capped)).catch(() => undefined),
    // FX-04: the person's own active businesses by name (bm.business_directory). A failed read shows no switcher
    // rather than identifiers.
    supportActive ? Promise.resolve([]) : readBusinessDirectory(policyPool(), current.session.session.id).catch(() => []),
    // FX-05: Cash and Money transfers follow the cash workflows' own rule. A failed read leaves those links out
    // (never allowed by default) and says so below.
    supportActive || role === 'employee' || selectedLocationIds.length === 0 ? Promise.resolve(null)
      : readNavigationCapabilities(policyPool(), current.session.session.id, selectedLocationIds.slice(0, 50))
        .then(value => ({ ok: true as const, cash: new Set(value.items.filter(item => item.cash).map(item => item.location_id)) }))
        .catch(() => ({ ok: false as const, cash: null }))
  ]);
  const navigation = authorizedNavigation(shellNavigation(role, selection.value, storePartner), role, current.policy, selectedLocationIds, duties, capabilities?.cash ?? null);
  const capabilitiesUnavailable = capabilities !== null && !capabilities.ok;
  const owner = role === 'primary_owner' || role === 'partner';
  // Owners and managers: every destination in the sidebar, grouped; notifications live in the top bar.
  const primaryNavigation = navigation.filter(item => item.id !== 'notifications');
  const messagesHref = navigation.find(item => item.id === 'messages')?.href;
  const hasNotifications = navigation.some(item => item.id === 'notifications');
  const today = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date());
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
        {capabilitiesUnavailable ? <p className="field-note" role="status">Some menu items could not be checked, so Cash and Money transfers are hidden for now. Reload to try again.</p> : null}
        {navigationGroups(primaryNavigation).map(([group, items]) => <div className="navigation-group" key={group || 'workspace'}>
          <p className="navigation-label">{group || 'Workspace'}</p>
          {items.map((item) => item.id === 'messages' && item.href !== undefined
            ? <MessagesNavigationItem key={item.id} label={item.label} icon="messages" href={item.href} active={item.id === primaryActive} initial={unreadMessages} /> : (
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
        {hasNotifications ? <NavigationItem label="Notifications" icon="notifications" href="/notifications" active={active === 'notifications'} {...(unread === undefined ? {} : { count: unread })} /> : null}
        <NavigationItem label={role === 'employee' ? 'My account' : 'Account security'} icon="settings" href="/account/security" active={active === 'account'} />
        {supportActive ? <NavigationItem label="Technical dashboard" icon="settings" href="/platform" /> : null}
      </nav>
    </Sidebar>
  );

  const topBar = (
    <TopBar
      leading={role === 'employee' ? undefined :
        <MobileNavigation
          items={navigation}
          activeId={primaryActive}
          userName={userName}
          role={humanRole}
          unreadMessages={unreadMessages}
        />
      }
      context={<LocationSwitcher key={selection.value} options={options} selectedValue={selection.value} />}
      account={
        <>
          <span className="top-bar__date">{today}</span>
          <ThemeToggle />
          {messagesHref === undefined ? null : <MessagesButton href={messagesHref} active={active === 'messages'} initial={unreadMessages} />}
          {hasNotifications ? <NotificationBell {...(unread === undefined ? {} : { initial: unread })} /> : null}
          <AccountMenu userName={userName} initials={initials(userName)} role={humanRole}
            businesses={businesses.map(business => ({ tenantId: business.tenant_id, name: business.name, role: business.tenant_id === current.policy.tenantId ? humanRole : roleLabel(business.role) }))}
            selectedTenant={current.policy.tenantId ?? ''} support={supportActive} />
        </>
      }
    />
  );

  const content = children({ current, role, storePartner, roleLabel: humanRole, userName, selection, selectedLabel, locations, supportActive });
  const shell = (
    <>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      {supportActive ? null : <WorkspaceSync tenantId={current.policy.tenantId ?? ''} />}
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
        {supportActive ? null : <OutstandingSaves />}
        <Suspense fallback={null}><PageReturn role={storePartner ? "partner" : role} homeHref={locationHref(selection.value)} scope={`${current.session.user.id}:${current.policy.tenantId ?? ''}:${role}`} /></Suspense>
        {role === 'employee' ? <div className="employee-surface">{content}</div> : role === 'manager' ? <div className="manager-surface">
          {['schedule', 'workforce', 'pay'].includes(active) && <nav className="daily-navigation" aria-label="Team workspace">{navigation.filter(item => ['schedule', 'workforce', 'pay'].includes(item.id)).map(item => <a key={item.id} href={item.href} className="module-button module-button--secondary" aria-current={item.id === active ? 'page' : undefined}>{item.id === 'schedule' ? 'Team schedule' : item.label}</a>)}</nav>}
          {content}
        </div> : owner ? <div className="owner-surface">
          {['schedule', 'workforce', 'pay'].includes(active) && <nav className="daily-navigation" aria-label="Team">{navigation.filter(item => ['schedule', 'workforce', 'pay'].includes(item.id)).map(item => <a key={item.id} href={item.href} className="module-button module-button--secondary" aria-current={item.id === active ? 'page' : undefined}>{item.id === 'schedule' ? 'Team schedule' : item.label}</a>)}</nav>}
          {content}
        </div> : content}
      </AppShell>
      {role === 'employee' ? <MobileNavigation items={navigation} activeId={active} userName={userName} role={humanRole} unreadMessages={unreadMessages} employeeTabs /> : null}</div>
    </>
  );
  return supportActive && supportExpiry
    ? <SupportBoundary key={`${current.session.user.id}:${current.policy.supportGrantId}`} contextKey={`${active}:${selection.value}`} evaluatedAt={new Date().toISOString()} expiresAt={supportExpiry}>{shell}</SupportBoundary>
    : shell;
}

/**
 * FX-03 / UX-04: on All locations, a location-specific editor never picks a location by itself. The person chooses one of
 * the locations the server already authorized for them, and lands back on the editor they asked for.
 */
export function ChooseLocation({ title, purpose, locations, hrefFor }: {
  readonly title: string; readonly purpose: string; readonly locations: readonly ShellLocation[]; readonly hrefFor: (locationId: string) => string;
}) {
  return (
    <section className="module-hero module-hero--warning" aria-labelledby="choose-location-heading">
      <p className="module-eyebrow">Choose a location</p>
      <h1 id="choose-location-heading">{title}</h1>
      <p>{purpose} These settings belong to one location at a time, so nothing changes until you choose one.</p>
      <ul className="choose-location-list" aria-label="Locations you can open">
        {locations.map((location) => <li key={location.locationId}><a className="module-button module-button--secondary" href={hrefFor(location.locationId)}>{location.name}</a></li>)}
      </ul>
    </section>
  );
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
