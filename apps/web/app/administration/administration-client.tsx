"use client";

import { useState, type FormEvent } from "react";
import { apiSend, idleState, idempotencyKey, toInstant, type ApiState } from "../module-client-utils";

interface AdministrationClientProps {
  readonly locationId: string;
  readonly locationName: string;
}

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

export function AdministrationClient({ locationId, locationName }: AdministrationClientProps) {
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);

  async function run(event: FormEvent<HTMLFormElement>, label: string, path: string, method: "POST" | "PATCH", build: (form: FormData) => unknown) {
    event.preventDefault();
    setBusy(true);
    try {
      await apiSend(path, method, build(new FormData(event.currentTarget)), idempotencyKey(label.toLowerCase().replace(/\s+/gu, "-")));
      setStatus({ tone: "success", message: `${label} saved.` });
      event.currentTarget.reset();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : `${label} failed.` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="admin-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="admin-heading">Access And Support Administration</h1>
        <p>Membership, location assignment, permission and support grant actions use restricted APIs. Several backend dependencies still lack ordinary-user search selectors.</p>
      </section>
      <Notice state={status} />

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void run(event, "Membership", "/api/v1/memberships", "POST", (form) => ({
          userId: String(form.get("user_id") ?? ""),
          role: String(form.get("role") ?? "employee")
        }))}>
          <h2>Add Membership</h2>
          <Field label="User ID"><input name="user_id" /></Field>
          <Field label="Role"><select name="role"><option value="employee">Employee</option><option value="manager">Manager</option><option value="partner">Partner</option></select></Field>
          <button className="module-button" disabled={busy} type="submit">Add Membership</button>
          <p className="field-note">User invitation/search is not exposed by the current frontend API set.</p>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void run(event, "Location assignment", "/api/v1/location-assignments", "POST", (form) => ({
          membershipId: String(form.get("membership_id") ?? ""),
          locationId,
          role: String(form.get("role") ?? "employee"),
          activeFrom: String(form.get("active_from") ?? ""),
          activeUntil: String(form.get("active_until") || "") || undefined
        }))}>
          <h2>Assign Location</h2>
          <Field label="Membership ID"><input name="membership_id" /></Field>
          <Field label="Location role"><select name="role"><option value="employee">Employee</option><option value="manager">Manager</option></select></Field>
          <Field label="Active from"><input name="active_from" type="date" /></Field>
          <Field label="Active until"><input name="active_until" type="date" /></Field>
          <button className="module-button" disabled={busy} type="submit">Assign Location</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void run(event, "Permission grant", "/api/v1/permission-grants", "POST", (form) => ({
          subjectMembershipId: String(form.get("membership_id") ?? ""),
          grant: {
            locationId,
            feature: String(form.get("feature") ?? "operations"),
            actions: String(form.get("actions") ?? "view").split(",").map((item) => item.trim()).filter(Boolean),
            fields: String(form.get("fields") ?? "operations.*").split(",").map((item) => item.trim()).filter(Boolean),
            canDelegate: form.get("can_delegate") === "on"
          }
        }))}>
          <h2>Delegate Permission</h2>
          <Field label="Subject membership ID"><input name="membership_id" /></Field>
          <Field label="Feature"><select name="feature"><option value="operations">Operations</option><option value="schedules">Schedules</option><option value="payroll">Payroll</option><option value="evidence">Evidence</option></select></Field>
          <Field label="Actions comma-list"><input name="actions" defaultValue="view,create" /></Field>
          <Field label="Fields comma-list"><input name="fields" defaultValue="operations.*" /></Field>
          <label className="toggle-field"><input name="can_delegate" type="checkbox" /> <span>Can delegate</span></label>
          <button className="module-button" disabled={busy} type="submit">Delegate Permission</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void run(event, "Support request", "/api/v1/support-grants", "POST", (form) => {
          const starts = toInstant(String(form.get("starts_at") ?? "")), ends = toInstant(String(form.get("ends_at") ?? ""));
          return {
            administrator_id: String(form.get("administrator_id") ?? ""),
            location_ids: [locationId],
            actions: String(form.get("actions") ?? "view").split(",").map((item) => item.trim()).filter(Boolean),
            fields: String(form.get("fields") ?? "operations.*").split(",").map((item) => item.trim()).filter(Boolean),
            starts_at: starts ?? "",
            ends_at: ends ?? "",
            notes: String(form.get("notes") ?? ""),
            mode: String(form.get("mode") ?? "READ_ONLY"),
            record_types: String(form.get("record_types") ?? "operations").split(",").map((item) => item.trim()).filter(Boolean)
          };
        })}>
          <h2>Request Support Grant</h2>
          <Field label="Administrator ID"><input name="administrator_id" /></Field>
          <Field label="Starts"><input name="starts_at" type="datetime-local" /></Field>
          <Field label="Ends"><input name="ends_at" type="datetime-local" /></Field>
          <Field label="Mode"><select name="mode"><option value="READ_ONLY">Read only</option><option value="FULL">Full</option></select></Field>
          <Field label="Actions"><input name="actions" defaultValue="view" /></Field>
          <Field label="Fields"><input name="fields" defaultValue="operations.*" /></Field>
          <Field label="Record types"><input name="record_types" defaultValue="operations" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Request Support</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void run(event, "Support approval", `/api/v1/support-grants/${String(new FormData(event.currentTarget).get("grant_id") ?? "")}/approval`, "POST", (form) => {
          const starts = toInstant(String(form.get("starts_at") ?? "")), ends = toInstant(String(form.get("ends_at") ?? ""));
          return {
            expected_version: Number(form.get("expected_version") ?? 0),
            starts_at: starts ?? "",
            ends_at: ends ?? "",
            actions: String(form.get("actions") ?? "view").split(",").map((item) => item.trim()).filter(Boolean),
            fields: String(form.get("fields") ?? "operations.*").split(",").map((item) => item.trim()).filter(Boolean),
            mode: String(form.get("mode") ?? "READ_ONLY"),
            record_types: String(form.get("record_types") ?? "operations").split(",").map((item) => item.trim()).filter(Boolean)
          };
        })}>
          <h2>Approve Or Extend Support</h2>
          <Field label="Grant ID"><input name="grant_id" /></Field>
          <Field label="Expected version"><input name="expected_version" inputMode="numeric" /></Field>
          <Field label="Starts"><input name="starts_at" type="datetime-local" /></Field>
          <Field label="Ends"><input name="ends_at" type="datetime-local" /></Field>
          <Field label="Mode"><select name="mode"><option value="READ_ONLY">Read only</option><option value="FULL">Full</option></select></Field>
          <Field label="Actions"><input name="actions" defaultValue="view" /></Field>
          <Field label="Fields"><input name="fields" defaultValue="operations.*" /></Field>
          <Field label="Record types"><input name="record_types" defaultValue="operations" /></Field>
          <button className="module-button" disabled={busy} type="submit">Approve Support</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void run(event, "Support revocation", `/api/v1/support-grants/${String(new FormData(event.currentTarget).get("grant_id") ?? "")}/revoke`, "POST", (form) => ({
          expected_version: Number(form.get("expected_version") ?? 0),
          notes: String(form.get("notes") ?? "")
        }))}>
          <h2>Revoke Support</h2>
          <Field label="Grant ID"><input name="grant_id" /></Field>
          <Field label="Expected version"><input name="expected_version" inputMode="numeric" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button module-button--danger" disabled={busy} type="submit">Revoke Grant</button>
        </form>
      </div>
    </div>
  );
}
