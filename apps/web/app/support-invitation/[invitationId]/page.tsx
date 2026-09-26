import { redirect } from "next/navigation";
import { authenticatedContext } from "../../../lib/server-context";
import { RedeemInvitationClient } from "./redeem-invitation-client";
export default async function SupportInvitationPage({params}:{params:Promise<{invitationId:string}>}){const current=await authenticatedContext();if(!current)redirect("/sign-in");if(!current.policy.pending||!current.policy.platformAdministrator)redirect("/");const {invitationId}=await params;return <main className="page-card pending-shell"><p className="eyebrow">Support invitation</p><h1>Request scoped support access</h1><p>Redeeming submits the exact invitation scope for separate owner approval. It does not activate business-data access.</p><RedeemInvitationClient invitationId={invitationId}/></main>}
