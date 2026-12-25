"use client";

import { OutlineIcon } from "@bm/ui";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { pageTitle, workspaceLabel } from "../lib/page-titles";
import type { ShellRole } from "../lib/ui-shell";

interface Visit { readonly path: string; readonly href: string; readonly title: string; readonly scroll: number }
const trailKey = "bm.trail", restoreKey = "bm.trail.restore";

function readTrail(scope: string): Visit[] {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(trailKey) ?? "null") as { scope?: string; visits?: Visit[] } | null;
    return saved?.scope === scope && Array.isArray(saved.visits) ? saved.visits : [];
  } catch { return []; }
}
function writeTrail(scope: string, visits: readonly Visit[]) {
  try { window.sessionStorage.setItem(trailKey, JSON.stringify({ scope, visits: visits.slice(-12) })); } catch { /* the parent page is used instead */ }
}

/**
 * The named Back link and breadcrumb above every page heading. Back returns to the page the person came from
 * with its location, date and filters (they are part of that page's address) and its scroll position; a page
 * opened directly goes back to the workspace home. The trail is kept for this browser tab and this account only.
 */
export function PageReturn({ role, homeHref, scope }: { readonly role: ShellRole; readonly homeHref: string; readonly scope: string }) {
  const pathname = usePathname(), search = useSearchParams().toString();
  const [previous, setPrevious] = useState<Visit | null>(null);
  const title = pageTitle(pathname, search, role);
  const root = pathname === "/";

  useEffect(() => {
    const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
    // Messages moves between its own chats with its own Back link: the trail keeps it as one page.
    const identity = pathname === "/messages" ? pathname : `${pathname}?${new URLSearchParams(search).get("module") ?? ""}:${new URLSearchParams(search).get("view") ?? ""}:${new URLSearchParams(search).get("screen") ?? ""}`;
    let visits = readTrail(scope);
    const last = visits.at(-1), before = visits.at(-2);
    if (root) visits = [{ path: identity, href: here(), title, scroll: 0 }];
    else if (last?.path === identity) visits = [...visits.slice(0, -1), { ...last, href: here(), title }];
    else if (before?.path === identity) visits = [...visits.slice(0, -2), { ...before, href: here(), title }];
    else visits = [...visits.filter((visit) => visit.path !== identity), { path: identity, href: here(), title, scroll: 0 }];
    writeTrail(scope, visits);
    const handle = window.setTimeout(() => setPrevious(visits.at(-2) ?? null), 0);
    try {
      const restore = JSON.parse(window.sessionStorage.getItem(restoreKey) ?? "null") as { path?: string; scroll?: number } | null;
      if (restore?.path === identity && typeof restore.scroll === "number") {
        const top = restore.scroll;
        window.requestAnimationFrame(() => window.scrollTo(0, top));
      }
      window.sessionStorage.removeItem(restoreKey);
    } catch { /* scroll stays at the top */ }
    // Remember the address (filters, date) and scroll position this page is left with.
    const remember = () => {
      const current = readTrail(scope), top = current.at(-1);
      if (top?.path === identity) writeTrail(scope, [...current.slice(0, -1), { ...top, href: here(), scroll: Math.round(window.scrollY) }]);
    };
    window.addEventListener("pagehide", remember);
    document.addEventListener("click", remember, true);
    return () => { window.clearTimeout(handle); window.removeEventListener("pagehide", remember); document.removeEventListener("click", remember, true); };
  }, [pathname, search, scope, title, root]);

  const target = root ? null : previous ?? { path: "/", href: homeHref, title: pageTitle("/", "", role), scroll: 0 };
  return (
    <nav className="return-navigation" aria-label="Page return navigation">
      {target === null
        ? <span className="back-link back-link--root"><OutlineIcon name="home" /><span>Workspace home</span></span>
        : <a className="back-link" href={target.href} onClick={() => {
            try { window.sessionStorage.setItem(restoreKey, JSON.stringify({ path: target.path, scroll: target.scroll })); } catch { /* no scroll restore */ }
          }}><OutlineIcon name="back" /><span>Back to {target.title}</span></a>}
      <span className="breadcrumb">{root ? workspaceLabel(role) : <a href={homeHref}>{workspaceLabel(role)}</a>}<span aria-hidden="true"> / </span>{title}</span>
    </nav>
  );
}
