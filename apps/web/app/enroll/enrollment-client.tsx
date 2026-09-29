"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient } from "../../lib/auth-client";
import { apiSend, idempotencyKey } from "../module-client-utils";

type InvitationState = { available?: boolean; state?: string; recipient_label?: string; intended_role?: string; expires_at?: string };

export function EnrollmentClient() {
  const token = useRef("");
  const [state, setState] = useState<InvitationState>({ state: "loading" });
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [sent, setSent] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const identityVerified = useRef(false);
  const emailInput = useRef<HTMLInputElement>(null);
  const otpInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const fragmentSecret = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
    const retainedSecret = typeof history.state?.enrollmentToken === "string" ? history.state.enrollmentToken : "";
    const secret = fragmentSecret || retainedSecret;
    history.replaceState({ enrollmentToken: secret }, "", window.location.pathname);
    token.current = secret;
    void fetch("/api/v1/enrollment/status", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: secret }) }).then(async response => setState(await response.json() as InvitationState))
      .catch(() => setState({ state: "unavailable" }));
  }, []);
  async function send(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/v1/enrollment/otp", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: token.current, email }) });
      if (response.status === 429) {
        setMessage("Too many requests. Please try again later.");
        queueMicrotask(() => emailInput.current?.focus());
        return;
      }
      if (!response.ok) {
        setMessage("The request could not be completed. Try again.");
        queueMicrotask(() => emailInput.current?.focus());
        return;
      }
      setSent(true); setMessage("A one-time code was sent if this invitation and email are eligible.");
    } catch {
      setMessage("The request could not be completed. Try again.");
      queueMicrotask(() => emailInput.current?.focus());
    }
    finally { setBusy(false); }
  }
  async function verify(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMessage("");
    try {
      if (!identityVerified.current) {
        const verified = await authClient.signIn.emailOtp({ email, otp });
        if (verified.error !== null) {
          setMessage("The code was not accepted.");
          queueMicrotask(() => otpInput.current?.focus());
          return;
        }
        identityVerified.current = true;
      }
      const result = await apiSend<{ state?: string }>("/api/v1/enrollment/redeem", "POST",
        { token: token.current }, idempotencyKey("user-enrollment-redeem"));
      if (result.state === "redeemed") { setState({ state: "redeemed" }); setMessage("Enrollment completed. You can continue to Business Management."); }
      else { setState({ state: "unavailable" }); setMessage("This invitation is unavailable."); }
    } catch {
      setMessage("The request could not be completed. Try again.");
      queueMicrotask(() => otpInput.current?.focus());
    }
    finally { setBusy(false); }
  }
  if (state.state === "loading") return <p role="status">Checking invitation…</p>;
  if (state.state === "redeemed") return <div className="auth-actions"><p className="form-message" role="status">{message || "This invitation has already been redeemed."}</p><Link className="primary enrollment-link" href="/">Continue</Link></div>;
  if (!state.available) return <p className="form-message" role="alert">{state.state === "expired" ? "This invitation has expired." : "This invitation is invalid or unavailable."}</p>;
  return <div className="auth-actions">
    <div className="invitation-summary"><strong>{state.recipient_label}</strong><span>{state.intended_role} · expires {state.expires_at}</span></div>
    {!sent ? <form onSubmit={(event) => void send(event)}><label htmlFor="enrollment-email">Invited email address</label><input ref={emailInput} id="enrollment-email" type="email" required maxLength={254} autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} /><button type="submit" disabled={busy}>Send one-time code</button></form>
      : <form onSubmit={(event) => void verify(event)}><label htmlFor="enrollment-otp">One-time code</label><input ref={otpInput} id="enrollment-otp" inputMode="numeric" autoComplete="one-time-code" minLength={6} maxLength={6} required value={otp} onChange={event => setOtp(event.target.value)} /><button type="submit" disabled={busy}>Verify and accept invitation</button><button className="text-button" type="button" disabled={busy} onClick={() => { setSent(false); setOtp(""); }}>Use another email</button></form>}
    <p className="form-message" role="status" aria-live="polite">{message}</p>
  </div>;
}
