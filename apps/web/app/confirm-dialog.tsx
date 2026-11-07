"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";

export interface ConfirmOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** Danger styles the confirm button for things that cancel or reverse records. */
  readonly tone?: "danger" | "normal";
  /** Ask for a reason in the dialog (replaces a browser prompt). */
  readonly reason?: { readonly label: string; readonly required?: boolean };
}
export interface ConfirmResult { readonly confirmed: boolean; readonly reason: string }
type Ask = (options: ConfirmOptions) => Promise<ConfirmResult>;

const ConfirmContext = createContext<Ask | null>(null);

/** Asks the person to confirm in a proper dialog. Resolves { confirmed: false } on Cancel or Escape. */
export function useConfirm(): Ask {
  const ask = useContext(ConfirmContext);
  if (ask === null) throw new Error("ConfirmProvider is missing.");
  return ask;
}

interface Pending { readonly options: ConfirmOptions; readonly resolve: (result: ConfirmResult) => void }

export function ConfirmProvider({ children }: { readonly children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [reason, setReason] = useState(""), [problem, setProblem] = useState("");
  const dialog = useRef<HTMLDialogElement>(null), reasonField = useRef<HTMLTextAreaElement>(null);
  const titleId = useId(), messageId = useId(), problemId = useId();

  const ask = useCallback<Ask>((options) => new Promise<ConfirmResult>((resolve) => {
    setReason(""); setProblem(""); setPending({ options, resolve });
  }), []);

  useEffect(() => {
    const element = dialog.current;
    if (pending !== null && element !== null && !element.open) element.showModal();
  }, [pending]);

  function finish(confirmed: boolean) {
    if (pending === null) return;
    if (confirmed && pending.options.reason?.required && reason.trim() === "") {
      setProblem(`Enter ${pending.options.reason.label.toLowerCase()}.`); reasonField.current?.focus(); return;
    }
    const { resolve } = pending;
    dialog.current?.close();
    setPending(null);
    resolve({ confirmed, reason: reason.trim() });
  }

  const options = pending?.options;
  return (
    <ConfirmContext.Provider value={ask}>
      {children}
      <dialog ref={dialog} className="confirm-dialog" aria-labelledby={titleId} aria-describedby={messageId}
        onCancel={(event) => { event.preventDefault(); finish(false); }}>
        {options ? (
          <div className="confirm-dialog__body">
            <h2 id={titleId}>{options.title}</h2>
            <p id={messageId}>{options.message}</p>
            {options.reason ? (
              <label className="form-field"><span>{options.reason.label}</span>
                <textarea ref={reasonField} value={reason} aria-invalid={problem ? true : undefined} aria-describedby={problem ? problemId : undefined}
                  onChange={(event) => { setReason(event.target.value); setProblem(""); }} />
                {problem ? <span id={problemId} className="field-error" role="alert">{problem}</span> : null}
              </label>
            ) : null}
            <div className="confirm-dialog__actions">
              <button type="button" className="module-button module-button--secondary" onClick={() => finish(false)}>{options.cancelLabel ?? "Keep it"}</button>
              <button type="button" className={`module-button${options.tone === "danger" ? " module-button--danger" : ""}`} onClick={() => finish(true)}>{options.confirmLabel ?? "Confirm"}</button>
            </div>
          </div>
        ) : null}
      </dialog>
    </ConfirmContext.Provider>
  );
}
