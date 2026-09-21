import { SignInForm } from "./sign-in-form";
import Link from "next/link";
import { demoBoundaryActive } from "../../lib/demo-boundary";

export default function SignInPage() {
  return (
    <main className="page-card auth-shell">
      <p className="eyebrow">Business Management</p>
      <h1>Sign in securely</h1>
      <p>Use a passkey when available. Email codes are reserved for approved onboarding, recovery, and supported sign-in.</p>
      <SignInForm />
      {demoBoundaryActive() ? <p className="demo-signin-links"><Link href="/demo/accounts">Demo accounts</Link><span aria-hidden="true">·</span><Link href="/demo/inbox">OTP inbox</Link></p> : null}
    </main>
  );
}
