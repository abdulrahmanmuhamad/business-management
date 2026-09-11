export function requireSameOrigin(request: Request): boolean {
  const configured = process.env.BETTER_AUTH_URL;
  if (configured === undefined) return false;
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  return origin === new URL(configured).origin && (fetchSite === null || fetchSite === "same-origin");
}

export function objectBody(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}
