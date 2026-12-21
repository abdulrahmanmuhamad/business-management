/**
 * Security review L1 (20 Dec 2026): app pages no longer allow inline scripts in general. Each page response gets a
 * fresh nonce; Next.js puts it on its own scripts (it reads the nonce from the request's Content-Security-Policy
 * header) and the root layout puts it on the theme script. Everything else matches the policy Caddy still sends as a
 * default for responses that set none (static files, API replies). Styles keep 'unsafe-inline' (React style props).
 */
export const NONCE_HEADER = "x-nonce";

export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

export function pageContentSecurityPolicy(nonce: string, development = false): string {
  if (!/^[A-Za-z0-9+/]{22}==$/u.test(nonce)) throw new TypeError("Invalid script nonce.");
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    // 'self' keeps same-origin chunks and workers (pdf.js, the service worker) working; the nonce replaces
    // 'unsafe-inline'. Development needs eval for fast refresh.
    `script-src 'self' 'nonce-${nonce}'${development ? " 'unsafe-eval'" : ""}`,
    "connect-src 'self'",
    "object-src 'none'"
  ].join("; ");
}
