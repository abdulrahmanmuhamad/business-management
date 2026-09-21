import { AccessBadge, AppShell, NavigationItem, RoleBadge, Sidebar, TopBar } from "@bm/ui";
import type { ReactNode } from "react";
import type { AuthenticatedPolicyContext } from "@bm/database";
import { LocationSwitcher, MobileNavigation } from "./app-shell-interactions";
import { canSelectAllManagedLocations, locationHref, roleLabel, shellNavigation,
  type LocationSelection, type ShellLocation, type ShellNavigationItem, type ShellRole } from "../lib/ui-shell";

function initials(name: string): string {
  return name.trim().split(/\s+/u).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "BM";
}

export function OwnerDemoShell({ current, locations, selection, active, path, children }: {
  readonly current: { readonly session: { readonly user: { readonly name?: string | null; readonly email: string } }; readonly policy: AuthenticatedPolicyContext };
  readonly locations: readonly ShellLocation[];
  readonly selection: LocationSelection;
  readonly active: ShellNavigationItem["id"];
  readonly path: string;
  readonly children: ReactNode;
}) {
  const role: ShellRole = current.policy.support !== undefined ? "support" : current.policy.membership?.role ?? "employee";
  const userName = current.session.user.name || current.session.user.email;
  const humanRole = roleLabel(role);
  const navigation = shellNavigation(role);
  const options = [...(canSelectAllManagedLocations(locations) ? [{ value: "all", label: "All Managed Locations" }] : []),
    ...locations.map((location) => ({ value: location.locationId, label: location.name }))];
  const homeHref = locationHref(selection.value);
  const sidebar = <Sidebar footer={<div className="sidebar-profile"><span className="sidebar-profile__avatar" aria-hidden="true">{initials(userName)}</span>
    <span className="sidebar-profile__copy"><strong>{userName}</strong><span>{humanRole}</span></span></div>}>
    <nav className="primary-navigation" aria-label="Primary navigation"><p className="navigation-label">Workspace</p>
      {navigation.map((item) => {
        const href = item.id === "home" ? homeHref : item.href;
        return <NavigationItem key={item.id} label={item.label} {...(href === undefined ? {} : { href })} active={item.id === active} />;
      })}
    </nav>
    <nav className="account-navigation" aria-label="Account navigation"><p className="navigation-label">Account</p>
      <NavigationItem label="Account security" href="/account/security" /></nav>
  </Sidebar>;
  return <>
    <a className="skip-link" href="#main-content">Skip to main content</a>
    <AppShell sidebar={sidebar} topBar={<TopBar
      leading={<MobileNavigation items={navigation} homeHref={homeHref} userName={userName} role={humanRole} activeId={active} />}
      context={<LocationSwitcher key={`${path}:${selection.value}`} options={options} selectedValue={selection.value} path={path} />}
      account={<a className="top-bar-profile" href="/account/security" aria-label={`Account security for ${userName}`}>
        <span className="top-bar-profile__avatar" aria-hidden="true">{initials(userName)}</span><span className="top-bar-profile__copy"><strong>{userName}</strong><span>{humanRole}</span></span></a>}>
    </TopBar>}>
      {current.policy.support !== undefined ? <div className="support-banner" role="status"><span className="support-banner__icon" aria-hidden="true">i</span>
        <div><strong>Support access is active</strong><p>{current.policy.support.mode.replace("_", " ")} access for {locations.map((item) => item.name).join(", ")}. Actions remain attributed to this administrator.</p></div>
        <AccessBadge mode={current.policy.support.mode} /></div> : null}
      <div className="page-heading"><div><p className="eyebrow">{selection.kind === "all" ? "All Managed Locations" : selection.kind === "location" ? selection.location.name : humanRole}</p></div><RoleBadge>{humanRole}</RoleBadge></div>
      {children}
    </AppShell>
  </>;
}
