import { redirect } from "next/navigation";
import Link from "next/link";
import { authenticatedContext } from "../../../lib/server-context";
import { SecurityControls } from "./security-controls";

export default async function SecurityPage() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  return (
    <main className="page-card security-shell">
      <p className="eyebrow">Account</p>
      <h1>Security</h1>
      <p>Manage your profile, passkeys and signed-in session.</p>
      <p>{current.session.user.email}</p>
      <SecurityControls initialName={current.session.user.name||""} />
      <Link className="text-link security-shell__back" href="/">← Back to Business Management</Link>
    </main>
  );
}
