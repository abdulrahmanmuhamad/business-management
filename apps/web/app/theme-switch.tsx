"use client";

import { useEffect, useState } from "react";

type Theme = "auto" | "light" | "dark";
const key = "bm.theme";

function apply(theme: Theme): void {
  if (theme === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", theme);
}

/** Appearance: follows the device unless the person picks Light or Dark. Kept on this device only. */
export function ThemeSwitch() {
  const [theme, setTheme] = useState<Theme>("auto");
  useEffect(() => {
    const handle = window.setTimeout(() => {
      try {
        const saved = window.localStorage.getItem(key);
        if (saved === "light" || saved === "dark") setTheme(saved);
      } catch { /* the device default applies */ }
    }, 0);
    return () => window.clearTimeout(handle);
  }, []);
  function choose(value: string) {
    const next: Theme = value === "light" || value === "dark" ? value : "auto";
    setTheme(next); apply(next);
    try { if (next === "auto") window.localStorage.removeItem(key); else window.localStorage.setItem(key, next); } catch { /* not saved */ }
  }
  return (
    <label className="theme-switch">
      <span>Appearance</span>
      <select value={theme} onChange={(event) => choose(event.target.value)}>
        <option value="auto">Match this device</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}
