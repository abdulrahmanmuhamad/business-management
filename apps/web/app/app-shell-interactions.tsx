"use client";

import { Button, NavigationItem, OutlineIcon, RoleBadge, Select } from "@bm/ui";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import { navigationGroups, type ShellNavigationItem } from "../lib/ui-shell";
import { locationSwitchQuery } from "../lib/route-context";
import { confirmLeave, discardAllUnsaved } from "./form-session";
import { MessagesNavigationItem, MoreUnread } from "./messages/unread";
import { ReportProblem } from "./report-problem";

export interface LocationOption {
  readonly value: string;
  readonly label: string;
}

export interface LocationSwitcherProps {
  readonly options: readonly LocationOption[];
  readonly selectedValue: string;
}

export function LocationSwitcher({ options, selectedValue }: LocationSwitcherProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [value, setValue] = useState(selectedValue);
  const [isNavigating, setIsNavigating] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!options.some((option) => option.value === value)) return;
    // FX-06: switching location keeps unsent typing in this app session (each location has its own); ask first.
    const choice = await confirmLeave(`${pathname}?location=${value}`, { canKeep: true });
    if (choice === 'stay') return;
    if (choice === 'discard') discardAllUnsaved({ onScreenOnly: true });
    setIsNavigating(true);
    // FX-10: keep only this route's safe view fields (date, module, view…); record IDs, cursors and searches belong to
    // the old location and are dropped.
    const query = locationSwitchQuery(pathname, new URLSearchParams(window.location.search), value);
    router.push(`${pathname}?${query.toString()}`);
  }

  if (options.length === 0) {
    return (
      <div className="location-switcher location-switcher--empty">
        <span className="location-switcher__label">Location</span>
        <strong>No active locations</strong>
      </div>
    );
  }

  return (
    <form className="location-switcher" aria-label="Location selection" onSubmit={event => { void submit(event); }}>
      <label className="location-switcher__label" htmlFor="shell-location"><OutlineIcon name="pin" />Location</label>
      <div className="location-switcher__control">
        <Select
          id="shell-location"
          name="location"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={isNavigating}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </Select>
        <button
          className="location-switcher__apply"
          type="submit"
          disabled={isNavigating || value === selectedValue}
        >
          {isNavigating ? "Opening…" : "Apply"}
        </button>
      </div>
    </form>
  );
}

export interface MobileNavigationProps {
  readonly items: readonly ShellNavigationItem[];
  readonly activeId: ShellNavigationItem["id"] | 'account';
  readonly userName: string;
  readonly role: string;
  readonly employeeTabs?: boolean;
  /** Unread messages when the page was drawn; the count then keeps itself current. */
  readonly unreadMessages?: string | undefined;
}

export function MobileNavigation({ items, activeId, userName, role, employeeTabs = false, unreadMessages }: MobileNavigationProps) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const restoreTriggerFocusRef = useRef(false);

  const closeNavigation = useCallback(() => {
    restoreTriggerFocusRef.current = true;
    setOpen(false);
  }, []);

  useEffect(() => {
    if (open || !restoreTriggerFocusRef.current) return;
    restoreTriggerFocusRef.current = false;
    triggerRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const panel = panelRef.current;
    const targets = Array.from(document.querySelectorAll<HTMLElement>('.sidebar, .app-shell__main, .top-bar__context, .top-bar__account, .employee-bottom-navigation'));
    const previous = targets.map(target => target.inert);
    targets.forEach(target => { target.inert = true; });
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel?.querySelector<HTMLButtonElement>('button')?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); closeNavigation(); }
      if (event.key !== 'Tab' || panel === null) return;
      const controls = Array.from(panel.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), [tabindex="0"]'));
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    const resize = () => { if (window.matchMedia('(min-width: 1025px)').matches) closeNavigation(); };
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener('resize', resize);
      targets.forEach((target, index) => { target.inert = previous[index] ?? false; });
      document.body.style.overflow = overflow;
    };
  }, [closeNavigation, open]);
  const tabs = [{ id: 'home', label: 'Home' }, { id: 'operations', label: 'Transactions' }, { id: 'schedule', label: 'Schedule' }, { id: 'pay', label: 'My Pay' }] as const;
  const moreActive = !tabs.some(tab => tab.id === activeId) || pathname === '/account/security';
  return (
    <div className={employeeTabs ? 'mobile-navigation employee-mobile-navigation' : 'mobile-navigation'}>
      {employeeTabs ? <nav className="employee-bottom-navigation" aria-label="Employee navigation">
        {tabs.map(tab => { const item = items.find(item => item.id === tab.id); return item?.href ? <a key={tab.id} href={item.href} aria-current={!moreActive && activeId === tab.id ? 'page' : undefined}><OutlineIcon name={tab.id} /><span>{tab.label}</span></a> : <span key={tab.id} aria-disabled="true"><OutlineIcon name={tab.id} /><span>{tab.label}</span></span>; })}
        <button type="button" ref={triggerRef} aria-label="Open navigation menu" aria-describedby="more-unread" aria-expanded={open} aria-controls="mobile-navigation-panel" aria-current={moreActive ? 'page' : undefined} onClick={() => setOpen(true)}><svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="4" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="20" cy="12" r="2"/></svg><span>More</span><MoreUnread initial={unreadMessages} /></button>
      </nav> :
      <button
        className="mobile-navigation__trigger"
        ref={triggerRef}
        type="button"
        aria-label={open ? "Close navigation menu" : "Open navigation menu"}
        aria-expanded={open}
        aria-controls="mobile-navigation-panel"
        onClick={() => open ? closeNavigation() : setOpen(true)}
      >
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
      </button>}
      <button
        className="mobile-navigation__backdrop"
        type="button"
        hidden={!open}
        onClick={closeNavigation}
        aria-label="Close navigation menu"
        tabIndex={-1}
      />
      <aside ref={panelRef} role="dialog" aria-modal="true" aria-label="Navigation menu" className="mobile-navigation__panel" id="mobile-navigation-panel" hidden={!open}>
        <div className="mobile-navigation__header">
          <div>
            <p>Signed in as</p>
            <strong>{userName}</strong>
          </div>
          <button type="button" className="mobile-navigation__close" onClick={closeNavigation} aria-label="Close navigation menu">
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <RoleBadge>{role}</RoleBadge>
        <nav className="primary-navigation primary-navigation--mobile" aria-label="Mobile primary navigation">
          {navigationGroups(items).map(([group, groupItems]) => <div className="navigation-group" key={group || "workspace"}>
            {group ? <p className="navigation-label">{group}</p> : null}
          {groupItems.map((item) => item.id === "messages" && item.href !== undefined
            ? <MessagesNavigationItem key={item.id} label={item.label} icon="messages" href={item.href} active={item.id === activeId} initial={unreadMessages} onNavigate={closeNavigation} /> : (
              <NavigationItem
                key={item.id}
                label={item.label}
                icon={item.id}
                {...(item.href === undefined ? {} : { href: item.href })}
                active={item.id === activeId}
                {...(item.supportingText === undefined ? {} : { supportingText: item.supportingText })}
                onNavigate={closeNavigation}
              />
            ))}
          </div>)}
        </nav>
        <nav className="account-navigation account-navigation--mobile" aria-label="Mobile account navigation">
          <NavigationItem label="Account security" icon="account" href="/account/security" active={activeId === 'account'} onNavigate={closeNavigation} />
          {role === 'Platform Administrator' ? <NavigationItem label="Technical dashboard" icon="settings" href="/platform" onNavigate={closeNavigation} /> : null}
        </nav>
      </aside>
    </div>
  );
}

interface BusinessOption { readonly tenantId: string; readonly name: string; readonly role: string }

export function AccountMenu({ userName, initials, role, businesses, selectedTenant, support }: {
  readonly userName: string; readonly initials: string; readonly role: string;
  readonly businesses: readonly BusinessOption[]; readonly selectedTenant: string; readonly support: boolean;
}) {
  const menuRef = useRef<HTMLDetailsElement>(null);
  const activeName = businesses.find(business => business.tenantId === selectedTenant)?.name;
  const [tenantId, setTenantId] = useState(selectedTenant);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && menuRef.current) menuRef.current.open = false;
    };
    document.addEventListener('click', outside);
    return () => document.removeEventListener('click', outside);
  }, []);
  async function switchBusiness(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!businesses.some(business => business.tenantId === tenantId) || tenantId === selectedTenant) return;
    // FX-06: unsent typing belongs to this business and is never carried into another one.
    const choice = await confirmLeave('/', { canKeep: false });
    if (choice === 'stay') return;
    discardAllUnsaved();
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/v1/session/tenant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantId }) });
      if (!response.ok) throw new Error(response.status === 404 ? 'That business is no longer available to you. Your current workspace is still open.' : 'Business could not be changed. Your current workspace is still open.');
      // FX-04: every other open tab of this browser drops its protected screens before it can show or send anything
      // for the old business under the new one.
      announceWorkspace(tenantId);
      // A business-context change needs a fresh document to discard protected client state.
      window.location.assign(new URL('/', window.location.href).href);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Business could not be changed.'); setBusy(false); }
  }
  return <details className="account-menu" ref={menuRef} onKeyDown={event => {
    if (event.key === 'Escape' && menuRef.current?.open) {
      event.preventDefault(); menuRef.current.open = false; menuRef.current.querySelector('summary')?.focus();
    }
  }}>
    <summary className="top-bar-profile" role="button" aria-label={`Account menu for ${userName}`}>
      <span className="top-bar-profile__avatar" aria-hidden="true">{initials}</span>
      <span className="top-bar-profile__copy"><strong>{userName}</strong><span>{activeName === undefined ? role : `${role} · ${activeName}`}</span></span>
    </summary>
    <div className="account-menu__panel">
      <strong>{userName}</strong><p>{role}</p>{activeName === undefined ? null : <p>Business: <strong>{activeName}</strong></p>}
      <a href="/account/security"><OutlineIcon name="account" />Account security</a>
      {support ? <a href="/platform">Technical dashboard</a> : <ReportProblem />}
      {!support && businesses.length > 1 ? <form className="module-form" onSubmit={event => void switchBusiness(event)}>
        <label className="form-field" htmlFor="shell-business">Business</label>
        <Select id="shell-business" value={tenantId} onChange={event => setTenantId(event.target.value)} disabled={busy}>
          {businesses.map(business => <option key={business.tenantId} value={business.tenantId}>{business.name} · {business.role}{business.tenantId === selectedTenant ? ' (open now)' : ''}</option>)}
        </Select>
        <Button variant="secondary" type="submit" disabled={busy || tenantId === selectedTenant}>{busy ? 'Opening…' : 'Switch business'}</Button>
        <p className="field-note">Only businesses you belong to are listed. Switching closes this business&apos;s screens in your other tabs too.</p>
        {error ? <p role="alert">{error}</p> : null}
      </form> : null}
    </div>
  </details>;
}

const workspaceChannel = 'bm.workspace';

/** Tell this browser's other tabs that the session now belongs to another business (FX-04). */
export function announceWorkspace(tenantId: string) {
  try { const channel = new BroadcastChannel(workspaceChannel); channel.postMessage({ kind: 'business', tenantId }); channel.close(); } catch { /* other tabs recheck on their next request */ }
}

/**
 * FX-04: when another tab switches business (the session cookie is shared), this tab stops showing and sending anything
 * for its old business: it leaves its current screen for the new business's start page, so no protected projection or
 * unsent form of the old business stays usable under the new one. Drafts are never copied across businesses.
 */
export function WorkspaceSync({ tenantId }: { readonly tenantId: string }) {
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('workspace') !== 'changed') return;
    url.searchParams.delete('workspace');
    window.history.replaceState(window.history.state, '', url);
    queueMicrotask(() => setChanged(true));
  }, []);
  useEffect(() => {
    let channel: BroadcastChannel | null = null;
    try { channel = new BroadcastChannel(workspaceChannel); } catch { return; }
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as { kind?: unknown; tenantId?: unknown } | null;
      if (data?.kind !== 'business' || typeof data.tenantId !== 'string' || data.tenantId === tenantId) return;
      document.body.setAttribute('inert', '');
      window.location.replace(new URL('/?workspace=changed', window.location.href).href);
    };
    return () => { channel?.close(); };
  }, [tenantId]);
  return changed ? <p className="workspace-changed" role="status">The business was switched in another tab, so this tab now shows the business that is open.</p> : null;
}
