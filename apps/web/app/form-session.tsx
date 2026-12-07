"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { useSupportAuthority } from "./support-context";

/**
 * FX-06 / UX-02: unfinished forms survive navigation inside the app.
 *
 * A form registers with a scoped identity (form kind + location + optional day) and an allowlist of field names. Its
 * typed values are kept in this tab's memory while the app session lives, so switching module, day or location and
 * coming back restores them; a server read refresh never overwrites them (forms keep their own values). Files are never
 * kept (a chosen photo must be chosen again); blob previews are never stored. A successful save resets the form, which
 * clears the kept values. Nothing here is posted, and nothing is written to browser storage: until FX-07's server
 * drafts acknowledge a save, the app says "kept in this app session", never that a reload will bring it back.
 *
 * Leaving: links inside the app, the location Apply button and the business switch ask first when a form has unsaved
 * typing that would be lost (Stay / Keep and leave / Discard and leave). Modified clicks and new-tab links are left
 * alone. Browser Back is not blocked: the values are already kept before any transition. While typing is unsaved, a
 * reload or tab close also gets the browser's own warning (a secondary safeguard only).
 */

export type FieldValues = Readonly<Record<string, string | boolean>>;
interface Entry { values: FieldValues; dirty: boolean; updatedAt: number; persisted: boolean; label: string; mounted: boolean }
const kept = new Map<string, Entry>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

export function formScopeKey(kind: string, scope: { readonly locationId: string; readonly date?: string | undefined }): string {
  return [kind, scope.locationId || "none", scope.date ?? ""].join("|");
}

/**
 * Forms with typing that is not acknowledged by a server draft. `onScreenOnly`: a move inside the app keeps everything,
 * so it only needs to mention what is on screen; a full page load loses all of it, including entries kept for another
 * location or day.
 */
export function unsavedForms(options?: { readonly onScreenOnly?: boolean }): readonly { readonly key: string; readonly label: string }[] {
  return [...kept.entries()].filter(([, entry]) => entry.dirty && !entry.persisted && (options?.onScreenOnly !== true || entry.mounted))
    .map(([key, entry]) => ({ key, label: entry.label }));
}
export function discardAllUnsaved(options?: { readonly onScreenOnly?: boolean }): void {
  for (const [key, entry] of kept) if (entry.dirty && !entry.persisted && (options?.onScreenOnly !== true || entry.mounted)) kept.delete(key);
  notify();
}

/** For tests and the recovery panel: what is kept for a scope. */
export function keptValues(key: string): FieldValues | undefined { return kept.get(key)?.values; }

const fieldTypesNeverKept = new Set(["file", "password", "hidden", "submit", "button", "reset", "image"]);

/** Read the allowlisted named fields of a form (no files, passwords or hidden values). */
export function readFields(form: HTMLFormElement, allow: readonly string[] | "named"): FieldValues {
  const values: Record<string, string | boolean> = {};
  for (const element of Array.from(form.elements)) {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) continue;
    if (element.name === "" || (allow !== "named" && !allow.includes(element.name))) continue;
    if (element instanceof HTMLInputElement) {
      if (fieldTypesNeverKept.has(element.type)) continue;
      if (element.type === "checkbox") { values[element.name] = element.checked; continue; }
      if (element.type === "radio") { if (element.checked) values[element.name] = element.value; continue; }
    }
    values[element.name] = element.value;
  }
  return values;
}

/** Put kept values back so both plain and React-controlled inputs see them (native setter + input/change events). */
export function writeFields(form: HTMLFormElement, values: FieldValues): void {
  for (const element of Array.from(form.elements)) {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) continue;
    if (!(element.name in values)) continue;
    const value = values[element.name];
    if (element instanceof HTMLInputElement && fieldTypesNeverKept.has(element.type)) continue;
    if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) {
      const checked = element.type === "checkbox" ? value === true : value === element.value;
      if (element.checked !== checked) element.click();
      continue;
    }
    if (typeof value !== "string" || element.value === value) continue;
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

/**
 * A form in a sheet closes on a confirmed save instead of resetting. Call this after the save is CONFIRMED to forget
 * what was kept for it, here and online, so the next sheet opens empty. Never call it before or on failure.
 */
export function forgetKept(kind: string, scope: { readonly locationId: string; readonly date?: string | undefined }, online = true): void {
  kept.delete(formScopeKey(kind, scope));
  if (online && scope.locationId !== "") void fetch(draftUrl(kind, scope), { method: "DELETE", cache: "no-store", headers: { "x-bm-request-id": globalThis.crypto.randomUUID() } }).catch(() => undefined);
  notify();
}

/**
 * FX-07: with `persist`, typing is also saved as an online draft (owner-only, 24 h) once the person pauses. "Draft saved"
 * appears only after the server acknowledged it; a draft changed in another tab or device is never overwritten.
 */
export type DraftStatus = "none" | "saving" | "saved" | "conflict" | "error";
export type FormSessionState = { readonly restored: boolean; readonly dirty: boolean; readonly draft?: DraftStatus; readonly savedAt?: string | undefined; readonly restoredFrom?: "memory" | "server" | undefined };

const draftUrl = (kind: string, scope: { readonly locationId: string; readonly date?: string | undefined }) =>
  `/api/v1/me/form-drafts?${new URLSearchParams({ location: scope.locationId, kind, scope: scope.date ?? "" }).toString()}`;
async function draftRequest(method: "GET" | "PUT" | "DELETE", url: string, body?: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await fetch(url, { method, cache: "no-store", headers: { "content-type": "application/json; charset=utf-8", "x-bm-request-id": globalThis.crypto.randomUUID() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, payload: await response.json().catch(() => ({})) as Record<string, unknown> };
}

/**
 * Register a form. `kind` names the form ("operations.safe-drop"); `scope` is the exact location (and day) it belongs
 * to, so two locations never share kept values; `fields` is the allowlist, or "named" for every named field of a form
 * whose typing is only kept in this app session (never drafted online); `label` is how the leave dialog names it.
 */
export function useFormSession(form: RefObject<HTMLFormElement | null>, options: {
  readonly kind: string; readonly scope: { readonly locationId: string; readonly date?: string | undefined }; readonly fields: readonly string[] | "named"; readonly label: string;
  readonly persist?: boolean;
  /** Keep nothing (a support session: typing never outlives its screen, D-UX-31). */
  readonly off?: boolean;
}): FormSessionState & { readonly discard: () => void } {
  const off = options.off === true;
  const key = formScopeKey(options.kind, options.scope);
  const [state, setState] = useState<FormSessionState>({ restored: false, dirty: false });
  const fields = useRef(options.fields), label = useRef(options.label);
  // "named" (every named field) is for keeping typing in this tab only; an online draft always needs an explicit allowlist.
  const persist = options.persist === true && options.fields !== "named" && options.scope.locationId !== "";
  const url = draftUrl(options.kind, options.scope);
  const revision = useRef(0), timer = useRef<number | undefined>(undefined), restoring = useRef(false), stopped = useRef(false);
  useEffect(() => { fields.current = options.fields; label.current = options.label; });
  useEffect(() => {
    const element = form.current;
    if (element === null || off) return;
    let live = true;
    revision.current = 0; stopped.current = false;
    const previous = kept.get(key);
    let second: number | undefined, touched = false;
    if (previous !== undefined) previous.mounted = true;
    if (previous !== undefined && previous.dirty) {
      writeFields(element, previous.values);
      // A restored choice can reveal more fields (a payout's purpose shows vendor or payroll fields): fill those too.
      second = window.setTimeout(() => { writeFields(element, previous.values); }, 60);
      queueMicrotask(() => setState({ restored: true, dirty: true, restoredFrom: "memory" }));
    }
    const save = async () => {
      if (!persist || stopped.current || !live) return;
      const entry = kept.get(key);
      if (entry === undefined || !entry.dirty) return;
      setState(current => ({ ...current, draft: "saving" }));
      try {
        const result = await draftRequest("PUT", "/api/v1/me/form-drafts", { location_id: options.scope.locationId, kind: options.kind, scope: options.scope.date ?? "", data: entry.values, expected_revision: revision.current });
        if (!live) return;
        if (result.status === 200) {
          revision.current = Number(result.payload.revision);
          const latest = kept.get(key);
          // Acknowledged only if nothing was typed meanwhile; otherwise the next pause saves again.
          if (latest !== undefined && latest.values === entry.values) latest.persisted = true;
          setState(current => ({ ...current, draft: "saved", savedAt: String(result.payload.saved_at) }));
          notify();
        } else if (result.status === 409) {
          stopped.current = true;
          setState(current => ({ ...current, draft: "conflict" }));
        } else setState(current => ({ ...current, draft: "error" }));
      } catch { if (live) setState(current => ({ ...current, draft: "error" })); }
    };
    const capture = () => {
      if (restoring.current) return;
      touched = true;
      const values = readFields(element, fields.current);
      kept.set(key, { values, dirty: true, updatedAt: Date.now(), persisted: false, label: label.current, mounted: true });
      // After the event has finished dispatching: this listener sits below React's root, so a re-render here would reset a
      // controlled input to its old state before React's own onChange reads the new value (the first keystroke was lost).
      window.setTimeout(() => { if (live) setState(current => current.dirty ? current : { ...current, dirty: true }); }, 0);
      notify();
      if (persist && !stopped.current) { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => { void save(); }, 1200); }
    };
    // Nothing in memory: bring back the online draft, if any (it rechecks the person's current authority).
    if (persist && (previous === undefined || !previous.dirty)) {
      void draftRequest("GET", url).then((result) => {
        if (!live || result.status !== 200) return;
        const draft = (result.payload.draft ?? null) as { revision?: number; data?: FieldValues; saved_at?: string } | null;
        // Typing or a reset since the page opened wins over an older draft that arrives late.
        if (draft === null || draft.data === undefined || touched || kept.get(key)?.dirty === true) return;
        revision.current = Number(draft.revision ?? 0);
        restoring.current = true;
        writeFields(element, draft.data);
        second = window.setTimeout(() => { second = undefined; writeFields(element, draft.data ?? {}); restoring.current = false; }, 60);
        kept.set(key, { values: draft.data, dirty: true, updatedAt: Date.now(), persisted: true, label: label.current, mounted: true });
        setState({ restored: true, dirty: true, draft: "saved", savedAt: draft.saved_at, restoredFrom: "server" });
        notify();
      }, () => undefined);
    }
    // A successful save resets the form; a reset clears what was kept, here and online.
    // A reset (successful save or Discard) also cancels a pending second restore write, so old values never come back.
    const cleared = () => {
      touched = true; window.clearTimeout(second); second = undefined; restoring.current = false;
      kept.delete(key); window.clearTimeout(timer.current);
      if (persist && revision.current > 0) void draftRequest("DELETE", url).catch(() => undefined);
      revision.current = 0;
      setState({ restored: false, dirty: false }); notify();
    };
    element.addEventListener("input", capture);
    element.addEventListener("change", capture);
    element.addEventListener("reset", cleared);
    return () => { live = false; window.clearTimeout(timer.current); const entry = kept.get(key); if (entry !== undefined) entry.mounted = false; window.clearTimeout(second); element.removeEventListener("input", capture); element.removeEventListener("change", capture); element.removeEventListener("reset", cleared); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the scope is in `key`; options are read through refs
  }, [form, key, persist, url, off]);
  // Discarding removes only unsent typing; it never cancels anything already saved.
  const discard = () => { form.current?.reset(); kept.delete(key); setState({ restored: false, dirty: false }); notify(); };
  return { ...state, discard };
}

/** "Your unsent entry is back" note for a restored form, with Discard. */
/**
 * `onDiscard`: a controlled form (values in React state) clears its own state too, since resetting the form element does
 * not change React state. `discardable={false}`: no button (a dialog whose Cancel already discards).
 */
export function KeptNotice({ session, onDiscard, discardable = true }: { readonly session: FormSessionState & { readonly discard: () => void }; readonly onDiscard?: () => void; readonly discardable?: boolean }) {
  const time = session.savedAt === undefined ? "" : new Date(session.savedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const discard = discardable ? <button type="button" className="text-link" onClick={() => { session.discard(); onDiscard?.(); }}>Discard it</button> : null;
  if (session.draft === "conflict") return <p className="kept-notice" role="alert">This draft was changed in another tab or on another device, so it is no longer saved from here. Reload to see the latest draft.</p>;
  if (session.restoredFrom === "server") return <p className="kept-notice" role="status">Your draft from {time} is back. It is not posted until you save it. {discard}</p>;
  if (session.draft === "saved" && session.dirty) return <p className="kept-notice kept-notice--quiet" role="status">Draft saved {time} (not posted). {discard}</p>;
  if (session.draft === "error") return <p className="kept-notice" role="status">The draft could not be saved online; it is kept in this app session only. {discard}</p>;
  if (!session.restored) return null;
  return <p className="kept-notice" role="status">Your unsent entry was kept while you were away (in this app session only; it is not saved). {discard}</p>;
}

// ----- Leaving with unsaved typing -----

export type LeaveChoice = "stay" | "keep" | "discard";
/** canKeep: the move stays inside this page's app session (memory survives). A full page load cannot keep typing. */
type AskLeave = (destination: string, options?: { readonly canKeep?: boolean }) => Promise<LeaveChoice>;
const LeaveContext = createContext<AskLeave | null>(null);
let askLeaveGlobal: AskLeave | null = null;

/** Ask before leaving when typing would be lost. Resolves "keep" immediately when nothing is unsaved. */
export async function confirmLeave(destination: string, options?: { readonly canKeep?: boolean }): Promise<LeaveChoice> {
  if (unsavedForms({ onScreenOnly: options?.canKeep === true }).length === 0 || askLeaveGlobal === null) return "keep";
  return askLeaveGlobal(destination, options);
}
export function useLeaveGuard(): AskLeave { return useContext(LeaveContext) ?? confirmLeave; }

function sameAppLink(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement) || anchor.target === "_blank" || anchor.hasAttribute("download")) return null;
  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin || url.pathname.startsWith("/api/")) return null;
  // Same page, only the hash: nothing is left.
  if (url.pathname === window.location.pathname && url.search === window.location.search) return null;
  // Daily module/day tabs and other in-page navigation handle their own transitions and keep values in memory.
  if (anchor.closest("[data-keeps-forms]") !== null) return null;
  return anchor;
}

export function LeaveGuardProvider({ children }: { readonly children: ReactNode }) {
  const [pending, setPending] = useState<{ readonly destination: string; readonly forms: readonly string[]; readonly canKeep: boolean } | null>(null);
  const resolver = useRef<((choice: LeaveChoice) => void) | null>(null), open = useRef<Promise<LeaveChoice> | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId(), bodyId = useId();
  const ask = useCallback<AskLeave>((destination, options) => {
    // One decision at a time: repeated clicks join the open question instead of replacing it.
    if (open.current !== null) return open.current;
    const promise = new Promise<LeaveChoice>((resolve) => {
      resolver.current = resolve;
      setPending({ destination, forms: unsavedForms({ onScreenOnly: options?.canKeep === true }).map(form => form.label), canKeep: options?.canKeep === true });
    });
    open.current = promise;
    void promise.finally(() => { open.current = null; });
    return promise;
  }, []);
  useEffect(() => { askLeaveGlobal = ask; return () => { if (askLeaveGlobal === ask) askLeaveGlobal = null; }; }, [ask]);
  useEffect(() => { const element = dialog.current; if (pending !== null && element !== null && !element.open) element.showModal(); }, [pending]);
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const anchor = sameAppLink(event);
      if (anchor === null || unsavedForms().length === 0) return;
      event.preventDefault();
      // Menu links load a new page, so typing cannot be kept across them: Stay or Discard.
      void ask(anchor.href, { canKeep: false }).then((choice) => {
        if (choice === "stay") return;
        if (choice === "discard") discardAllUnsaved();
        window.location.assign(anchor.href);
      });
    };
    const onUnload = (event: BeforeUnloadEvent) => { if (unsavedForms().length > 0) event.preventDefault(); };
    document.addEventListener("click", onClick, true);
    window.addEventListener("beforeunload", onUnload);
    return () => { document.removeEventListener("click", onClick, true); window.removeEventListener("beforeunload", onUnload); };
  }, [ask]);
  function finish(choice: LeaveChoice) {
    dialog.current?.close();
    setPending(null);
    const resolve = resolver.current; resolver.current = null;
    resolve?.(choice);
  }
  return <LeaveContext.Provider value={ask}>
    {children}
    <dialog ref={dialog} className="confirm-dialog" aria-labelledby={titleId} aria-describedby={bodyId} onCancel={(event) => { event.preventDefault(); finish("stay"); }}>
      {pending ? <div className="confirm-dialog__body">
        <h2 id={titleId}>You have an unsent entry</h2>
        <p id={bodyId}>{pending.forms.length > 0 ? `${pending.forms.join(", ")} ${pending.forms.length === 1 ? "has" : "have"} typing that is not saved.` : "Some typing is not saved."} {pending.canKeep
          ? "Keeping it holds it in this app session only, so you can come back to it; it is not saved, and a reload or closed tab loses it."
          : "Leaving this page loses it. Stay to finish and save it."}</p>
        <div className="confirm-dialog__actions">
          <button type="button" className="module-button" autoFocus onClick={() => finish("stay")}>Stay</button>
          {pending.canKeep ? <button type="button" className="module-button module-button--secondary" onClick={() => finish("keep")}>Keep it and leave</button> : null}
          <button type="button" className="module-button module-button--danger" onClick={() => finish("discard")}>Discard and leave</button>
        </div>
      </div> : null}
    </dialog>
  </LeaveContext.Provider>;
}

/**
 * FX-06: keep a form's unsent typing in this app session (every named field), for a form whose location is in its
 * module's API path (`/api/v1/locations/<id>/...`). `record` separates one record's form from another's. Returns the
 * session plus `cancel` (the person discards on purpose) and `saved` (forget after a CONFIRMED save).
 */
export function useKeptForm(form: RefObject<HTMLFormElement | null>, options: { readonly kind: string; readonly path: string; readonly date?: string | undefined; readonly record?: string | undefined; readonly label: string }) {
  const locationId = /\/api\/v1\/locations\/([0-9a-f-]{36})(?:\/|$)/iu.exec(options.path)?.[1] ?? "";
  const kind = `${options.kind}:${options.record ?? "new"}`, scope = { locationId, date: options.date };
  // A support session keeps nothing: the person acts for the business only on this screen.
  const support = useSupportAuthority() !== undefined;
  const session = useFormSession(form, { kind, scope, fields: "named", label: options.label, off: support });
  return { session, cancel: () => forgetKept(kind, scope, false), saved: () => forgetKept(kind, scope, false) };
}

/**
 * FX-06: a drop-in `<form>` for setup and other uncontrolled forms (named fields, values read with FormData). Unsent typing
 * is kept in this app session and the leave guard asks before it is lost. When a save completes after this form's own
 * submit (the shared send path announces every confirmed save), what was kept is forgotten, so a form that re-mounts
 * with fresh server values never gets old typing back. A failed save keeps it. Never drafted online.
 */
export function KeptForm({ kind, locationId, record, label, children, ...form }: Omit<React.ComponentProps<"form">, "ref"> & {
  readonly kind: string; readonly locationId: string; readonly record?: string | undefined; readonly label: string;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const kept = useKeptForm(ref, { kind, path: `/api/v1/locations/${locationId}`, record, label });
  const submitted = useRef(false);
  const { saved } = kept;
  useEffect(() => {
    const confirmed = () => { if (submitted.current) { submitted.current = false; saved(); } };
    window.addEventListener("bm:saved-change", confirmed);
    return () => window.removeEventListener("bm:saved-change", confirmed);
  }, [saved]);
  const onSubmit = form.onSubmit;
  return <form {...form} ref={ref} onSubmit={(event) => { submitted.current = true; onSubmit?.(event); }}>
    <KeptNotice session={kept.session} />
    {children}
  </form>;
}
