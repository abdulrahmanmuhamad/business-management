import { OutlineIcon } from "@bm/ui";
import type { ReactNode } from "react";

/** Two-column frame for sign-in, enrollment and the pages shown before a workspace is assigned. */
export function AuthFrame({ children }: { readonly children: ReactNode }) {
  return (
    <div className="auth-frame">
      <aside className="auth-frame__hero" aria-hidden="true">
        <span className="auth-frame__brand"><span className="sidebar__brand-mark"><OutlineIcon name="brand" /></span>Business Management</span>
        <p className="auth-frame__title">Every location. Connected.</p>
        <p>Schedules, daily cash, reports and pay for your stations and restaurants, in one place.</p>
      </aside>
      <div className="auth-frame__form">
        <div>
          <span className="auth-frame__brand auth-frame__brand--form"><span className="sidebar__brand-mark" aria-hidden="true"><OutlineIcon name="brand" /></span>Business Management</span>
          {children}
        </div>
      </div>
    </div>
  );
}
