"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";

type Tone = "success" | "error" | "info";
interface ToastItem { readonly id: number; readonly tone: Tone; readonly message: string }
interface Toasts { readonly success: (message: string) => void; readonly error: (message: string) => void; readonly info: (message: string) => void }

const ToastContext = createContext<Toasts | null>(null);

/** Short messages that confirm something happened. They clear themselves and can be dismissed. */
export function useToast(): Toasts {
  const toasts = useContext(ToastContext);
  if (toasts === null) throw new Error("ToastProvider is missing.");
  return toasts;
}

export function ToastProvider({ children }: { readonly children: ReactNode }) {
  const [items, setItems] = useState<readonly ToastItem[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((current) => current.filter((item) => item.id !== id)), []);
  const show = useCallback((tone: Tone, message: string) => {
    const id = next.current++;
    setItems((current) => [...current.slice(-3), { id, tone, message }]);
    window.setTimeout(() => dismiss(id), tone === "error" ? 9000 : 5000);
  }, [dismiss]);
  const toasts = useMemo<Toasts>(() => ({ success: (m) => show("success", m), error: (m) => show("error", m), info: (m) => show("info", m) }), [show]);
  return (
    <ToastContext.Provider value={toasts}>
      {children}
      <div className="toast-region" aria-live="polite" aria-atomic="false">
        {items.map((item) => (
          <div key={item.id} className={`toast toast--${item.tone}`} role={item.tone === "error" ? "alert" : "status"}>
            <span>{item.message}</span>
            <button type="button" className="toast__close" aria-label="Dismiss message" onClick={() => dismiss(item.id)}>×</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
