import { BusinessShell } from "../business-shell";
import { AccountantsClient } from "./accountants-client";
import { canManageAccountants } from "../../lib/accountant-http";
import "../accountant/accountant.css";

interface AccountantsPageProps { readonly searchParams: Promise<{ readonly location?: string | readonly string[] }> }

/** Accountants (owner, 19 Nov 2026): invite an accountant, choose where he can look and what he can open. */
export default async function AccountantsPage({ searchParams }: AccountantsPageProps) {
  return <BusinessShell active="people" searchParams={searchParams}>{({ current }) => canManageAccountants(current.policy)
    ? <AccountantsClient key={`${current.session.user.id}:${current.policy.tenantId ?? ""}`} />
    : <section className="module-hero module-hero--warning"><h1>Accountants</h1><p>Only the owner manages accountants.</p></section>}</BusinessShell>;
}
