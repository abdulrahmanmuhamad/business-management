import { notFound, redirect } from "next/navigation";
import { authenticatedContext } from "../../lib/server-context";
import { customerOnboardingUiAllowed } from "../../lib/customer-onboarding-ui";
import { CustomerSetupClient } from "./customer-setup-client";

export default async function CustomerSetupPage({ searchParams }: { readonly searchParams: Promise<{ readonly setup?: string | readonly string[] }> }) {
  const query = await searchParams;
  if (query.setup !== undefined && (typeof query.setup !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(query.setup))) notFound();
  const initialSetupId = typeof query.setup === "string" ? query.setup : null;
  const current = await authenticatedContext();
  if (!current) redirect("/sign-in");
  if (!customerOnboardingUiAllowed(current.session.user.id) || current.policy.support || current.policy.supportGrantId
    || typeof current.session.session.selectedSupportGrantId === "string") notFound();
  return <main className="page-card pending-shell">
    <nav className="return-navigation" aria-label="Page return navigation"><a className="back-link" href={current.policy.platformAdministrator ? "/platform" : "/"}>← Back to {current.policy.platformAdministrator ? "Technical dashboard" : "Business Management"}</a></nav>
    <p className="module-eyebrow">Business setup</p><h1>{current.policy.platformAdministrator ? "Set up a customer" : "Review your business setup"}</h1>
    <CustomerSetupClient actorId={current.session.user.id} sessionId={current.session.session.id} operator={current.policy.platformAdministrator === true} initialSetupId={initialSetupId} />
  </main>;
}
