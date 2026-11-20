import Link from "next/link";
import type { ReactNode } from "react";
import type { AccountantArea } from "@bm/database";

/** The accountant's own frame (owner, 19 Nov 2026): view only, no shifts, schedule or "Needs you". */
export const accountantPages: readonly { readonly id: string; readonly label: string; readonly area: AccountantArea | null; readonly href: string | null }[] = [
  { id: "home", label: "Home", area: null, href: "/accountant" },
  { id: "summary", label: "Summary", area: null, href: null },
  { id: "sales", label: "Sales", area: "sales", href: null },
  { id: "fuel", label: "Fuel", area: "fuel", href: null },
  { id: "payouts", label: "Payouts", area: "payouts", href: null },
  { id: "pay", label: "Employee pay", area: "pay", href: null },
  { id: "cash", label: "Cash & bank", area: "cash", href: null },
  { id: "lottery", label: "Lottery & EBT", area: "lottery_ebt", href: null },
  { id: "downloads", label: "Downloads", area: null, href: null }
];

export function AccountantShell({ active, business, areas, children }: {
  readonly active: string; readonly business: string; readonly areas: readonly AccountantArea[]; readonly children: ReactNode;
}) {
  const pages = accountantPages.filter(page => page.area === null || areas.includes(page.area));
  return <div className="accountant-shell">
    <nav className="accountant-nav" aria-label="Accountant menu">
      <div className="accountant-nav__brand"><strong>{business}</strong><span>Accountant · view only</span></div>
      <ul>{pages.map(page => <li key={page.id}>{page.href === null
        ? <span className="accountant-nav__soon">{page.label} <small>Coming soon</small></span>
        : <Link href={page.href} aria-current={page.id === active ? "page" : undefined}>{page.label}</Link>}</li>)}</ul>
      <Link className="accountant-nav__account" href="/account/security">Account &amp; sign-in</Link>
    </nav>
    <main className="accountant-main">{children}</main>
  </div>;
}
