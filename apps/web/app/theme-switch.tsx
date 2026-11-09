"use client";

import { useEffect, useState } from "react";

const key = "bm.theme";

function deviceDark(): boolean {
  try { return window.matchMedia("(prefers-color-scheme: dark)").matches; } catch { return false; }
}

/**
 * Light / dark toggle in the top bar (sun and moon). Until the person chooses, the page follows the
 * device setting; the choice is kept on this device.
 */
export function ThemeToggle() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const handle = window.setTimeout(() => {
      let saved: string | null = null;
      try { saved = window.localStorage.getItem(key); } catch { /* the device default applies */ }
      setDark(saved === "dark" || (saved !== "light" && deviceDark()));
    }, 0);
    return () => window.clearTimeout(handle);
  }, []);
  function toggle() {
    const next = !dark;
    setDark(next);
    document.documentElement.setAttribute("data-theme", next ? "dark" : "light");
    try { window.localStorage.setItem(key, next ? "dark" : "light"); } catch { /* not saved */ }
  }
  return (
    <button type="button" className="theme-toggle" role="switch" aria-checked={dark} aria-label="Dark mode" title={dark ? "Switch to light" : "Switch to dark"} onClick={toggle}>
      <span className="theme-toggle__icon theme-toggle__icon--sun" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      </span>
      <span className="theme-toggle__icon theme-toggle__icon--moon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        </svg>
      </span>
      <span className="theme-toggle__knob" aria-hidden="true" />
    </button>
  );
}
