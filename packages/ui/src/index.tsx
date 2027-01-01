import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SelectHTMLAttributes } from "react";

export type IconName = "home" | "operations" | "schedule" | "workforce" | "pay" | "reports" | "documents" | "administration" | "settings" | "notifications" | "account" | "my_entries" | "pos" | "pnc" | "vendors" | "categories" | "setup" | "locations" | "people" | "upload" | "brand" | "pin" | "back" | "clock" | "cash" | "transfers" | "guests" | "messages";

const iconPaths: Record<IconName, string> = {
  pnc: "M5 3h10l4 4v14H5zM14 3v5h5M8 12h8M8 16h8",
  vendors: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M20 21v-2a4 4 0 0 0-3-3.87M16 3a4 4 0 0 1 0 8",
  categories: "M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9zM8 8h.01",
  setup: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  upload: "M12 16V3M7 8l5-5 5 5M4 15v6h16v-6",
  brand: "M4 3h10v18H4zM6 6h6v5H6M14 13h3v5a2 2 0 0 0 4 0V8l-3-3M2 21h14",
  pin: "M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  back: "M19 12H5M10 7l-5 5 5 5",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2",
  cash: "M3 6h18v12H3zM7 10h.01M17 14h.01M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  transfers: "M4 8h14l-4-4m6 12H6l4 4",
  locations: "M12 21s7-6 7-12a7 7 0 1 0-14 0c0 6 7 12 7 12ZM12 6v6m-3-3h6",
  // A person with a clock: someone here for a set time (guests).
  guests: "M14 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M8 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M18 14a4 4 0 1 0 0 8 4 4 0 0 0 0-8M18 16v2l1.2 1.2",
  people: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M15 3.13a4 4 0 0 1 0 7.75M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  home: "m3 10 9-7 9 7M5 9v12h5v-7h4v7h5V9",
  operations: "M3 5h18v14H3zM3 10h18M7 15h3",
  schedule: "M4 5h16v16H4zM8 3v4m8-4v4M4 11h16",
  workforce: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2",
  pay: "M6 3h9l4 4v14H6zM14 3v5h5M9 12h7m-7 4h5",
  reports: "M4 21V11h4v10m2 0V7h4v14m2 0V3h4v18",
  messages: "M4 4h16v12H10l-5 4v-4H4zM8 8h8M8 12h5",
  documents: "M6 3h9l4 4v14H6zM14 3v5h5M9 12h7m-7 4h7",
  administration: "M8 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8M2 21v-3a6 6 0 0 1 12 0v3m3-18a4 4 0 0 1 0 8m0 4a6 6 0 0 1 5 6",
  settings: "m9 3-1 3-3 1-2 4 2 2v3l3 2 1 3h6l1-3 3-2v-3l2-2-2-4-3-1-1-3zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
  notifications: "M5 17h14l-2-3V9a5 5 0 0 0-10 0v5zM10 21h4M12 2v2",
  account: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 21v-2a8 5 0 0 1 16 0v2z",
  my_entries: "M6 3h12v18H6zM9 8h6m-6 4h6m-6 4h4",
  pos: "M5 3h14v18l-3-2-4 2-4-2-3 2zM8 7h8m-8 4h8m-8 4h4"
};

export function OutlineIcon({ name }: { readonly name: IconName }) {
  return <svg className="outline-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={iconPaths[name]} /></svg>;
}

export function Button({ className = "", variant = "primary", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { readonly variant?: "primary" | "secondary" | "danger" }) {
  return <button {...props} className={`ui-button ui-button--${variant} ${className}`} />;
}
export function Input({ className = "", ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`ui-input ${className}`} />;
}
export function Select({ className = "", ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`ui-input ${className}`} />;
}
export function Badge({ children }: { readonly children: ReactNode }) {
  return <span className="ui-badge">{children}</span>;
}
export function FormSection({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return <fieldset className="ui-form-section"><legend>{title}</legend>{children}</fieldset>;
}
export function PageContainer({ children }: { readonly children: ReactNode }) {
  return <div className="ui-page">{children}</div>;
}
export function DetailPanel({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return <section className="ui-detail"><h2>{title}</h2>{children}</section>;
}
export function StatusPanel({ state, title, children }: { readonly state: "loading" | "empty" | "error" | "denied"; readonly title: string; readonly children?: ReactNode }) {
  return <section className={`ui-status ui-status--${state}`} role={state === "error" ? "alert" : "status"} aria-busy={state === "loading"}><strong>{title}</strong>{children}</section>;
}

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
        <span className="sidebar__brand-mark" aria-hidden="true"><OutlineIcon name="brand" /></span>
        <span>
          <strong>Business Management</strong>
          <small>Every location. Connected.</small>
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
      <span className="mobile-brand">Business Management</span>
      <div className="top-bar__context">{context}</div>
      <div className="top-bar__account">{account}</div>
    </header>
  );
}

export interface NavigationItemProps {
  readonly icon?: IconName;
  readonly label: string;
  readonly href?: string;
  readonly active?: boolean;
  readonly supportingText?: string;
  /** Small count shown after the label (unread notifications). */
  readonly count?: string;
  readonly onNavigate?: () => void;
}

export function NavigationItem({
  label,
  icon = "home",
  href,
  active = false,
  supportingText,
  count,
  onNavigate
}: NavigationItemProps) {
  const content = (
    <>
      <OutlineIcon name={icon} />
      <span className="navigation-item__copy">
        <span>{label}{count === undefined ? null : <span className="navigation-item__count" aria-label={`${count} unread`}>{count}</span>}</span>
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
