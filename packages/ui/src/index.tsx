import type { ReactNode } from "react";

export interface HealthBadgeProps {
  readonly label: string;
  readonly ready: boolean;
}

export function HealthBadge({ label, ready }: HealthBadgeProps) {
  return (
    <span aria-label={`${label}: ${ready ? "ready" : "unavailable"}`}>
      {label}: {ready ? "ready" : "unavailable"}
    </span>
  );
}

export interface AppShellProps {
  readonly sidebar: ReactNode;
  readonly topBar: ReactNode;
  readonly children: ReactNode;
}

export function AppShell({ sidebar, topBar, children }: AppShellProps) {
  return (
    <div className="app-shell">
      {sidebar}
      <div className="app-shell__workspace">
        {topBar}
        <main className="app-shell__main" id="main-content" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}

export interface SidebarProps {
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}

export function Sidebar({ children, footer }: SidebarProps) {
  return (
    <aside className="sidebar" aria-label="Business Management navigation">
      <div className="sidebar__brand" aria-label="Business Management">
        <span className="sidebar__brand-mark" aria-hidden="true">BM</span>
        <span>
          <strong>Business</strong>
          <span>Management</span>
        </span>
      </div>
      <div className="sidebar__content">{children}</div>
      {footer === undefined ? null : <div className="sidebar__footer">{footer}</div>}
    </aside>
  );
}

export interface TopBarProps {
  readonly leading?: ReactNode;
  readonly context: ReactNode;
  readonly account: ReactNode;
}

export function TopBar({ leading, context, account }: TopBarProps) {
  return (
    <header className="top-bar">
      {leading === undefined ? null : <div className="top-bar__leading">{leading}</div>}
      <div className="top-bar__context">{context}</div>
      <div className="top-bar__account">{account}</div>
    </header>
  );
}

export interface NavigationItemProps {
  readonly label: string;
  readonly href?: string;
  readonly active?: boolean;
  readonly supportingText?: string;
  readonly onNavigate?: () => void;
}

export function NavigationItem({
  label,
  href,
  active = false,
  supportingText,
  onNavigate
}: NavigationItemProps) {
  const content = (
    <>
      <span className="navigation-item__marker" aria-hidden="true" />
      <span className="navigation-item__copy">
        <span>{label}</span>
        {supportingText === undefined ? null : <small>{supportingText}</small>}
      </span>
    </>
  );
  if (href === undefined) {
    return (
      <span className="navigation-item navigation-item--planned" aria-disabled="true">
        {content}
      </span>
    );
  }
  return (
    <a
      className={`navigation-item${active ? " navigation-item--active" : ""}`}
      href={href}
      aria-current={active ? "page" : undefined}
      onClick={onNavigate}
    >
      {content}
    </a>
  );
}

export interface RoleBadgeProps {
  readonly children: ReactNode;
}

export function RoleBadge({ children }: RoleBadgeProps) {
  return <span className="role-badge">{children}</span>;
}

export interface AccessBadgeProps {
  readonly mode: "READ_ONLY" | "FULL";
}

export function AccessBadge({ mode }: AccessBadgeProps) {
  return <span className={`access-badge access-badge--${mode.toLowerCase()}`}>{mode.replace("_", " ")}</span>;
}

export interface WelcomePanelProps {
  readonly eyebrow: string;
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}

export function WelcomePanel({ eyebrow, title, description, children }: WelcomePanelProps) {
  return (
    <section className="welcome-panel" aria-labelledby="welcome-heading">
      <p className="welcome-panel__eyebrow">{eyebrow}</p>
      <h1 id="welcome-heading">{title}</h1>
      <p className="welcome-panel__description">{description}</p>
      {children === undefined ? null : <div className="welcome-panel__actions">{children}</div>}
    </section>
  );
}

export interface SectionCardProps {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
  readonly className?: string;
}

export function SectionCard({ title, description, children, className }: SectionCardProps) {
  return (
    <section className={`section-card${className === undefined ? "" : ` ${className}`}`}>
      <div className="section-card__heading">
        <h2>{title}</h2>
        {description === undefined ? null : <p>{description}</p>}
      </div>
      {children}
    </section>
  );
}
