"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient, PASSKEY_EXTENSIONS } from "../../lib/auth-client";
import { apiSend, idempotencyKey } from "../module-client-utils";

interface GuestInvite { readonly first_name: string; readonly last_name: string; readonly ends_at: string; readonly location_name: string; readonly timezone: string;
  readonly days: readonly { readonly date: string; readonly start: string | null; readonly end: string | null }[] }
type InvitationState = { available?: boolean; state?: string; recipient_label?: string; intended_role?: string; expires_at?: string; guest?: GuestInvite | null; finishing?: boolean };

const clock = (time: string) => { const [h = 0, m = 0] = time.split(":").map(Number); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`; };
const dayLabel = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });

/** Guest invites (owner, 15 Nov 2026): where and when the guest works, and when access ends. */
function GuestSummary({ guest }: { readonly guest: GuestInvite }) {
  const ends = new Date(guest.ends_at).toLocaleString("en-US", { timeZone: guest.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return <div className="invitation-summary guest-invite" role="note"><strong>Guest access · {guest.location_name}</strong>
    <span>{guest.days.map((day) => `${dayLabel(day.date)}${day.start && day.end ? ` ${clock(day.start)}–${clock(day.end)}` : ""}`).join(" · ")}</span>
    <span>Ends {ends}. You can&apos;t sign in after that.</span></div>;
}

/** After accepting: the person's name, then a passkey so they sign in with face, fingerprint or screen lock. */
function FinishSignUp({ guest }: { readonly guest: GuestInvite | null | undefined }) {
  const [first, setFirst] = useState(guest?.first_name ?? ""), [last, setLast] = useState(guest?.last_name ?? "");
  const [named, setNamed] = useState(false), [keyed, setKeyed] = useState(false), [note, setNote] = useState(""), [busy, setBusy] = useState(false);
  async function saveName(event: FormEvent) {
    event.preventDefault(); setBusy(true); setNote("");
    const name = `${first.trim()} ${last.trim()}`.trim();
    const result = await authClient.updateUser({ name }).catch(() => ({ error: { message: "" } }));
    setBusy(false);
    if (result.error) setNote("Your name was not saved. Try again."); else setNamed(true);
  }
  async function passkey() {
    setBusy(true); setNote("");
    const result = await authClient.passkey.addPasskey({ name: "Business Management passkey", extensions: PASSKEY_EXTENSIONS }).catch(() => ({ error: { message: "" } }));
    setBusy(false);
    if (result?.error) setNote("The passkey was not created. You can try again, or add one later under My account."); else setKeyed(true);
  }
  return <div className="auth-actions finish-sign-up">
    <form onSubmit={(event) => void saveName(event)} aria-label="Your name">
      <label htmlFor="enrollment-first">First name</label><input id="enrollment-first" required maxLength={60} autoComplete="given-name" value={first} disabled={named} onChange={(event) => setFirst(event.target.value)} />
      <label htmlFor="enrollment-last">Last name</label><input id="enrollment-last" required maxLength={60} autoComplete="family-name" value={last} disabled={named} onChange={(event) => setLast(event.target.value)} />
      {!named ? <button type="submit" disabled={busy}>Save my name</button> : <p className="form-message" role="status">✓ Name saved. This is the name your manager and the schedule show.</p>}
    </form>
    {named && <div aria-label="Sign-in key"><p>No password: use your phone&apos;s face, fingerprint or screen lock to sign in.</p>
      {!keyed ? <button type="button" disabled={busy} onClick={() => void passkey()}>Create passkey</button> : <p className="form-message" role="status">✓ Passkey created.</p>}</div>}
    <p className="form-message" role="status" aria-live="polite">{note}</p>
    <Link className="primary enrollment-link" href="/">Continue</Link>
  </div>;
}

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
      body: JSON.stringify({ token: secret }) }).then(async response => {
        const status = await response.json() as InvitationState;
        // A guest invite also says where and when the guest works (owner, 15 Nov 2026).
        const guest = status.available ? await fetch("/api/v1/enrollment/guest", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: secret }) }).then(async (value) => (await value.json() as { guest: GuestInvite | null }).guest).catch(() => null) : null;
        setState({ ...status, guest });
      })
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
      if (result.state === "redeemed") { setState((now) => ({ state: "redeemed", guest: now.guest ?? null, finishing: true })); setMessage("Enrollment completed. Two last steps: your name and a passkey."); }
      else { setState({ state: "unavailable" }); setMessage("This invitation is unavailable."); }
    } catch {
      setMessage("The request could not be completed. Try again.");
      queueMicrotask(() => otpInput.current?.focus());
    }
    finally { setBusy(false); }
  }
  if (state.state === "loading") return <p role="status">Checking invitation…</p>;
  if (state.state === "redeemed" && state.finishing) return <div className="auth-actions"><p className="form-message" role="status">{message}</p>
    {state.guest && <GuestSummary guest={state.guest} />}<FinishSignUp guest={state.guest} /></div>;
  if (state.state === "redeemed") return <div className="auth-actions"><p className="form-message" role="status">{message || "This invitation has already been redeemed."}</p><Link className="primary enrollment-link" href="/">Continue</Link></div>;
  if (!state.available) return <p className="form-message" role="alert">{state.state === "expired" ? "This invitation has expired." : "This invitation is invalid or unavailable."}</p>;
  return <div className="auth-actions">
    {state.guest ? <GuestSummary guest={state.guest} /> : <div className="invitation-summary"><strong>{state.recipient_label}</strong><span>{state.intended_role} · expires {state.expires_at}</span></div>}
    {!sent ? <form onSubmit={(event) => void send(event)}><label htmlFor="enrollment-email">Invited email address</label><input ref={emailInput} id="enrollment-email" type="email" required maxLength={254} autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} /><button type="submit" disabled={busy}>Send one-time code</button></form>
      : <form onSubmit={(event) => void verify(event)}><label htmlFor="enrollment-otp">One-time code</label><input ref={otpInput} id="enrollment-otp" inputMode="numeric" autoComplete="one-time-code" minLength={6} maxLength={6} required value={otp} onChange={event => setOtp(event.target.value)} /><button type="submit" disabled={busy}>Verify and accept invitation</button><button className="text-button" type="button" disabled={busy} onClick={() => { setSent(false); setOtp(""); }}>Use another email</button></form>}
    <p className="form-message" role="status" aria-live="polite">{message}</p>
  </div>;
}
