import { SignInForm } from "./sign-in-form";

export default function SignInPage() {
  return (
    <main className="page-card auth-shell">
      <p className="eyebrow">Business Management</p>
      <h1>Sign in securely</h1>
      <p>Use a passkey when available. Email codes are reserved for approved onboarding, recovery, and supported sign-in.</p>
      <SignInForm />
    </main>
  );
}
