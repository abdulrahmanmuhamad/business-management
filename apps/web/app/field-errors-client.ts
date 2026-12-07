/**
 * FX-02 (UX-07): show the server's field problems on the form the person just submitted.
 *
 * The server names fields by their request names, which are also the inputs' `name` attributes. Each named input gets
 * the message as its own validity message (announced by screen readers and shown by the browser), aria-invalid, and the
 * first one gets focus. Typed values are never touched. A mark clears as soon as the person edits that field. Fields
 * with no visible input (for example a photo reference) are left to the form's own message.
 */
type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const marked = "data-bm-server-error";

let lastSubmitted: HTMLFormElement | null = null;
if (typeof document !== "undefined") {
  // Capture phase, so the form is known before any handler runs, whichever button or key submitted it.
  document.addEventListener("submit", (event) => { if (event.target instanceof HTMLFormElement) lastSubmitted = event.target; }, true);
}
/** The form whose submission is in flight (set by the submit event; React handlers run after it). */
export function submittingForm(): HTMLFormElement | null {
  return lastSubmitted !== null && lastSubmitted.isConnected ? lastSubmitted : null;
}

function controlOf(form: HTMLFormElement, name: string): Control | null {
  // An input whose own name differs from its request field (for example `amount` sent as `cents`) says so with
  // data-request-field.
  const declared = form.querySelector(`[data-request-field="${CSS.escape(name)}"]`);
  if (declared instanceof HTMLInputElement || declared instanceof HTMLSelectElement || declared instanceof HTMLTextAreaElement) return declared;
  const item = form.elements.namedItem(name);
  const first = typeof RadioNodeList !== "undefined" && item instanceof RadioNodeList ? item[0] : item;
  return first instanceof HTMLInputElement || first instanceof HTMLSelectElement || first instanceof HTMLTextAreaElement ? first : null;
}

function clearAll(form: HTMLFormElement) {
  for (const control of Array.from(form.querySelectorAll<Control>(`[${marked}]`))) {
    control.setCustomValidity("");
    if (control.getAttribute(marked) === "aria") control.removeAttribute("aria-invalid");
    control.removeAttribute(marked);
  }
}
const guarded = new WeakSet<HTMLFormElement>();
/**
 * A server mark must not stop the person from trying again (for example after confirming a large amount): every new
 * submit attempt (a submit button or Enter in a field) clears this helper's marks before the browser validates the form.
 * The form's own rules (required, patterns) still apply as before.
 */
function guard(form: HTMLFormElement) {
  if (guarded.has(form)) return;
  guarded.add(form);
  form.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button, input[type=submit]") : null;
    if (target instanceof HTMLButtonElement && target.type === "submit" && target.form === form) clearAll(form);
    if (target instanceof HTMLInputElement && target.form === form) clearAll(form);
  }, true);
  form.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement)) clearAll(form);
  }, true);
}

/** Mark the fields the server named. Returns the names that matched a visible input on this form. */
export function markFieldErrors(form: HTMLFormElement | null, fields: Readonly<Record<string, string>> | undefined): readonly string[] {
  if (form === null || fields === undefined) return [];
  guard(form);
  clearAll(form);
  const shown: Control[] = [];
  for (const [name, message] of Object.entries(fields)) {
    const control = controlOf(form, name);
    if (control === null || control.type === "hidden" || control.disabled) continue;
    control.setCustomValidity(message);
    // Only remove aria-invalid later if this helper set it (a form's own Field may set it as well).
    if (control.getAttribute("aria-invalid") !== "true") { control.setAttribute("aria-invalid", "true"); control.setAttribute(marked, "aria"); }
    else control.setAttribute(marked, "kept");
    const clear = () => {
      control.setCustomValidity("");
      if (control.getAttribute(marked) === "aria") control.removeAttribute("aria-invalid");
      control.removeAttribute(marked);
      control.removeEventListener("input", clear); control.removeEventListener("change", clear);
    };
    control.addEventListener("input", clear); control.addEventListener("change", clear);
    shown.push(control);
  }
  const first = shown[0];
  if (first !== undefined) { first.focus(); first.reportValidity(); }
  return shown.map((control) => control.name);
}
