"use client";

import { NavigationItem, RoleBadge } from "@bm/ui";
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
        <select
          id="shell-location"
          name="location"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={isNavigating}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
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
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeNavigation();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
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
      <aside className="mobile-navigation__panel" id="mobile-navigation-panel" hidden={!open}>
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
              {...(item.href === undefined ? {} : { href: item.href })}
              active={item.id === activeId}
              {...(item.supportingText === undefined ? {} : { supportingText: item.supportingText })}
              onNavigate={closeNavigation}
            />
          ))}
        </nav>
        <nav className="account-navigation account-navigation--mobile" aria-label="Mobile account navigation">
          <NavigationItem label="Account security" href="/account/security" onNavigate={closeNavigation} />
        </nav>
      </aside>
    </div>
  );
}
