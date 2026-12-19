"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";

/** A modal pop-up (native <dialog>), closed with its ✕ button or Escape. */
/** `panel`: "screen" fills a phone's screen and is a side panel on a computer (Daily transactions, owner 19 Dec 2026). */
/** `panel`: true is a side panel on a computer, a bottom sheet on a phone (Hours and Pay, owner 19 Dec 2026). */
export function ModalDialog({ title, sub, onClose, children, wide = false, panel = false }: { readonly title: string; readonly sub?: string; readonly onClose: () => void; readonly children: ReactNode; readonly wide?: boolean; readonly panel?: boolean | "screen" }) {
  const ref = useRef<HTMLDialogElement>(null), heading = useId();
  // Closing gives the focus back to what opened it.
  useEffect(() => {
    const from = document.activeElement, dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true }); };
  }, []);
  return <dialog ref={ref} className={`fuel-ledger__dialog pnc-dialog${wide ? " fuel-ledger__dialog--wide" : ""}${panel === "screen" ? " tx-panel" : panel ? " hp-drawer" : ""}`} aria-labelledby={heading} onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="fuel-ledger__dialog-head">
      <div><h2 id={heading}>{title}</h2>{sub && <p className="field-note">{sub}</p>}</div>
      <button type="button" className="module-button module-button--secondary fuel-ledger__close" aria-label="Close" onClick={onClose}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" /></svg>
      </button>
    </div>
    {children}
  </dialog>;
}
