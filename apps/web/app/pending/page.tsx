import Link from "next/link";
import { redirect } from "next/navigation";
import { authenticatedContext } from "../../lib/server-context";
import { demoBoundaryActive } from "../../lib/demo-boundary";
import { DemoSupportActions } from "./demo-support-actions";

export default async function PendingPage() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (!current.policy.pending) redirect("/");
  return (
    <main className="page-card pending-shell">
      <p className="eyebrow">Welcome</p>
      <h1>Pending assignment</h1>
      <p>Your identity is verified, but it does not have an active business or location assignment yet.</p>
      <p className="muted">No customer, tenant, employee, transaction, or financial information is available in this state.</p>
      {demoBoundaryActive() && current.policy.platformAdministrator ? <DemoSupportActions email={current.session.user.email} /> : null}
      <Link className="text-link" href="/account/security">Manage account security</Link>
    </main>
  );
}
