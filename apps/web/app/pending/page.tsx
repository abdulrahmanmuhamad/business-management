import Link from "next/link";
import { redirect } from "next/navigation";
import { authenticatedContext } from "../../lib/server-context";
import { AuthFrame } from "../auth-frame";
import { SupportBootstrapClient } from "./support-bootstrap-client";

export default async function PendingPage() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (!current.policy.pending) redirect("/");
  return (
    <AuthFrame><main className="pending-shell">
      <p className="eyebrow">Welcome</p>
      <h1>You’re almost ready</h1>
      <p>Your identity is verified, but it does not have an active business or location assignment yet.</p>
      <p className="muted">No customer, tenant, employee, transaction, or financial information is available in this state.</p>
      {current.policy.platformAdministrator?<><Link className="button-link" href="/platform">Technical dashboard</Link><SupportBootstrapClient/></>:null}
      <Link className="text-link" href="/account/security">Manage account security</Link>
    </main></AuthFrame>
  );
}
