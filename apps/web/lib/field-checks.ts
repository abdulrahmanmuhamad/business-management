/**
 * FX-02: check a request body field by field, so a refusal can name the sender's own fields (the form marks them).
 * The overall shape (exact keys) is checked first; a wrong shape is a programming error and stays a plain 400.
 */
export type FieldRule = readonly [check: (value: unknown) => boolean, message: string];

/** The fields that fail their rule, with their messages; empty when every field passes. */
export function fieldProblems(input: Readonly<Record<string, unknown>>, rules: Readonly<Record<string, FieldRule>>): Record<string, string> {
  const problems: Record<string, string> = {};
  for (const [name, [check, message]] of Object.entries(rules)) if (!check(input[name])) problems[name] = message;
  return problems;
}

/** The refusal's main message: the field's own message when there is one field, otherwise a pointer to the marks. */
export function fieldMessage(problems: Readonly<Record<string, string>>): string {
  const names = Object.keys(problems);
  return names.length === 1 ? problems[names[0] as string] as string : "Check the highlighted fields.";
}
