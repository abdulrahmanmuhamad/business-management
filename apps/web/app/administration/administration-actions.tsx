"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

type Membership = { id: string; userId: string; name: string; email: string; role: string; status: string; version: number; protectedPrimary: boolean };
type Assignment = { id: string; membershipId: string; locationId: string; locationName: string; role: string; status: string; version: number; activeFrom: string };
type Grant = { id: string; membershipId: string; name: string; feature: string; actions: string[]; version: number; revoked: boolean };
type Support = { id: string; administrator: string; mode: "READ_ONLY" | "FULL"; status: string; version: number; startsAt: string; endsAt: string; actions: string[]; fields: string[]; recordTypes: string[] };

async function call(url: string, method: string, body: Record<string, unknown>) {
  const response = await fetch(url, { method, headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) });
  const value = await response.json().catch(() => null) as { message?: string; error?: string } | null;
  if (!response.ok) throw new Error(value?.message ?? value?.error?.replaceAll("_", " ") ?? `Request failed (${response.status})`);
}

export function AdministrationActions({ memberships, assignments, grants, support, locations, welcomeUserId, canManage, canApproveSupport }: {
  readonly memberships: readonly Membership[]; readonly assignments: readonly Assignment[]; readonly grants: readonly Grant[];
  readonly support: readonly Support[]; readonly locations: readonly { id: string; name: string }[];
  readonly welcomeUserId: string | null; readonly canManage: boolean; readonly canApproveSupport: boolean;
}) {
  const router = useRouter(); const [busy, setBusy] = useState(false); const [message, setMessage] = useState("");
  async function perform(action: () => Promise<void>, success: string) { setBusy(true); setMessage(""); try { await action(); setMessage(success); router.refresh(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "The change could not be saved."); } finally { setBusy(false); } }
  async function addMember(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const data = new FormData(event.currentTarget); if (!welcomeUserId) return;
    await perform(() => call("/api/v1/memberships", "POST", { userId: welcomeUserId, role: String(data.get("role")) }), "Pending user added to the business."); }
  async function addAssignment(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const data = new FormData(event.currentTarget);
    await perform(() => call("/api/v1/location-assignments", "POST", { membershipId: String(data.get("membership")), locationId: String(data.get("location")), role: String(data.get("role")), activeFrom: new Date().toISOString().slice(0,10) }), "Location assignment created."); }
  async function addGrant(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const data = new FormData(event.currentTarget);
    await perform(() => call("/api/v1/permission-grants", "POST", { subjectMembershipId: String(data.get("membership")), grant: { locationId: String(data.get("location")), feature: String(data.get("feature")), actions: ["view","create"], fields: [String(data.get("feature")) === "operations" ? "operations.*" : "*"], canDelegate: false } }), "Delegated permission created."); }
  const activeMembers = memberships.filter((item) => !item.protectedPrimary && item.status === "active");
  return <div className="workspace-stack"><p className="action-message" role="status">{message}</p>
    <section className="workspace-panel"><div className="workspace-panel__heading"><div><p className="eyebrow">People</p><h2>Memberships</h2></div></div>
      <div className="record-list">{memberships.map((member) => <article key={member.id}><div><strong>{member.name}</strong><span>{member.email} · {member.role.replaceAll("_", " ")}</span></div><span className="status-chip">{member.status}</span>{member.protectedPrimary ? <p>Protected primary owner — role and removal controls are unavailable.</p> : canManage && member.status === "active" ? <button disabled={busy} onClick={() => void perform(() => call(`/api/v1/memberships/${member.id}`, "PATCH", { role: member.role, status: "suspended", expectedVersion: member.version }), `${member.name} suspended.`)}>Suspend</button> : null}</article>)}</div>
      {canManage && welcomeUserId ? <form className="compact-form" onSubmit={(event) => void addMember(event)}><h3>Add the pending demo user</h3><label>Role<select name="role"><option value="employee">Employee</option><option value="manager">Manager</option><option value="partner">Partner</option></select></label><button disabled={busy}>Create membership</button></form> : null}
    </section>
    <section className="workspace-panel"><div className="workspace-panel__heading"><div><p className="eyebrow">Location access</p><h2>Assignments</h2></div></div>
      <div className="record-list compact">{assignments.map((item) => <article key={item.id}><div><strong>{memberships.find((member) => member.id === item.membershipId)?.name ?? "Team member"}</strong><span>{item.locationName} · {item.role}</span></div><span className="status-chip">{item.status}</span></article>)}</div>
      {canManage && activeMembers.length > 0 ? <form className="compact-form" onSubmit={(event) => void addAssignment(event)}><h3>Assign a location</h3><label>Person<select name="membership">{activeMembers.map((member) => <option value={member.id} key={member.id}>{member.name}</option>)}</select></label><label>Location<select name="location">{locations.map((location) => <option value={location.id} key={location.id}>{location.name}</option>)}</select></label><label>Assignment role<select name="role"><option value="employee">Employee</option><option value="manager">Manager</option></select></label><button disabled={busy}>Create assignment</button></form> : null}
    </section>
    <section className="workspace-panel"><div className="workspace-panel__heading"><div><p className="eyebrow">Delegation</p><h2>Permission grants</h2></div></div>
      <div className="record-list compact">{grants.filter((grant) => !grant.revoked).map((grant) => <article key={grant.id}><div><strong>{grant.name}</strong><span>{grant.feature} · {grant.actions.join(", ")}</span></div>{canManage ? <button disabled={busy} onClick={() => void perform(() => call(`/api/v1/permission-grants/${grant.id}/revoke`, "POST", { expectedVersion: grant.version }), "Permission revoked.")}>Revoke</button> : null}</article>)}</div>
      {canManage && activeMembers.length > 0 ? <form className="compact-form" onSubmit={(event) => void addGrant(event)}><h3>Delegate a permission</h3><label>Person<select name="membership">{activeMembers.map((member) => <option value={member.id} key={member.id}>{member.name}</option>)}</select></label><label>Location<select name="location">{locations.map((location) => <option value={location.id} key={location.id}>{location.name}</option>)}</select></label><label>Area<select name="feature"><option value="operations">Operations</option><option value="schedules">Schedules</option><option value="evidence">Evidence</option></select></label><button disabled={busy}>Create grant</button></form> : null}
    </section>
    <section className="workspace-panel"><div className="workspace-panel__heading"><div><p className="eyebrow">Platform help</p><h2>Support access</h2></div><span className="status-chip">No impersonation</span></div>
      <div className="record-list">{support.map((item) => <article key={item.id}><div><strong>{item.administrator}</strong><span>{item.mode.replace("_", " ")} · expires {new Date(item.endsAt).toLocaleString()}</span></div><span className="status-chip">{item.status}</span>{canManage && canApproveSupport && item.status === "requested" ? <button disabled={busy} onClick={() => void perform(() => call(`/api/v1/support-grants/${item.id}/approval`, "POST", { expected_version: item.version, starts_at: new Date().toISOString(), ends_at: new Date(Date.now()+3600000).toISOString(), actions: item.actions, fields: item.fields, mode: item.mode, record_types: item.recordTypes }), "Support request approved.")}>Approve for 1 hour</button> : null}{canManage && canApproveSupport && item.status === "approved" ? <button disabled={busy} onClick={() => void perform(() => call(`/api/v1/support-grants/${item.id}/approval`, "POST", { expected_version: item.version, starts_at: item.endsAt, ends_at: new Date(new Date(item.endsAt).getTime()+7200000).toISOString(), actions: item.actions, fields: item.fields, mode: item.mode, record_types: item.recordTypes }), "Support access extended.")}>Extend 2 hours</button> : null}{canManage && item.status === "approved" ? <button disabled={busy} onClick={() => void perform(() => call(`/api/v1/support-grants/${item.id}/revoke`, "POST", { expected_version: item.version, notes: "Revoked in Owner Demo" }), "Support access revoked.")}>Revoke</button> : null}{canManage && !canApproveSupport && item.status !== "revoked" ? <p>Approval and extension require an independent passkey sign-in.</p> : null}</article>)}</div>
    </section>
  </div>;
}
