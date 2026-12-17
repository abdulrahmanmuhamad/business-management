import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";

/**
 * A labelled form field. When `error` is set the message shows right under the field in red text,
 * the field is marked invalid for screen readers and the message is announced. The field keeps its plain
 * label as its name; the message is its description.
 */
export function Field({ label, error, required = false, children }: { readonly label: string; readonly error?: string | undefined; readonly required?: boolean; readonly children: ReactNode }) {
  const errorId = useId(), labelId = useId();
  const control = error && isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, { "aria-invalid": true, "aria-describedby": errorId, "aria-labelledby": labelId })
    : children;
  return <label className="form-field"><span id={labelId}>{label}{required ? <span aria-hidden="true" className="required-mark"> * required</span> : null}</span>{control}{error ? <span id={errorId} className="field-error" role="alert">{error}</span> : null}</label>;
}

/** The first field with a problem, so the form can move focus to it. */
export function focusFirstInvalid(form: HTMLFormElement, errors: Readonly<Record<string, string | undefined>>): void {
  const name = Object.keys(errors).find((key) => errors[key]);
  const element = name ? form.elements.namedItem(name) : null;
  if (element instanceof HTMLElement) element.focus();
}
