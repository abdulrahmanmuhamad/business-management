import { redirect } from "next/navigation";
import Link from "next/link";
import { authenticatedContext } from "../../../lib/server-context";
import { SecurityControls } from "./security-controls";
import { BusinessShell } from '../../business-shell';
import { InstallHelp } from '../../install-help';

export default async function SecurityPage() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (current.policy.membership !== undefined && !current.policy.pending && !current.policy.support) return <BusinessShell active="account" searchParams={Promise.resolve({})}>{() => <section className="module-card security-shell"><p className="eyebrow">Your workspace</p><h1>{current.policy.membership?.role === 'employee' ? 'My account' : 'Account security'}</h1><p>Manage your profile, passkeys and signed-in session.</p><p>{current.session.user.email}</p><SecurityControls initialName={current.session.user.name || ''} /><InstallHelp /></section>}</BusinessShell>;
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
