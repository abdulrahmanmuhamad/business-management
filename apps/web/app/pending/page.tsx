import Link from "next/link";
import { redirect } from "next/navigation";
import { readAccountantMe, readMyGuestAccess } from "@bm/database";
import { authenticatedContext, policyPool } from "../../lib/server-context";
import { AuthFrame } from "../auth-frame";
import { SupportBootstrapClient } from "./support-bootstrap-client";
import { customerOnboardingUiAllowed } from "../../lib/customer-onboarding-ui";

export default async function PendingPage() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (!current.policy.pending) redirect("/");
  // An accountant has no membership: he has his own pages (owner, 19 Nov 2026).
  if ((await readAccountantMe(policyPool(), current.session.session.id).catch(() => ({ accountant: false }))).accountant) redirect("/accountant");
  // A guest whose access ended (owner, 15 Nov 2026).
  const guest = (await readMyGuestAccess(policyPool(), current.session.session.id).catch(() => ({ guest: null }))).guest;
  if (guest?.status === "ended") return <AuthFrame><main className="pending-shell">
    <p className="eyebrow">Guest access</p>
    <h1>Your guest access ended</h1>
    <p>Your guest access at {guest.location_name} ended on {new Date(guest.ended_at ?? guest.ends_at).toLocaleDateString("en-US", { timeZone: guest.timezone, month: "short", day: "numeric", year: "numeric" })}. Ask the manager if you need more time.</p>
  </main></AuthFrame>;
  return (
    <AuthFrame><main className="pending-shell">
      <p className="eyebrow">Welcome</p>
      <h1>You’re almost ready</h1>
      <p>Your identity is verified, but it does not have an active business or location assignment yet.</p>
      <p className="muted">No customer, tenant, employee, transaction, or financial information is available in this state.</p>
      {current.policy.platformAdministrator?<><Link className="button-link" href="/platform">Technical dashboard</Link><SupportBootstrapClient/></>:null}
      {customerOnboardingUiAllowed(current.session.user.id) && !current.policy.support && !current.policy.supportGrantId
        && typeof current.session.session.selectedSupportGrantId !== 'string' ? <Link className="button-link" href="/customer-setup">Review business setup</Link> : null}
      <Link className="text-link" href="/account/security">Manage account security</Link>
    </main></AuthFrame>
  );
}
