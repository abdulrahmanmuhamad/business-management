"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, apiGet, apiSend, idempotencyKey, type ApiRecord } from "../module-client-utils";

export function EnrollmentInvitationsClient() {
  const [items, setItems] = useState<readonly ApiRecord[]>([]);
  const [link, setLink] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pendingRotation = useRef(new Map<string, string>());
  async function load() {
    const result = await apiGet<{ items: ApiRecord[] }>("/api/v1/enrollment-invitations");
    setItems(result.items ?? []);
  }
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, []);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setLink(""); setMessage("");
    const form = new FormData(event.currentTarget);
    try {
      const result = await apiSend<ApiRecord>("/api/v1/enrollment-invitations", "POST", {
        email: String(form.get("email") ?? "").trim(), role: String(form.get("role")),
        expiresInHours: Number(form.get("expiry"))
      }, idempotencyKey("user-enrollment-create"));
      setLink(`${window.location.origin}${String(result.redeem_url ?? "")}`);
      setMessage("Invitation created. This private link is shown once.");
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Invitation could not be created."); }
    finally { setBusy(false); }
  }
  async function action(item: ApiRecord, operation: "revoke" | "rotate") {
    setBusy(true); setLink(""); setMessage("");
    try {
      const commandId = `${String(item.id)}:${Number(item.version)}`;
      const replacementSecret = pendingRotation.current.get(commandId) ?? (() => {
        const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
        return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
      })();
      if (operation === "rotate") pendingRotation.current.set(commandId, replacementSecret);
      await apiSend<ApiRecord>(`/api/v1/enrollment-invitations/${String(item.id)}/${operation}`, "POST",
        operation === "rotate" ? { expectedVersion: Number(item.version), expiresInHours: 24, replacementSecret } : { expectedVersion: Number(item.version) },
        idempotencyKey(`user-enrollment-${operation}`));
      if (operation === "rotate") { setLink(`${window.location.origin}/enroll#token=${encodeURIComponent(replacementSecret)}`); pendingRotation.current.delete(commandId); }
      setMessage(operation === "rotate" ? "Invitation rotated. The previous link is invalid." : "Invitation revoked.");
      await load();
    } catch (error) {
      if (operation === "rotate" && error instanceof ApiRequestError && error.status < 500) pendingRotation.current.delete(`${String(item.id)}:${Number(item.version)}`);
      setMessage(error instanceof Error ? error.message : "Invitation could not be updated.");
    }
    finally { setBusy(false); }
  }
  return <section className="module-card" aria-labelledby="user-enrollment-heading">
    <p className="module-eyebrow">Controlled enrollment</p><h2 id="user-enrollment-heading">Invite New User</h2>
    <p>Invite an exact recipient. Membership activates only after that recipient verifies the email and redeems this link.</p>
    <form className="module-form" onSubmit={(event) => void create(event)}>
      <label className="form-field"><span>Exact recipient email</span><input name="email" type="email" required maxLength={254} autoComplete="off" /></label>
      <label className="form-field"><span>Intended tenant role</span><select name="role"><option value="employee">Employee</option><option value="manager">Manager</option><option value="partner">Partner</option></select></label>
      <label className="form-field"><span>Expires after</span><select name="expiry" defaultValue="24"><option value="1">1 hour</option><option value="24">24 hours</option><option value="72">3 days</option><option value="168">7 days</option></select></label>
      <button className="module-button" disabled={busy}>Create Invitation</button>
    </form>
    {link ? <div className="module-form"><label className="form-field"><span>Private invitation link — copy now</span><input value={link} readOnly /></label><button className="module-button module-button--secondary" type="button" onClick={() => void navigator.clipboard.writeText(link)}>Copy Link</button></div> : null}
    {message ? <p className="module-message" role="status">{message}</p> : null}
    <h3>Pending Invitations</h3>
    {items.length === 0 ? <p className="empty-inline">No invitations.</p> : <div className="record-list">{items.map((item) =>
      <div className="record-row record-row--static" key={String(item.id)}><span><strong>{String(item.recipient_label)}</strong><small>{String(item.intended_role)} · {String(item.state)} · expires {String(item.expires_at)}</small></span>
        {item.state === "pending" ? <span className="button-cluster"><button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void action(item, "rotate")}>Rotate Link</button><button className="module-button module-button--danger" type="button" disabled={busy} onClick={() => void action(item, "revoke")}>Revoke</button></span> : <span>{String(item.state)}</span>}</div>)}</div>}
    <p className="field-note">Location assignment and delegated permissions are separate owner actions after redemption.</p>
  </section>;
}
