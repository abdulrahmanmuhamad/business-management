import { NextResponse, type NextRequest } from "next/server";
import { NONCE_HEADER, newNonce, pageContentSecurityPolicy } from "./lib/content-security-policy";

/** Security review L1: a per-request script nonce and Content-Security-Policy for app pages. */
export function proxy(request: NextRequest): NextResponse {
  const nonce = newNonce();
  const policy = pageContentSecurityPolicy(nonce, process.env.NODE_ENV === "development");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(NONCE_HEADER, nonce);
  requestHeaders.set("content-security-policy", policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("content-security-policy", policy);
  return response;
}

export const config = {
  // Pages only: API routes, downloads with their own sandbox policy, static files and prefetches are left alone.
  matcher: [{
    source: "/((?!api/|_next/static|_next/image|pdfjs/|fonts/|favicon\\.ico|icon-|apple-touch-icon|manifest\\.webmanifest|notifications-sw\\.js|connector/).*)",
    missing: [{ type: "header", key: "next-router-prefetch" }, { type: "header", key: "purpose", value: "prefetch" }]
  }]
};
