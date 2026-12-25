"use client";

import { useState, type FormEvent } from "react";
import { authClient } from "../../lib/auth-client";

// After sign-in the start page is loaded in full: nothing the last person left in this tab's memory carries over.
export function SignInForm() {
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [sent, setSent] = useState(false);
  const [message, setMessage] = useState("");
  // Owner, 18 Nov 2026: the server always takes about 4.5 s to answer (so nobody can tell which emails have an
  // account). The code box opens straight away and says the code is on its way instead of the screen looking stuck.
  const [sending, setSending] = useState(false);

  async function passkeySignIn() {
    setMessage("");
    const result = await authClient.signIn.passkey();
    if (result.error !== null) setMessage(result.error.message ?? "Passkey sign-in failed.");
    else window.location.assign(new URL("/", window.location.href).href);
  }

  async function sendCode(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    setSent(true); setSending(true); setMessage("Sending your code…");
    try {
      const result = await authClient.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
      if (result.error !== null) { setSent(false); setMessage(result.error.message ?? "Unable to send a code."); }
      else setMessage("A one-time code was sent if this account is eligible.");
    } catch { setSent(false); setMessage("Unable to send a code. Check your connection and try again."); }
    finally { setSending(false); }
  }

  async function verifyCode(event: FormEvent) {
    event.preventDefault();
    setMessage("");
    const result = await authClient.signIn.emailOtp({ email, otp });
    if (result.error !== null) setMessage(result.error.message ?? "The code was not accepted.");
    else window.location.assign(new URL("/", window.location.href).href);
  }

  return (
    <div className="auth-actions">
      <button type="button" className="primary" onClick={() => void passkeySignIn()}>Continue with a passkey</button>
      <div className="divider"><span>or use an email code</span></div>
      {!sent ? (
        <form onSubmit={(event) => void sendCode(event)}>
          <label htmlFor="email">Email address</label>
          <input id="email" name="email" type="email" autoComplete="email webauthn" required value={email}
            onChange={(event) => setEmail(event.target.value)} />
          <button type="submit">Send one-time code</button>
        </form>
      ) : (
        <form onSubmit={(event) => void verifyCode(event)}>
          <button type="button" className="back-link" onClick={() => { setSent(false); setOtp(""); setMessage(""); }}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5M10 7l-5 5 5 5" /></svg><span>Back to sign in</span></button>
          <h2>Check your inbox</h2>
          <label htmlFor="otp">One-time code</label>
          <input id="otp" name="otp" inputMode="numeric" autoComplete="one-time-code" minLength={6} maxLength={6}
            required value={otp} onChange={(event) => setOtp(event.target.value)} />
          <button type="submit" disabled={sending}>Verify and sign in</button>
          <button type="button" className="text-button" onClick={() => { setSent(false); setOtp(""); }}>Use another email</button>
        </form>
      )}
      <p className="form-message" role="status" aria-live="polite">{message}</p>
    </div>
  );
}
