"use client";

import { useEffect, useState } from "react";

/** The phone's Menu button (canvas "Phone"): opens and closes the accountant menu. */
export function AccountantMenuButton() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    document.getElementById("acct-nav")?.toggleAttribute("data-open", open);
  }, [open]);
  return <button type="button" className="acct-menu-button" aria-label="Menu" aria-expanded={open} aria-controls="acct-nav" onClick={() => setOpen(v => !v)}>
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 5h14M3 10h14M3 15h14" /></svg>
  </button>;
}
