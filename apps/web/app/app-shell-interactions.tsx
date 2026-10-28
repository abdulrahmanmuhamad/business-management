"use client";

import { Button, NavigationItem, OutlineIcon, RoleBadge, Select } from "@bm/ui";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import type { ShellNavigationItem } from "../lib/ui-shell";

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

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!options.some((option) => option.value === value)) return;
    setIsNavigating(true);
    const query = new URLSearchParams({ location: value });
    if (pathname === "/operations") {
      const current = new URLSearchParams(window.location.search);
      for (const field of ["date", "module"]) { const retained = current.get(field); if (retained) query.set(field, retained); }
    }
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
    <form className="location-switcher" aria-label="Location selection" onSubmit={submit}>
      <label className="location-switcher__label" htmlFor="shell-location">Location</label>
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
  readonly activeId: ShellNavigationItem["id"];
  readonly userName: string;
  readonly role: string;
}

export function MobileNavigation({ items, activeId, userName, role }: MobileNavigationProps) {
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
    const targets = Array.from(document.querySelectorAll<HTMLElement>('.sidebar, .app-shell__main, .top-bar__context, .top-bar__account'));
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
  return (
    <div className="mobile-navigation">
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
      </button>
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
          {items.map((item) => (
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
        </nav>
        <nav className="account-navigation account-navigation--mobile" aria-label="Mobile account navigation">
          <NavigationItem label="Account security" icon="account" href="/account/security" onNavigate={closeNavigation} />
          {role === 'Platform Administrator' ? <NavigationItem label="Technical dashboard" icon="settings" href="/platform" onNavigate={closeNavigation} /> : null}
        </nav>
      </aside>
    </div>
  );
}

interface BusinessOption { readonly tenantId: string; readonly role: string }

export function AccountMenu({ userName, initials, role, businesses, selectedTenant, support }: {
  readonly userName: string; readonly initials: string; readonly role: string;
  readonly businesses: readonly BusinessOption[]; readonly selectedTenant: string; readonly support: boolean;
}) {
  const menuRef = useRef<HTMLDetailsElement>(null);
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
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/v1/session/tenant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantId }) });
      if (!response.ok) throw new Error('Business could not be changed. Your current workspace is still open.');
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
      <span className="top-bar-profile__copy"><strong>{userName}</strong><span>{role}</span></span>
    </summary>
    <div className="account-menu__panel">
      <strong>{userName}</strong><p>{role}</p>
      <a href="/account/security"><OutlineIcon name="account" />Account security</a>
      {support ? <a href="/platform">Technical dashboard</a> : null}
      {!support && businesses.length > 1 ? <form className="module-form" onSubmit={event => void switchBusiness(event)}>
        <label className="form-field" htmlFor="shell-business">Business</label>
        <Select id="shell-business" value={tenantId} onChange={event => setTenantId(event.target.value)} disabled={busy}>
          {businesses.map(business => <option key={business.tenantId} value={business.tenantId}>{business.tenantId} · {business.role}</option>)}
        </Select>
        <Button variant="secondary" type="submit" disabled={busy || tenantId === selectedTenant}>{busy ? 'Opening…' : 'Switch business'}</Button>
        <p className="field-note">Business identifiers are supplied by your authorized memberships.</p>
        {error ? <p role="alert">{error}</p> : null}
      </form> : null}
    </div>
  </details>;
}
