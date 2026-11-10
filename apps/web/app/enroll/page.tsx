import { AuthFrame } from "../auth-frame";
import { EnrollmentClient } from "./enrollment-client";

export default function EnrollmentPage() {
  return <AuthFrame><main className="auth-page"><section className="auth-card enrollment-card">
    <p className="eyebrow">Join your team</p><h1>Accept your invitation</h1>
    <p>Verify the exact invited email. Location access and feature permissions are assigned separately.</p>
    <EnrollmentClient />
  </section></main></AuthFrame>;
}
