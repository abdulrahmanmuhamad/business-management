"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

type Assignment = { id: string; local_date: string; starts_at: string; ends_at: string; location_label: string; responsibilities: readonly string[]; state: string };
type AssignmentPage = { items: Assignment[]; next_cursor: string | null };
type Coverage = { id: string; version: number; startsAt: string; endsAt: string; status: string; label: string };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init); const body = await response.json().catch(() => null) as { message?: string } | null;
  if (!response.ok) throw new Error(body?.message ?? `Request failed (${response.status})`); return body as T;
}
const headers = () => ({ "content-type": "application/json", "idempotency-key": crypto.randomUUID() });

export function ScheduleWorkspace({ locationId, employeeView, canMutate, employeeMembershipId, timezone, coverage, initialAssignments }: {
  readonly locationId: string; readonly employeeView: boolean; readonly canMutate: boolean;
  readonly employeeMembershipId: string | null; readonly timezone: string; readonly coverage: readonly Coverage[];
  readonly initialAssignments: readonly Assignment[];
}) {
  const [page, setPage] = useState<{ loading: true } | { error: string } | { data: AssignmentPage }>(
    initialAssignments.length > 0 && !employeeView ? { data: { items: [...initialAssignments], next_cursor: null } } : { loading: true }
  );
  const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
  const endpoint = employeeView ? "/api/v1/me/schedule" : `/api/v1/locations/${locationId}/assignments`;
  const load = useCallback(async (cursor?: string) => { try {
    setPage({ data: await api(`${endpoint}?limit=8${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) });
  } catch (error) { setPage({ error: error instanceof Error ? error.message : "Schedule unavailable." }); } }, [endpoint]);
  useEffect(() => {
    if (initialAssignments.length > 0 && !employeeView) return;
    let active = true;
    void api<AssignmentPage>(`${endpoint}?limit=8`).then((data) => { if (active) setPage({ data }); },
      (error: unknown) => { if (active) setPage({ error: error instanceof Error ? error.message : "Schedule unavailable." }); });
    return () => { active = false; };
  }, [employeeView, endpoint, initialAssignments]);

  async function publishWeek() {
    if (employeeMembershipId === null) return; setBusy(true); setMessage("");
    try {
      const template = await api<{ id: string }>(`/api/v1/locations/${locationId}/shift-templates`, { method: "POST", headers: headers(), body: JSON.stringify({
        name: `Presentation shift ${new Date().toLocaleTimeString()}`, local_start: "08:00", local_end: "16:00", end_day_offset: 0,
        grace_before_minutes: 30, grace_after_minutes: 60
      }) });
      const start = new Date(); start.setDate(start.getDate() + 7); const end = new Date(start); end.setDate(end.getDate() + 6);
      const from = start.toISOString().slice(0,10), through = end.toISOString().slice(0,10);
      const weekday = start.getUTCDay() || 7;
      const draft = await api<{ id: string; version: number }>(`/api/v1/locations/${locationId}/schedules`, { method: "POST", headers: headers(), body: JSON.stringify({
        from_date: from, through_date: through, timezone, assignments: [{ subject_membership_id: employeeMembershipId, shift_template_id: template.id, weekdays: [weekday] }]
      }) });
      await api(`/api/v1/locations/${locationId}/schedules/${draft.id}/publish`, { method: "POST", headers: headers(), body: JSON.stringify({ expected_version: draft.version }) });
      setMessage("Next week’s schedule was published."); await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Unable to publish the schedule."); }
    finally { setBusy(false); }
  }

  async function createCoverage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (employeeMembershipId === null) return; setBusy(true); setMessage(""); const data = new FormData(event.currentTarget);
    try { await api(`/api/v1/locations/${locationId}/coverage-grants`, { method: "POST", headers: headers(), body: JSON.stringify({
      subject_membership_id: employeeMembershipId, starts_at: new Date(String(data.get("starts"))).toISOString(),
      ends_at: new Date(String(data.get("ends"))).toISOString(), actions: ["view","create"], fields: ["operations.*"]
    }) }); setMessage("Temporary coverage was created. Refresh to see its current state."); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Unable to create coverage."); }
    finally { setBusy(false); }
  }

  async function revoke(item: Coverage) { setBusy(true); setMessage(""); try {
    await api(`/api/v1/locations/${locationId}/coverage-grants/${item.id}/revoke`, { method: "POST", headers: headers(), body: JSON.stringify({ expected_version: item.version, notes: "Revoked during Owner Demo" }) });
    setMessage("Temporary coverage was revoked. Refresh to update the timeline.");
  } catch (error) { setMessage(error instanceof Error ? error.message : "Unable to revoke coverage."); } finally { setBusy(false); } }

  return <div className="workspace-stack"><p className="action-message" role="status">{message}</p>
    <section className="workspace-panel"><div className="workspace-panel__heading"><div><p className="eyebrow">Monday–Sunday</p><h2>{employeeView ? "My published schedule" : "Published schedule"}</h2></div><span className="status-chip">Not proof of presence</span></div>
      {"loading" in page ? <div className="skeleton">Loading schedule…</div> : "error" in page ? <div className="error-state" role="alert"><strong>Schedule unavailable</strong><p>{page.error}</p><button onClick={() => void load()}>Try again</button></div> : page.data.items.length === 0 ? <div className="demo-empty">No published shifts are available.</div> : <div className="schedule-list">{page.data.items.map((item) => <article key={item.id}><time dateTime={item.local_date}>{new Date(`${item.local_date}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}</time><div><strong>{new Date(item.starts_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}–{new Date(item.ends_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</strong><span>{item.location_label} · {item.responsibilities.join(", ") || "General shift"}</span></div><span className="status-chip">{item.state}</span></article>)}</div>}
      {"data" in page && page.data.next_cursor ? <button className="secondary-button" onClick={() => void load(page.data.next_cursor ?? undefined)}>Next shifts</button> : null}
      {!employeeView && canMutate ? <button className="primary-action" disabled={busy || employeeMembershipId === null} onClick={() => void publishWeek()}>Create template and publish next week</button> : null}
    </section>
    {!employeeView ? <section className="workspace-panel"><div className="workspace-panel__heading"><div><p className="eyebrow">Bounded access</p><h2>Temporary coverage</h2></div></div>
      <div className="coverage-timeline">{coverage.map((item) => <article key={item.id}><span className={`coverage-dot coverage-dot--${item.status}`} /><div><strong>{item.label}</strong><span>{new Date(item.startsAt).toLocaleString()} → {new Date(item.endsAt).toLocaleString()}</span></div><span className="status-chip">{item.status}</span>{canMutate && item.status === "current" ? <button disabled={busy} onClick={() => void revoke(item)}>Revoke</button> : null}</article>)}</div>
      {canMutate ? <form className="compact-form" onSubmit={(event) => void createCoverage(event)}><h3>Create temporary coverage</h3><label>Starts<input name="starts" type="datetime-local" required /></label><label>Ends<input name="ends" type="datetime-local" required /></label><button disabled={busy || employeeMembershipId === null}>Create coverage</button></form> : <p className="read-only-note">READ ONLY support can review coverage but cannot change it.</p>}
    </section> : null}
  </div>;
}
