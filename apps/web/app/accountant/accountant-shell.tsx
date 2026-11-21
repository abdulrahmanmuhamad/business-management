import Link from "next/link";
import type { ReactNode } from "react";
import type { AccountantArea } from "@bm/database";
import { AccountantMenuButton } from "./accountant-menu";

/** The accountant's frame (owner, 19-20 Nov 2026; canvas "Main" and "Phone"): view only, no shifts, schedule or "Needs you". */
export const accountantPages: readonly { readonly id: string; readonly label: string; readonly area: AccountantArea | null; readonly href: string | null }[] = [
  { id: "summary", label: "Summary", area: null, href: "/accountant" },
  { id: "sales", label: "Sales", area: "sales", href: "/accountant/sales" },
  { id: "fuel", label: "Fuel", area: "fuel", href: "/accountant/fuel" },
  { id: "payouts", label: "Payouts", area: "payouts", href: "/accountant/payouts" },
  { id: "pay", label: "Employee pay", area: "pay", href: "/accountant/pay" },
  { id: "cash", label: "Cash & bank", area: "cash", href: "/accountant/cash" },
  { id: "lottery", label: "Lottery & EBT", area: "lottery_ebt", href: "/accountant/lottery" },
  { id: "downloads", label: "Downloads", area: null, href: "/accountant/downloads" },
  // Owner, 21 Nov 2026: needs Sales, Fuel or Payouts (canvas "Accountant · QuickBooks").
  { id: "quickbooks", label: "QuickBooks", area: null, href: "/accountant/quickbooks" },
  { id: "changes", label: "Changes", area: null, href: "/accountant/changes" }
];

export function AccountantShell({ active, title, areas, unseen, keep, children }: {
  readonly active: string; readonly title: string; readonly areas: readonly AccountantArea[]; readonly unseen: number;
  /** where/when carried from page to page. */
  readonly keep?: string; readonly children: ReactNode;
}) {
  const pages = accountantPages.filter(page => page.id === "quickbooks" ? areas.some(a => a === "sales" || a === "fuel" || a === "payouts")
    : page.area === null || areas.includes(page.area));
  const carry = (href: string, id: string) => keep && id !== "changes" ? `${href}?${keep}` : href;
  return <div className="acct">
    <header className="acct-phone-head">
      <div><div className="acct-phone-head__title">{title}</div><div className="acct-phone-head__sub">Accountant · view only</div></div>
      <AccountantMenuButton />
    </header>
    <nav className="acct-nav" id="acct-nav" aria-label="Accountant menu">
      <div className="acct-nav__brand">Business Management</div>
      <div className="acct-nav__role">Accountant · view only</div>
      {pages.map(page => page.href === null
        ? <span key={page.id} className="acct-nav__link acct-nav__soon">{page.label} <small>Soon</small></span>
        : <Link key={page.id} className="acct-nav__link" href={carry(page.href, page.id)} aria-current={page.id === active ? "page" : undefined}>
          {page.label}{page.id === "changes" && unseen > 0 ? <span className="acct-badge" aria-label={`${unseen} not seen`}>{unseen}</span> : null}
        </Link>)}
      <Link className="acct-nav__link acct-nav__account" href="/account/security">Account &amp; sign-in</Link>
    </nav>
    <main className="acct-main">{children}</main>
  </div>;
}
