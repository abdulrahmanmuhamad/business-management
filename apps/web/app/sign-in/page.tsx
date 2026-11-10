import { AuthFrame } from "../auth-frame";
import { SignInForm } from "./sign-in-form";

export default function SignInPage() {
  return (
    <AuthFrame>
      <main className="auth-shell">
        <p className="eyebrow">Secure sign-in</p>
        <h1>Welcome back</h1>
        <p>Use a passkey when available. Email codes are reserved for approved onboarding, recovery, and supported sign-in.</p>
        <SignInForm />
      </main>
    </AuthFrame>
  );
}
