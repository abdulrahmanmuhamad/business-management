import { redirect } from "next/navigation";
import { ownerDemoPageContext } from "../../lib/owner-demo-page";
import { isOwnerDemoManifestError, readOwnerDemoAdministration } from "../../lib/owner-demo-manifest";
import { OwnerDemoShell } from "../owner-demo-shell";
import { AdministrationActions } from "./administration-actions";

const welcomeId = "00000000-0000-4000-8000-000000003005";
interface Props { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }
export default async function AdministrationPage({ searchParams }: Props) {
  const context = await ownerDemoPageContext(searchParams, "/administration"); const { current } = context;
  const role = current.policy.membership?.role; if (role !== "primary_owner" && role !== "partner") redirect("/");
  const tenantId = current.policy.tenantId;
  if (tenantId === undefined) redirect("/");
  let data: Awaited<ReturnType<typeof readOwnerDemoAdministration>>;
  try { data = await readOwnerDemoAdministration(tenantId); }
  catch (error) {
    if (!isOwnerDemoManifestError(error)) throw error;
    return <OwnerDemoShell {...context} active="administration" path="/administration"><div className="page-title"><p className="eyebrow">Administration</p><h1>People and access</h1><p>Administration stays inside the selected business.</p></div><section className="workspace-panel" role="alert"><h2>Demo data unavailable</h2><p>{error.userMessage}</p></section></OwnerDemoShell>;
  }
  if (data === null) return <OwnerDemoShell {...context} active="administration" path="/administration"><div className="page-title"><p className="eyebrow">Administration</p><h1>People and access</h1><p>Administration stays inside the selected business.</p></div><section className="workspace-panel"><h2>No administration scenario for this business</h2><p>This second fictional tenant exists for nondisclosure checks. It does not expose Harbor Lantern people, grants, assignments, or support access.</p></section></OwnerDemoShell>;
  const welcomeAvailable = !data.memberships.some((item) => item.userId === welcomeId);
  return <OwnerDemoShell {...context} active="administration" path="/administration"><div className="page-title"><p className="eyebrow">Administration</p><h1>People and access</h1><p>Memberships, location assignments, delegated permissions, and support access remain independently authorized.</p></div>
    <AdministrationActions {...data} welcomeUserId={welcomeAvailable ? welcomeId : null} canManage={true}
      canApproveSupport={current.session.session.authMethod === "passkey"} /></OwnerDemoShell>;
}
