"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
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
/** Bumped whenever a scope's typing is forgotten (Discard, Cancel, confirmed save): pending restores of an older generation never write. */
const generations = new Map<string, number>();
const bump = (key: string) => { generations.set(key, (generations.get(key) ?? 0) + 1); };
const generationOf = (key: string) => generations.get(key) ?? 0;
const listeners = new Set<() => void>();

/**
 * The kept-form submission now in progress (set by a kept form's submit, read by the shared send path when a save starts).
 * A pointer press or key press outside a dialog ends it, so a later unrelated save is never attributed to this form; a
 * confirmation dialog opened by the submit keeps it.
 */
let activeSubmission: object | null = null;
export function currentSubmission(): object | null { return activeSubmission; }
if (typeof document !== "undefined") {
  const end = (event: Event) => { if (event.target instanceof Element && event.target.closest("dialog") !== null) return; activeSubmission = null; };
  document.addEventListener("pointerdown", end, true);
  document.addEventListener("keydown", end, true);
}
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
  for (const [key, entry] of kept) if (entry.dirty && !entry.persisted && (options?.onScreenOnly !== true || entry.mounted)) { kept.delete(key); bump(key); }
  notify();
}

/** For tests and the recovery panel: what is kept for a scope. */
export function keptValues(key: string): FieldValues | undefined { return kept.get(key)?.values; }

const fieldTypesNeverKept = new Set(["file", "password", "hidden", "submit", "button", "reset", "image"]);

/** Checkboxes that share a name (a group of choices) are kept one by one, by name and value. */
const fieldKey = (element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) =>
  element instanceof HTMLInputElement && element.type === "checkbox" && element.value !== "on" ? `${element.name}=${element.value}` : element.name;

/** Read the allowlisted named fields of a form (no files, passwords or hidden values). */
export function readFields(form: HTMLFormElement, allow: readonly string[] | "named"): FieldValues {
  const values: Record<string, string | boolean> = {};
  for (const element of Array.from(form.elements)) {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) continue;
    if (element.name === "" || (allow !== "named" && !allow.includes(element.name))) continue;
    if (element instanceof HTMLInputElement) {
      if (fieldTypesNeverKept.has(element.type)) continue;
      if (element.type === "checkbox") { values[fieldKey(element)] = element.checked; continue; }
      if (element.type === "radio") { if (element.checked) values[element.name] = element.value; continue; }
    }
    values[element.name] = element.value;
  }
  return values;
}

/** Native date/time controls normalize their default text even before anyone types. */
function defaultFieldValue(element: HTMLInputElement | HTMLTextAreaElement): string {
  if (element instanceof HTMLTextAreaElement) return element.defaultValue;
  const baseline = element.cloneNode(false) as HTMLInputElement;
  baseline.value = element.defaultValue;
  return baseline.value;
}

/** Whether a named text field already differs from what the page rendered (typed before listening started). */
function typedBeforeListening(form: HTMLFormElement, allow: readonly string[] | "named"): boolean {
  return Array.from(form.elements).some((element) => {
    // Text only: a select's or checkbox's default can lag a value the page itself chose, which is not typing.
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return false;
    if (element.name === "" || (allow !== "named" && !allow.includes(element.name))) return false;
    if (element instanceof HTMLInputElement && (fieldTypesNeverKept.has(element.type) || element.type === "checkbox" || element.type === "radio")) return false;
    return element.value !== defaultFieldValue(element);
  });
}

/** Put kept values back so both plain and React-controlled inputs see them (native setter + input/change events). */
export function writeFields(form: HTMLFormElement, values: FieldValues, force = false): void {
  for (const element of Array.from(form.elements)) {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) continue;
    if (!(fieldKey(element) in values)) continue;
    // A disabled control is the page's own value (nobody could type into it) and ignores events: it is left alone.
    if (element.disabled) continue;
    const value = values[fieldKey(element)];
    if (element instanceof HTMLInputElement && fieldTypesNeverKept.has(element.type)) continue;
    if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) {
      const checked = element.type === "checkbox" ? value === true : value === element.value;
      // `force` (Discard after a form reset): the page may still hold the old state although the box already shows the
      // right value, so the change is replayed through a real click.
      if (force && element.checked === checked && (element.type === "checkbox" || checked)) { element.checked = !checked; element.click(); continue; }
      if (element.checked !== checked) element.click();
      continue;
    }
    if (typeof value !== "string" || (!force && element.value === value)) continue;
    // A select can only show one of its options: a value whose option is not there (yet) is skipped, never blanked. On
    // Discard (`force`) the page may offer that option only while it is the current choice (a time zone list built around
    // the current zone): the choice is then made through a stand-in option, so the page takes it and renders its own.
    if (element instanceof HTMLSelectElement && !Array.from(element.options).some((option) => option.value === value)) {
      if (!force || value === "") continue;
      const standIn = new Option(value, value);
      element.add(standIn);
      element.value = value;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      // Once the page has rendered its own option for that choice, the stand-in goes.
      const tidy = (tries: number) => window.setTimeout(() => {
        if (standIn.parentElement === null) return;
        if (Array.from(element.options).filter((option) => option.value === value).length > 1) { standIn.remove(); element.value = value; } else if (tries > 0) tidy(tries - 1);
      }, 20);
      tidy(25);
      continue;
    }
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
  const key = formScopeKey(kind, scope);
  kept.delete(key); bump(key);
  if (online && scope.locationId !== "") {
    const url = draftUrl(kind, scope);
    // In order behind any pending write; when this tab never learned a revision, the draft of this scope is removed as a whole.
    void inDraftOrder(url, async () => {
      const revision = draftRevisions.get(url);
      draftRevisions.delete(url);
      await draftRequest("DELETE", revision === undefined ? url : `${url}&revision=${revision}`).catch(() => undefined);
    });
  }
  notify();
}

/**
 * FX-07: with `persist`, typing is also saved as an online draft (owner-only, 24 h) once the person pauses. "Draft saved"
 * appears only after the server acknowledged it; a draft changed in another tab or device is never overwritten.
 */
export type DraftStatus = "none" | "saving" | "saved" | "conflict" | "error";
export type FormSessionState = { readonly restored: boolean; readonly dirty: boolean; readonly draft?: DraftStatus; readonly savedAt?: string | undefined; readonly restoredFrom?: "memory" | "server" | undefined };

/**
 * FX-07 online drafts, per draft URL (one author + location + form + day): the revision last acknowledged by the server,
 * and one queue so a draft write, its cleanup and the next write reach the server strictly in order. A cleanup queued
 * behind a pending first PUT therefore deletes what that PUT committed (by its exact revision), and never a newer draft
 * written after it.
 */
const draftRevisions = new Map<string, number>();
/** What each scope's form showed before anything was typed or restored (Discard puts it back), per scope key. */
const firstValues = new Map<string, FieldValues>();
const draftQueues = new Map<string, Promise<void>>();
function inDraftOrder(url: string, task: () => Promise<void>): Promise<void> {
  const next = (draftQueues.get(url) ?? Promise.resolve()).then(task, task).catch(() => undefined);
  draftQueues.set(url, next);
  return next;
}
/** Remove the online draft of `url` once every earlier write is known; only the revision this tab last saw. */
function dropOnlineDraft(url: string): void {
  void inDraftOrder(url, async () => {
    const revision = draftRevisions.get(url) ?? 0;
    draftRevisions.delete(url);
    if (revision > 0) await draftRequest("DELETE", `${url}&revision=${revision}`).catch(() => undefined);
  });
}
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
}): FormSessionState & { readonly discard: () => void; readonly confirmSaved: () => void; readonly markSubmitted: () => void } {
  // A support session keeps nothing, for every consumer (D-UX-31).
  const support = useSupportAuthority() !== undefined;
  const off = options.off === true || support;
  // The form element as it is now: a form shown later (a dialog, an opened editor) registers when it actually mounts.
  const [element, setElement] = useState<HTMLFormElement | null>(null);
  // After every render: deferred to a microtask so it never sets state synchronously inside the effect.
  useEffect(() => { const now = form.current; if (now !== element) queueMicrotask(() => setElement(now)); });
  const baseline = useRef<FieldValues>({}), submitted = useRef<FieldValues | null | undefined>(undefined);
  const key = formScopeKey(options.kind, options.scope);
  const [state, setState] = useState<FormSessionState>({ restored: false, dirty: false });
  const fields = useRef(options.fields), label = useRef(options.label);
  // "named" (every named field) is for keeping typing in this tab only; an online draft always needs an explicit allowlist.
  const persist = options.persist === true && options.fields !== "named" && options.scope.locationId !== "";
  const url = draftUrl(options.kind, options.scope);
  const timer = useRef<number | undefined>(undefined), restoring = useRef(false), stopped = useRef(false), started = useRef(false);
  useEffect(() => { fields.current = options.fields; label.current = options.label; });
  useEffect(() => {
    // A ref can detach before its element-state microtask follows; old DOM must never register under a new scope.
    if (element === null || element !== form.current || off) return;
    // A marker for audits and browser tests: this form keeps its typing (absent under a support session).
    element.setAttribute("data-kept-form", options.kind);
    let live = true;
    stopped.current = false;
    const previous = kept.get(key), generation = generationOf(key);
    // The values shown before anything was typed or restored: Discard puts these back (for controlled inputs too). A form
    // that mounts again with kept typing (another module and back, a re-rendered form) keeps the first values it had.
    const fresh = readFields(element, fields.current);
    if (previous === undefined || !previous.dirty || !firstValues.has(key)) firstValues.set(key, fresh);
    baseline.current = firstValues.get(key) ?? fresh;
    const current = () => live && generationOf(key) === generation;
    let second: number | undefined, touched = false;
    // For a few seconds after mounting, the page may still fill the form by itself (options of a select arriving, a choice
    // revealing fields, a date following an earlier choice). Until the person types, values being restored are placed again
    // as their fields appear or change. (The first values Discard puts back are taken when the person starts, below.)
    let pending: FieldValues | null = null, rewrites = 0;
    const observer = new MutationObserver(() => {
      if (!current() || touched) { pending = null; return; }
      if (pending !== null) {
        if (rewrites++ > 50) { pending = null; return; }
        restoring.current = true; writeFields(element, pending); restoring.current = false;
      }
    });
    observer.observe(element, { childList: true, subtree: true, attributes: true });
    const settle = window.setTimeout(() => { observer.disconnect(); pending = null; }, 5000);
    if (previous !== undefined) previous.mounted = true;
    if (previous === undefined || !previous.dirty) queueMicrotask(() => { if (current()) setState({ restored: false, dirty: false }); });
    if (previous !== undefined && previous.dirty) {
      restoring.current = true;
      writeFields(element, previous.values);
      restoring.current = false;
      pending = previous.values;
      // A restored choice can reveal more fields (a payout's purpose shows vendor or payroll fields): fill those too, unless
      // the person has typed since or the typing was discarded meanwhile.
      second = window.setTimeout(() => {
        second = undefined;
        if (!current() || touched) return;
        restoring.current = true; writeFields(element, previous.values); restoring.current = false;
      }, 60);
      queueMicrotask(() => { if (current()) setState({ restored: true, dirty: true, restoredFrom: "memory" }); });
    }
    const save = () => inDraftOrder(url, async () => {
      if (!persist || stopped.current) return;
      const entry = kept.get(key), generation = generationOf(key);
      if (entry === undefined || !entry.dirty) return;
      if (live) setState(current => ({ ...current, draft: "saving" }));
      try {
        const result = await draftRequest("PUT", "/api/v1/me/form-drafts", { location_id: options.scope.locationId, kind: options.kind, scope: options.scope.date ?? "", data: entry.values, expected_revision: draftRevisions.get(url) ?? 0 });
        if (result.status === 200) {
          // The server's revision is recorded even if the page moved on, so a queued cleanup removes exactly this write.
          draftRevisions.set(url, Number(result.payload.revision));
          if (generationOf(key) !== generation) {
            // Discarded, saved or forgotten while this write was pending: what it committed is stale. Remove it now, in
            // order, before any newer write (a cleanup queued meanwhile finds nothing left to do).
            const revision = draftRevisions.get(url) ?? 0;
            draftRevisions.delete(url);
            if (revision > 0) await draftRequest("DELETE", `${url}&revision=${revision}`).catch(() => undefined);
            return;
          }
          if (!live) return;
          const latest = kept.get(key);
          // Acknowledged only if nothing was typed meanwhile; otherwise the next pause saves again.
          if (latest !== undefined && latest.values === entry.values) latest.persisted = true;
          setState(current => ({ ...current, draft: "saved", savedAt: String(result.payload.saved_at) }));
          notify();
        } else if (result.status === 409) {
          if (!live) return;
          stopped.current = true;
          setState(current => ({ ...current, draft: "conflict" }));
        } else if (live) setState(current => ({ ...current, draft: "error" }));
      } catch { if (live) setState(current => ({ ...current, draft: "error" })); }
    });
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
      // In order behind a draft write or its cleanup: a form that opens again right after its save must not get the saved
      // typing back from a draft that is about to be removed.
      void inDraftOrder(url, async () => {
        const result = await draftRequest("GET", url);
        if (!current() || result.status !== 200) return;
        const draft = (result.payload.draft ?? null) as { revision?: number; data?: FieldValues; saved_at?: string } | null;
        // Typing or a reset since the page opened wins over an older draft that arrives late.
        if (draft === null || draft.data === undefined || touched || kept.get(key)?.dirty === true) return;
        draftRevisions.set(url, Number(draft.revision ?? 0));
        restoring.current = true;
        writeFields(element, draft.data);
        restoring.current = false;
        pending = draft.data;
        second = window.setTimeout(() => {
          second = undefined;
          if (!current() || touched) return;
          restoring.current = true; writeFields(element, draft.data ?? {}); restoring.current = false;
        }, 60);
        kept.set(key, { values: draft.data, dirty: true, updatedAt: Date.now(), persisted: true, label: label.current, mounted: true });
        setState({ restored: true, dirty: true, draft: "saved", savedAt: draft.saved_at, restoredFrom: "server" });
        notify();
      });
    }
    // A successful save resets the form; a reset clears what was kept, here and online.
    // A reset (successful save or Discard) also cancels a pending second restore write, so old values never come back.
    const cleared = () => {
      if (restoring.current) return;
      touched = true; window.clearTimeout(second); second = undefined; restoring.current = false;
      kept.delete(key); bump(key); window.clearTimeout(timer.current); started.current = false;
      if (persist) dropOnlineDraft(url);
      setState({ restored: false, dirty: false }); notify();
    };
    // A submit remembers exactly which typing was sent, so a confirmed save forgets only that (never newer typing).
    const submitting = () => { capture(); submitted.current = kept.get(key)?.values ?? null; };
    // Buttons such as Half/All due and bulk choices update React state without emitting input/change for each field.
    // Capture the allowlisted controls after React commits, while still respecting Cancel/Discard/save generations.
    const captureAfterReact = () => {
      if (restoring.current) return;
      const eventGeneration = generationOf(key);
      window.setTimeout(() => {
        if (!live || restoring.current || generationOf(key) !== eventGeneration) return;
        const values = readFields(element, fields.current), prior = kept.get(key)?.values ?? baseline.current;
        if (JSON.stringify(values) !== JSON.stringify(prior)) capture();
      }, 0);
    };
    element.addEventListener("input", capture);
    element.addEventListener("change", capture);
    element.addEventListener("change", captureAfterReact);
    element.addEventListener("click", captureAfterReact);
    element.addEventListener("reset", cleared);
    element.addEventListener("submit", submitting, true);
    // The first values are taken again the moment the person starts on the form (pointer, key or focus come before the change), so values
    // the page filled in after mounting (loaded settings, a box it ticked) are what Discard puts back.
    // Taken once per start (until the form is clean again): a second event of the same gesture can come after the value
    // already changed.
    started.current = false;
    const starting = (event: Event) => {
      if (!started.current && !touched && kept.get(key)?.dirty !== true) { started.current = true; baseline.current = readFields(element, fields.current); firstValues.set(key, baseline.current); }
      // A real gesture begins the next edit before React renders any conditional fields. Do not let an older restore
      // replay a checkbox/select during that render, before the browser dispatches its input/change events.
      if (event.type !== "focusin" && !restoring.current) { touched = true; pending = null; }
    };
    element.addEventListener("focusin", starting);
    element.addEventListener("pointerdown", starting, true);
    element.addEventListener("keydown", starting, true);
    // Typing that reached the form before these listeners were attached (right after the page appeared, or while the
    // page was still starting) is kept as well.
    if (previous === undefined && typedBeforeListening(element, fields.current)) {
      // What the page rendered is the first value of those fields, not what was already typed into them.
      const first = { ...baseline.current };
      for (const control of Array.from(element.elements)) {
        if ((control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) && control.name in first && typeof first[control.name] === "string") first[control.name] = defaultFieldValue(control);
      }
      baseline.current = first; firstValues.set(key, first);
      capture();
    }
    return () => { live = false; observer.disconnect(); window.clearTimeout(settle); window.clearTimeout(timer.current); const entry = kept.get(key); if (entry !== undefined) entry.mounted = false; window.clearTimeout(second); element.removeEventListener("input", capture); element.removeEventListener("change", capture); element.removeEventListener("change", captureAfterReact); element.removeEventListener("click", captureAfterReact); element.removeEventListener("reset", cleared); element.removeEventListener("submit", submitting, true); element.removeEventListener("focusin", starting); element.removeEventListener("pointerdown", starting, true); element.removeEventListener("keydown", starting, true); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the scope is in `key`; options are read through refs
  }, [element, key, persist, url, off]);
  /**
   * Discard removes only unsent typing (it never cancels anything saved): the controls go back to what they showed before
   * anything was restored, controlled inputs included, and nothing restored later can bring the typing back.
   */
  const discard = () => {
    const target = form.current;
    kept.delete(key); bump(key); started.current = false;
    if (target !== null) {
      restoring.current = true;
      // reset() changes what the controls show without telling the page; writing every value again (with its events)
      // also brings React-controlled state back, including a select or box that reset() already shows as before.
      // A disabled control cannot tell the page about a change, so reset() must not move it: its value is put back as is.
      const locked = Array.from(target.elements).filter((element): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
        (element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement) && element.disabled)
        .map((element) => [element, element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio") ? element.checked : element.value] as const);
      try {
        target.reset();
        for (const [element, value] of locked) { if (typeof value === "boolean") (element as HTMLInputElement).checked = value; else element.value = value; }
        writeFields(target, baseline.current, true);
      } finally { restoring.current = false; }
    }
    if (persist) dropOnlineDraft(url);
    setState({ restored: false, dirty: false }); notify();
  };
  /** Mark the typing being sent now (for saves started without a submit event). */
  const markSubmitted = () => { submitted.current = kept.get(key)?.values ?? null; };
  /**
   * A save of this form was CONFIRMED: forget the typing that was sent. Typing entered after the submit stays (a late reply
   * never erases newer typing).
   */
  const confirmSaved = () => {
    const entry = kept.get(key), sent = submitted.current;
    submitted.current = undefined;
    if (entry !== undefined && sent !== undefined && sent !== null && JSON.stringify(entry.values) !== JSON.stringify(sent)) { firstValues.delete(key); return; }
    kept.delete(key); bump(key); started.current = false;
    if (persist) dropOnlineDraft(url);
    setState({ restored: false, dirty: false }); notify();
  };
  return { ...state, discard, confirmSaved, markSubmitted };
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
  if (!session.restored) return session.dirty && discardable ? <p className="kept-notice kept-notice--quiet">Unsent changes. {discard}</p> : null;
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

// One-use finalizations keep their pending identity across Close/Escape and location remounts. Values stay in the
// existing form session; the server's original-command receipt remains the only financial authority.
const pendingFinalizations = new Map<string, { token: object; pending: boolean; failed: boolean }>();
export const finalizationUnconfirmed = "The previous save could not be confirmed. Check Saves to check before trying again.";
const pendingListeners = new Set<() => void>();
const subscribePending = (listener: () => void) => { pendingListeners.add(listener); return () => { pendingListeners.delete(listener); }; };
const notifyPending = () => { for (const listener of pendingListeners) listener(); };
export function usePendingFinalization(kind: string, locationId: string, record: string) {
  const key = formScopeKey(`${kind}:${record}`, { locationId });
  const state = useSyncExternalStore(subscribePending, () => pendingFinalizations.get(key) ?? null, () => null);
  return {
    pending: state?.pending ?? false, failed: state?.failed ?? false,
    begin: (): object | null => { if (pendingFinalizations.get(key)?.pending) return null; const token = {}; pendingFinalizations.set(key, { token, pending: true, failed: false }); notifyPending(); return token; },
    fail: (token: object) => { if (pendingFinalizations.get(key)?.token === token) { pendingFinalizations.set(key, { token, pending: false, failed: true }); notifyPending(); } },
    end: (token: object) => { const current = pendingFinalizations.get(key); if (current?.token === token && current.pending) { pendingFinalizations.delete(key); notifyPending(); } }
  };
}

/** Reset only the acknowledged submission; typing entered while it was pending belongs to the next entry. */
export function resetSubmittedForm(form: HTMLFormElement, submitted: FormData): boolean {
  const before = [...submitted.entries()], now = [...new FormData(form).entries()];
  if (before.length !== now.length || now.some(([name, value], index) => {
    const prior = before[index];
    return prior === undefined || name !== prior[0] || (typeof value === "string" || typeof prior[1] === "string"
      ? value !== prior[1] : value.name !== prior[1].name || value.size !== prior[1].size || value.lastModified !== prior[1].lastModified);
  })) return false;
  form.reset();
  return true;
}

/**
 * FX-06: keep a form's unsent typing in this app session (every named field), for a form whose location is in its
 * module's API path (`/api/v1/locations/<id>/...`). `record` separates one record's form from another's. Returns the
 * session plus `cancel` (the person discards on purpose) and `saved` (forget after a CONFIRMED save).
 */
export function useKeptForm(form: RefObject<HTMLFormElement | null>, options: { readonly kind: string; readonly path: string; readonly date?: string | undefined; readonly record?: string | undefined; readonly label: string }) {
  const locationId = /\/api\/v1\/locations\/([0-9a-f-]{36})(?:\/|$)/iu.exec(options.path)?.[1] ?? "";
  const kind = `${options.kind}:${options.record ?? "new"}`, scope = { locationId, date: options.date };
  const session = useFormSession(form, { kind, scope, fields: "named", label: options.label });
  return { session, cancel: () => forgetKept(kind, scope, false), saved: session.confirmSaved };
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
  const submission = useRef<object | null>(null);
  const pendingKey = formScopeKey(`${kind}:${record ?? "new"}`, { locationId });
  const finalizing = useSyncExternalStore(subscribePending, () => pendingFinalizations.get(pendingKey)?.pending ?? false, () => false);
  const { saved } = kept;
  useEffect(() => {
    // Only a confirmed save started by THIS form's submission forgets its typing: a failed or invalid submit keeps it, and
    // another form's save never touches it.
    const confirmed = (event: Event) => {
      const origin = (event as CustomEvent<{ submission?: object | null }>).detail?.submission ?? null;
      if (origin !== null && origin === submission.current) { submission.current = null; saved(); }
    };
    window.addEventListener("bm:saved-change", confirmed);
    return () => window.removeEventListener("bm:saved-change", confirmed);
  }, [saved]);
  const onSubmit = form.onSubmit;
  return <form {...form} ref={ref} onSubmit={(event) => { const token = {}; submission.current = token; activeSubmission = token; event.currentTarget.dispatchEvent(new CustomEvent("bm:kept-submit", { detail: { submission: token } })); onSubmit?.(event); }}>
    <KeptNotice session={kept.session} discardable={!finalizing} />
    {children}
  </form>;
}

/**
 * FX-06: keep a structured editor's unsent state (dynamic rows, choices outside a form) in this app session. `value` is the
 * editor's current state and `initial` what it shows with nothing typed; only an allowlisted, JSON-safe copy is kept (the
 * caller passes no files, passwords or tokens). Coming back calls `restore` once with the kept state. Discard restores
 * `initial`; `confirmSaved` forgets the state that was sent (newer typing stays); a support session keeps nothing.
 */
export function useKeptState<T>(options: {
  readonly kind: string; readonly path: string; readonly date?: string | undefined; readonly record?: string | undefined; readonly label: string;
  readonly value: T; readonly initial: T; readonly restore: (value: T) => void;
  /** False while the editor is still loading what it starts from: nothing is restored or kept until then. */
  readonly ready?: boolean | undefined;
}): FormSessionState & { readonly discard: () => void; readonly confirmSaved: () => void; readonly markSubmitted: () => void; readonly cancel: () => void } {
  const locationId = /\/api\/v1\/locations\/([0-9a-f-]{36})(?:\/|$)/iu.exec(options.path)?.[1] ?? "";
  const key = formScopeKey(`${options.kind}:${options.record ?? "new"}`, { locationId, date: options.date });
  const off = useSupportAuthority() !== undefined || options.ready === false;
  const [state, setState] = useState<FormSessionState>({ restored: false, dirty: false });
  const restore = useRef(options.restore), label = useRef(options.label), initialJson = useRef(JSON.stringify(options.initial));
  const submitted = useRef<FieldValues | null | undefined>(undefined);
  // While a restore is landing: the kept state being put back (renders before it lands are not typing).
  const landing = useRef<string | null>(null);
  useEffect(() => { restore.current = options.restore; label.current = options.label; initialJson.current = JSON.stringify(options.initial); });
  // Mount (or a new scope): bring back what was kept for this scope.
  useEffect(() => {
    landing.current = null;
    if (off) return;
    const entry = kept.get(key);
    if (entry !== undefined) entry.mounted = true;
    let timer: number | undefined;
    if (entry !== undefined && entry.dirty && typeof entry.values.state === "string") {
      landing.current = entry.values.state;
      restore.current(JSON.parse(entry.values.state) as T);
      queueMicrotask(() => setState({ restored: true, dirty: true, restoredFrom: "memory" }));
      // Should the editor shape the restored state differently, typing is tracked again shortly anyway.
      timer = window.setTimeout(() => { landing.current = null; }, 150);
    }
    // Without a restore, typing is tracked from the first render on (typing right after opening is never lost).
    return () => { window.clearTimeout(timer); landing.current = null; const current = kept.get(key); if (current !== undefined) current.mounted = false; };
  }, [key, off]);
  const json = JSON.stringify(options.value), startJson = JSON.stringify(options.initial);
  useEffect(() => {
    if (off) return;
    if (landing.current !== null) { if (json === landing.current) landing.current = null; return; }
    if (json === startJson) {
      if (kept.has(key)) { kept.delete(key); notify(); }
      queueMicrotask(() => setState(current => current.dirty || current.restored ? { restored: false, dirty: false } : current));
      return;
    }
    kept.set(key, { values: { state: json }, dirty: true, updatedAt: Date.now(), persisted: false, label: label.current, mounted: true });
    queueMicrotask(() => setState(current => current.dirty ? current : { ...current, dirty: true }));
    notify();
  }, [json, startJson, key, off]);
  const forget = () => { kept.delete(key); bump(key); setState({ restored: false, dirty: false }); notify(); };
  return {
    ...state,
    discard: () => { forget(); restore.current(JSON.parse(initialJson.current) as T); },
    cancel: forget,
    markSubmitted: () => { submitted.current = kept.get(key)?.values ?? null; },
    confirmSaved: () => {
      const entry = kept.get(key), sent = submitted.current;
      submitted.current = undefined;
      if (entry !== undefined && sent !== undefined && sent !== null && entry.values !== sent) return;
      forget();
    }
  };
}

/** FX-06: whether `kind` (with `record`) has unsaved typing kept for this scope, so a closed editor can reopen on return. */
export function hasKept(kind: string, scope: { readonly locationId: string; readonly date?: string | undefined }, record = "new"): boolean {
  const key = formScopeKey(`${kind}:${record}`, scope);
  return unsavedForms().some((item) => item.key === key);
}
/** FX-06: the records of `kind` with unsaved typing kept for this scope (the first one reopens its editor on return). */
export function keptRecords(kind: string, scope: { readonly locationId: string; readonly date?: string | undefined }): readonly string[] {
  const suffix = `|${scope.locationId || "none"}|${scope.date ?? ""}`, prefix = `${kind}:`;
  return unsavedForms().map((item) => item.key).filter((key) => key.startsWith(prefix) && key.endsWith(suffix))
    .map((key) => key.slice(prefix.length, key.length - suffix.length));
}
