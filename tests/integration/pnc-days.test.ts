import * as db from "@bm/database";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pncFixture } from "../support/pnc-ingestion-fixture.js";

// Owner, 14 Nov 2026: PNC by day. Each receipt (10 PM to 10 PM, named by Period Ended) is filed automatically when the
// photo is read, matching or not; a difference notifies; managers write a reason; after two unreadable photos the
// uploader sends one to the managers, who type the total.
if (existsSync(".env")) process.loadEnvFile(".env");
const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker = db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => {
  // Settle this suite's capture jobs so no other suite consumes them as its own image work.
  try { while ((await db.processOnePncFoundationJob(worker)).status !== "idle") { /* drain */ } }
  finally { await Promise.all([runtime.end(), inspector.end(), worker.end()]); }
});

type Fixture = Awaited<ReturnType<typeof pncFixture>>;
let f: Fixture, employee = { session: "", relation: "", membership: "", user: "" }, other = { session: "", relation: "", membership: "", user: "" };
// New York: the receipt for 14 Oct 2026 covers 13 Oct 10 PM (02:00Z on the 14th) to 14 Oct 10 PM (02:00Z on the 15th).
const startsAt = "2026-10-14T02:00:00.000Z", endsAt = "2026-10-15T02:00:00.000Z";

async function asExecutor<T>(tenant: string, action: (client: db.TenantClient) => Promise<T>): Promise<T> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await client.query("SET LOCAL ROLE bm_queue_executor");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function session(user: string): Promise<string> {
  const id = randomUUID();
  await runtime.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [id, user, randomUUID().replaceAll("-", ""), f.tenant]);
  return id;
}
async function person(name: string) {
  const user = await db.provisionIdentity(runtime, { email: `pnc-days-${randomUUID()}@example.test`, name, emailVerified: true });
  const membership = await db.addTenantMembership(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  const relation = await db.assignLocation(runtime, { tenantId: f.tenant, actorUserId: f.actor, membershipId: membership, locationId: f.location, role: "employee",
    activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { session: await session(user), relation, membership, user };
}
const photo = async () => f.evidence();
const submit = (sessionId: string) => photo().then((evidenceId) =>
  db.submitPncReceipt(runtime, { sessionId, locationId: f.location, evidenceId, evidenceVersion: 1, key: randomUUID() }));

/** Records a reading exactly as the photo reader's settlement does (extraction, then the service revision). */
async function read(receipt: db.PncReceipt, total: string | null, options: { site?: string; reasons?: string[]; starts?: string | null; ends?: string | null;
  cashiers?: { name: string; minor_units: string }[] } = {}) {
  const site = options.site ?? "BELC2";
  const fields = { report_identifier: "D002679", machine_identifier: site, starts_at: options.starts === undefined ? startsAt : options.starts,
    ends_at: options.ends === undefined ? endsAt : options.ends, total: total === null ? null : { currency: "USD", minor_units: total },
    coverage_evidence: { claim: "UNRESOLVED", source_machine_identifiers: [site], source_statement: null } };
  await asExecutor(f.tenant, async (c) => {
    const row = await c.query<{ candidate_id: string }>("SELECT candidate_id FROM bm.pnc_receipts WHERE tenant_id=$1 AND id=$2", [f.tenant, receipt.id]);
    const candidate = row.rows[0]?.candidate_id;
    const job = await c.query<{ id: string }>("SELECT id FROM bm.durable_jobs WHERE tenant_id=$1 AND dedup_key=$2", [f.tenant, `candidate:${candidate}:foundation:v1`]);
    await c.query("INSERT INTO bm.pnc_image_extractions VALUES($1,$2,$3,$4,clock_timestamp())", [f.tenant, candidate, job.rows[0]?.id,
      JSON.stringify({ fields, field_evidence: [], safe_serial: "UG27867", raw_text: "synthetic", reasons: [], cashiers: options.cashiers ?? [] })]);
    await c.query(`INSERT INTO bm.pnc_candidate_revisions SELECT r.tenant_id,r.candidate_id,r.version+1,'needs_attention',$3::jsonb,'[]'::jsonb,$4::text[],
        md5('bm:pnc:service:test-worker')::uuid,'service',NULL,'pnc-day-report-rapidocr-v1',r.schema_version,gen_random_uuid(),NULL,clock_timestamp()
      FROM bm.pnc_candidate_revisions r WHERE r.tenant_id=$1 AND r.candidate_id=$2 AND r.status='queued'`,
      [f.tenant, candidate, JSON.stringify(fields), ["source_review_required", ...(options.reasons ?? [])]]);
  });
  return db.readPncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: receipt.id });
}
const drop = (sessionId: string, cents: string, at: string) => db.createSafeDrop(runtime, { sessionId, locationId: f.location, occurredAt: at,
  category: "PNC Safe", pncMachineId: null, amount: { currency: "USD", minorUnits: cents }, idempotencyKey: randomUUID() });
const notices = async (sessionId: string) => (await db.listPersonalNotifications(runtime, { sessionId })).items;
const month = (sessionId: string, value = "2026-10") => db.readPncMonth(runtime, { sessionId, locationId: f.location, month: value });
const dayOf = (data: db.PncMonth, date: string) => data.days.find((d) => d.date === date);
// Migration 213: a reason is saved against the day's comparison (the exact inputs the page showed).
const comparisonOf = async (date: string) => (await db.readPncDay(runtime, { sessionId: f.sessionId, supportGrantId: null, locationId: f.location, date })).comparison;

beforeAll(async () => {
  f = await pncFixture(runtime, inspector, db, { timezone: "America/New_York" });
  employee = await person("Ahmed"); other = await person("Taz");
  // Ahmed works now on a shift that sends the PNC report; Taz works now without that duty.
  const start = Math.floor(Date.now() / 60_000) * 60_000 - 60 * 60_000, end = start + 120 * 60_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
  const local = (ms: number) => new Date(ms - 5 * 3_600_000).toISOString().slice(0, 19);
  const draft = await db.createScheduleVersion(runtime, { sessionId: f.sessionId, locationId: f.location, label: "Synthetic PNC", idempotencyKey: randomUUID() });
  await db.publishScheduleVersion(runtime, { sessionId: f.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    idempotencyKey: randomUUID(), assignments: [[employee.relation, ["operations", "pnc_report"]], [other.relation, ["operations"]]].map(([relation, duties]) => ({
      employeeLocationId: relation as string, localDate: local(start).slice(0, 10), localStartAt: local(start), localEndAt: local(end),
      resolvedStartAt: iso(start), resolvedEndAt: iso(end), startUtcOffsetSeconds: -5 * 3600, endUtcOffsetSeconds: -5 * 3600,
      responsibilities: duties as string[], overlapApproved: false })) });
});

describe("PNC by day", () => {
  it("needs the owner's setup first, then takes the Site Name and serial without a mapping photo", async () => {
    await expect(submit(f.sessionId)).rejects.toMatchObject({ constraint: "pnc_setup_required" });
    const before = await db.readPncSetup(runtime, { sessionId: f.sessionId, locationId: f.location });
    expect(before).toMatchObject({ site_name: null, owner: true, version: 1 });
    await expect(db.savePncSetup(runtime, { sessionId: employee.session, locationId: f.location, expectedVersion: 1, siteName: "BELC2", safeSerial: "", cashiers: [] }))
      .rejects.toMatchObject({ code: "BM404" });
    await db.savePncSetup(runtime, { sessionId: f.sessionId, locationId: f.location, expectedVersion: 1, siteName: " belc2 ", safeSerial: "ug27867",
      cashiers: [{ name: "AHMED", membership_id: employee.membership }, { name: "TAZ", membership_id: other.membership }] });
    const after = await db.readPncSetup(runtime, { sessionId: f.sessionId, locationId: f.location });
    expect(after).toMatchObject({ site_name: "BELC2", safe_serial: "UG27867", version: 2 });
    expect(after.cashiers).toEqual([{ name: "AHMED", membership_id: employee.membership }, { name: "TAZ", membership_id: other.membership }]);
    await expect(db.savePncSetup(runtime, { sessionId: f.sessionId, locationId: f.location, expectedVersion: 1, siteName: "BELC2", safeSerial: "", cashiers: [] }))
      .rejects.toMatchObject({ constraint: "pnc_setup_version" });
  });

  it("lets employees upload only during a shift that sends the PNC report", async () => {
    await expect(submit(other.session)).rejects.toMatchObject({ constraint: "pnc_receipt_not_your_shift" });
    const mine = await month(employee.session);
    expect(mine).toMatchObject({ manage: false, can_upload: true, setup: true, days: [] });
    expect((await month(other.session)).can_upload).toBe(false);
  });

  it("saves a matching receipt automatically, with no notice", async () => {
    await drop(f.sessionId, "100000", "2026-10-14T03:30:00Z"); // 13 Oct 11:30 PM: belongs to the 14 Oct receipt
    await drop(f.sessionId, "776000", "2026-10-14T20:00:00Z");
    await drop(f.sessionId, "5000", "2026-10-15T02:00:00Z"); // exactly 10 PM on the 14th: the 15th
    const receipt = await submit(employee.session);
    expect(receipt).toMatchObject({ state: "reading", submitted_by: "Ahmed" });
    const saved = await read(receipt, "876000", { cashiers: [{ name: "AHMED", minor_units: "130000" }, { name: "TAZ", minor_units: "746000" }] });
    expect(saved).toMatchObject({ state: "saved", receipt_date: "2026-10-14", total_cents: 876000, report_number: "D002679",
      cashiers: [{ name: "AHMED", cents: 130000 }, { name: "TAZ", cents: 746000 }] });
    const data = await month(f.sessionId);
    expect(dayOf(data, "2026-10-14")).toMatchObject({ status: "matched", drops_cents: 876000, difference_cents: 0, receipt: { total_cents: 876000 } });
    expect(dayOf(data, "2026-10-15")).toMatchObject({ status: "no_receipt", drops_cents: 5000 });
    expect((await notices(f.sessionId)).filter((n) => ["pnc_issue", "source_failure"].includes(String(n.kind)))).toHaveLength(0);
  });

  it("keeps an employee's second receipt for a saved day as a duplicate; a manager's replaces it", async () => {
    const again = await read(await submit(employee.session), "876000");
    expect(again).toMatchObject({ state: "duplicate", receipt_date: "2026-10-14", can_type: true });
    const owner = await read(await submit(f.sessionId), "880000");
    expect(owner).toMatchObject({ state: "saved", total_cents: 880000 });
    const day = await db.readPncDay(runtime, { sessionId: f.sessionId, locationId: f.location, date: "2026-10-14" });
    expect(day.earlier.map((r) => r.state).sort()).toEqual(["duplicate", "replaced"]);
    expect(day).toMatchObject({ difference_cents: 4000, drops_cents: 876000, cashiers_read: false });
    expect([Date.parse(day.starts_at), Date.parse(day.ends_at)]).toEqual([Date.parse(startsAt), Date.parse(endsAt)]);
  });

  it("saves a receipt that differs, notifies managers once, and shows Explained after a reason", async () => {
    const issues = (await notices(f.sessionId)).filter((n) => n.kind === "pnc_issue");
    expect(issues).toHaveLength(1);
    const detail = await db.personalNotification(runtime, { sessionId: f.sessionId, id: String(issues[0]?.id) }) as Record<string, unknown>;
    expect(String(detail.href)).toMatch(new RegExp(`^/operations\\?location=${f.location}&module=pnc&receipt=[0-9a-f-]{36}$`, "u"));
    expect(dayOf(await month(f.sessionId), "2026-10-14")).toMatchObject({ status: "difference", difference_cents: 4000 });
    await expect(db.savePncReason(runtime, { sessionId: employee.session, locationId: f.location, date: "2026-10-14", reason: "x", expectedVersion: 0, expectedComparison: "0".repeat(64) }))
      .rejects.toMatchObject({ code: "BM404" });
    await db.savePncReason(runtime, { sessionId: f.sessionId, locationId: f.location, date: "2026-10-14", reason: "A $40 drop was not entered", expectedVersion: 0, expectedComparison: await comparisonOf("2026-10-14") });
    expect(dayOf(await month(f.sessionId), "2026-10-14")).toMatchObject({ status: "explained", reason: { text: "A $40 drop was not entered", by: "Synthetic BM-018 owner", version: 1 } });
    await expect(db.savePncReason(runtime, { sessionId: f.sessionId, locationId: f.location, date: "2026-10-14", reason: "again", expectedVersion: 0, expectedComparison: await comparisonOf("2026-10-14") }))
      .rejects.toMatchObject({ constraint: "pnc_reason_version" });
  });

  it("compares per person through the cashier names on the receipt", async () => {
    const receipt = await read(await submit(f.sessionId), "100000", { starts: "2026-10-12T02:00:00.000Z", ends: "2026-10-13T02:00:00.000Z",
      cashiers: [{ name: "AHMED", minor_units: "60000" }, { name: "GHOST", minor_units: "40000" }] });
    expect(receipt).toMatchObject({ state: "saved", receipt_date: "2026-10-12" });
    await drop(f.sessionId, "90000", "2026-10-12T12:00:00Z");
    const day = await db.readPncDay(runtime, { sessionId: f.sessionId, locationId: f.location, date: "2026-10-12" });
    expect(day.cashiers_read).toBe(true);
    expect(day.people).toEqual(expect.arrayContaining([
      { person: "Synthetic BM-018 owner", printed_name: null, receipt_cents: null, drops_cents: 90000 },
      { person: "Ahmed", printed_name: "AHMED", receipt_cents: 60000, drops_cents: 0 },
      { person: "GHOST", printed_name: "GHOST", receipt_cents: 40000, drops_cents: 0 }]));
    expect(day.drops).toEqual([expect.objectContaining({ cents: 90000, person: "Synthetic BM-018 owner" })]);
  });

  it("marks wrong site, wrong period and future receipts as can't be read", async () => {
    expect(await read(await submit(f.sessionId), "1000", { site: "OTHER", reasons: ["source_conflict"] })).toMatchObject({ state: "unreadable", problem: "other_site" });
    expect(await read(await submit(f.sessionId), "1000", { starts: "2026-10-14T01:00:00.000Z" })).toMatchObject({ state: "unreadable", problem: "not_cutoff" });
    expect(await read(await submit(f.sessionId), null)).toMatchObject({ state: "unreadable", problem: "unreadable" });
    expect(await read(await submit(f.sessionId), "1000", { starts: "2099-10-14T02:00:00.000Z", ends: "2099-10-15T02:00:00.000Z" }))
      .toMatchObject({ state: "unreadable", problem: "future" });
  });

  it("after two unreadable photos the uploader sends one to the managers, who type the total", async () => {
    const first = await read(await submit(employee.session), null);
    expect(first).toMatchObject({ state: "unreadable", can_send: false });
    await expect(db.sendPncReceipt(runtime, { sessionId: employee.session, locationId: f.location, receiptId: first.id })).rejects.toMatchObject({ constraint: "pnc_receipt_send" });
    const second = await read(await submit(employee.session), null);
    expect(await db.readPncReceipt(runtime, { sessionId: employee.session, locationId: f.location, receiptId: second.id })).toMatchObject({ can_send: true, can_type: false, unreadable_tries: 2 });
    await expect(db.readPncReceipt(runtime, { sessionId: other.session, locationId: f.location, receiptId: second.id })).rejects.toMatchObject({ code: "BM404" });
    const sent = await db.sendPncReceipt(runtime, { sessionId: employee.session, locationId: f.location, receiptId: second.id });
    expect(sent.state).toBe("sent");
    const check = (await notices(f.sessionId)).filter((n) => n.kind === "pnc_receipt_check");
    expect(check).toHaveLength(1);
    expect((await month(f.sessionId)).waiting.map((r) => r.id)).toEqual([second.id]);
    const current = await db.readPncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: second.id });
    expect(current.can_type).toBe(true);
    const today = (await month(f.sessionId)).today;
    await expect(db.typePncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: second.id, expectedVersion: current.version, date: today, cents: 1 }))
      .rejects.toMatchObject({ constraint: "pnc_receipt_future" });
    await expect(db.typePncReceipt(runtime, { sessionId: employee.session, locationId: f.location, receiptId: second.id, expectedVersion: current.version, date: "2026-10-13", cents: 1 }))
      .rejects.toMatchObject({ code: "BM404" });
    const typed = await db.typePncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: second.id, expectedVersion: current.version, date: "2026-10-13", cents: 0 });
    expect(typed).toMatchObject({ state: "saved", receipt_date: "2026-10-13", total_cents: 0, typed_by: "Synthetic BM-018 owner" });
    expect(dayOf(await month(f.sessionId), "2026-10-13")).toMatchObject({ status: "matched", receipt: { typed: true } });
    expect((await month(f.sessionId)).waiting).toEqual([]);
  });

  it("lists each person's own uploads and keeps others' private", async () => {
    const mine = await month(employee.session);
    expect(mine.mine.length).toBeGreaterThanOrEqual(4);
    expect(mine.mine.every((r) => r.submitted_by === "Ahmed")).toBe(true);
    await expect(db.readPncDay(runtime, { sessionId: employee.session, locationId: f.location, date: "2026-10-14" })).rejects.toMatchObject({ code: "BM404" });
  });
});

// Audit FIN-E (migration 196): a reason explains only the difference it was written for. UXN-01: another day's receipt
// never completes today's PNC task.
describe("PNC reasons follow the difference", () => {
  const save = async (reason: string, expectedVersion: number, expectedDifferenceCents?: number | null, expectedComparison?: string) =>
    db.savePncReason(runtime, { sessionId: f.sessionId, locationId: f.location, date: "2026-10-14", reason, expectedVersion, expectedDifferenceCents,
      expectedComparison: expectedComparison ?? await comparisonOf("2026-10-14") });
  it("a changed difference is no longer explained by the old reason, and the notice is open again", async () => {
    expect(dayOf(await month(f.sessionId), "2026-10-14")).toMatchObject({ status: "explained", difference_cents: 4000 });
    await drop(f.sessionId, "1000", "2026-10-14T15:00:00.000Z");
    const day = dayOf(await month(f.sessionId), "2026-10-14");
    expect(day).toMatchObject({ status: "difference", difference_cents: 3000, reason: { text: "A $40 drop was not entered", earlier: true } });
    const detail = await db.readPncDay(runtime, { sessionId: f.sessionId, supportGrantId: null, locationId: f.location, date: "2026-10-14" }) as { reason: { earlier: boolean } | null };
    expect(detail.reason?.earlier).toBe(true);
    const issue = (await notices(f.sessionId)).find((n) => n.kind === "pnc_issue");
    const opened = await db.personalNotification(runtime, { sessionId: f.sessionId, id: String(issue?.id) }) as { done?: boolean };
    expect(opened.done).toBe(false);
  });
  it("a save made against the old difference is refused; saving for the new one explains it again", async () => {
    await expect(save("A $40 drop was not entered", 1, 4000)).rejects.toMatchObject({ constraint: "pnc_difference_changed" });
    await save("A $30 drop was not entered", 1, 3000);
    expect(dayOf(await month(f.sessionId), "2026-10-14")).toMatchObject({ status: "explained", reason: { version: 2, earlier: false } });
  });
  // Post-#227 audit F06 (migration 213): a reason is bound to the exact inputs, not only to equal totals. Post-#240 audit
  // test follow-up: the reason is saved first, then only the drop's identity changes (same amount, so same totals).
  it("replacing a drop with another of the same amount leaves the reason written for an earlier difference", async () => {
    const added = await drop(f.sessionId, "700", "2026-10-14T16:00:00.000Z");
    await save("A $23 drop was not entered", 2, 2300);
    const before = dayOf(await month(f.sessionId), "2026-10-14");
    expect(before).toMatchObject({ status: "explained", difference_cents: 2300, reason: { version: 3, earlier: false } });
    const seen = await comparisonOf("2026-10-14");
    await db.cancelSafeDrop(runtime, { sessionId: f.sessionId, locationId: f.location, recordId: added.id, expectedVersion: added.version,
      cancellationReason: "Entered twice", idempotencyKey: randomUUID() });
    await drop(f.sessionId, "700", "2026-10-14T16:05:00.000Z");
    // Totals unchanged, inputs changed: no longer explained by that reason.
    const after = dayOf(await month(f.sessionId), "2026-10-14");
    expect(after).toMatchObject({ status: "difference", difference_cents: before?.difference_cents, reason: { earlier: true } });
    expect(await comparisonOf("2026-10-14")).not.toBe(seen);
    // A save against what the page showed before is refused; against the current inputs it explains the day again.
    await expect(save("Re-checked", 3, 2300, seen)).rejects.toMatchObject({ constraint: "pnc_difference_changed" });
    await save("A $23 drop was not entered", 3, 2300);
    expect(dayOf(await month(f.sessionId), "2026-10-14")).toMatchObject({ status: "explained", reason: { version: 4, earlier: false } });
  });
  it("clearing a reason works (the executor can delete it)", async () => {
    await save("", 4, 2300);
    expect(dayOf(await month(f.sessionId), "2026-10-14")).toMatchObject({ status: "difference", reason: null });
  });
  it("a receipt for another day sent during the shift does not complete today's PNC task", async () => {
    const work = await db.readMyWork(runtime, { sessionId: employee.session, locationId: f.location }) as { items: { kind: string; state: string; date: string }[] };
    const task = work.items.find((item) => item.kind === "pnc");
    expect(task).toBeDefined();
    expect(task?.date).not.toBe("2026-10-14");
    expect(task?.state).not.toBe("done");
  });
});

// Post-#240 audit CP19 (migration 218): a reason save and a receipt replacement for the same day are serialized. The
// receipt waits for the save to commit, so the save never answers success for inputs already replaced; after the
// replacement the reason no longer fits and the day shows its difference again.
describe("a reason save and a receipt replacement at the same moment", () => {
  it("the replacement waits for the save; the reason then shows as written for earlier inputs", async () => {
    const unread = await read(await submit(f.sessionId), null);
    const comparison = await comparisonOf("2026-10-14");
    const difference = dayOf(await month(f.sessionId), "2026-10-14")?.difference_cents ?? null;
    const held = await runtime.connect();
    let typed = false;
    try {
      await held.query("BEGIN; SET LOCAL ROLE bm_app");
      await held.query("SELECT bm.pnc_reason_save($1,$2,$3::date,$4,$5,$6,$7)", [f.sessionId, f.location, "2026-10-14", "Race", 0, difference, comparison]);
      const typing = db.typePncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: unread.id, expectedVersion: unread.version,
        date: "2026-10-14", cents: 99_999 }).then((value) => { typed = true; return value; });
      await new Promise((ok) => setTimeout(ok, 800));
      expect(typed).toBe(false);
      await held.query("COMMIT");
      await typing;
    } finally { await held.query("ROLLBACK").catch(() => undefined); held.release(); }
    expect(typed).toBe(true);
    expect(dayOf(await month(f.sessionId), "2026-10-14")).toMatchObject({ status: "difference", reason: { text: "Race", earlier: true } });
  });
});

// Post-#227 audit F05 (migration 213): an upload accepted in the grace time after the shift counts for that shift.
// Owner, 20 Dec 2026 (migration 276): a day the machine was not used is a $0.00 receipt without a photo or the reader.
describe("Didn't use PNC", () => {
  const zone = "America/New_York", shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
  // An instant on the PNC day named by today's date at the store, also after 10 PM, when the next PNC day is open.
  const during = () => { const now = Date.now(), hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(now));
    return new Date(hour >= 22 ? now - 2.5 * 3_600_000 : now - 1000).toISOString(); };
  const mark = (sessionId: string, date: string) => db.markPncDayNotUsed(runtime, { sessionId, locationId: f.location, date });
  const undo = (sessionId: string, receipt: { id: string; version: number }) => db.undoPncDayNotUsed(runtime, { sessionId, locationId: f.location, receiptId: receipt.id, expectedVersion: receipt.version });
  const day = (date: string) => db.readPncDay(runtime, { sessionId: f.sessionId, supportGrantId: null, locationId: f.location, date });
  const jobs = async () => Number((await inspector.query<{ n: string }>("SELECT count(*) n FROM bm.durable_jobs WHERE tenant_id=$1", [f.tenant])).rows[0]?.n);

  it("saves $0.00 without a photo or a reader job, matches a day without drops, and a second tap changes nothing", async () => {
    const before = await jobs(), saved = await mark(f.sessionId, "2026-10-28");
    expect(saved).toMatchObject({ state: "saved", not_used: true, receipt_date: "2026-10-28", total_cents: 0, evidence_id: null, matches: true, typed_by: null, period_source: null });
    expect(await mark(f.sessionId, "2026-10-28")).toMatchObject({ id: saved.id, version: saved.version });
    expect(await jobs()).toBe(before);
    expect(dayOf(await month(f.sessionId), "2026-10-28")).toMatchObject({ status: "matched", difference_cents: 0, receipt: { total_cents: 0, not_used: true } });
    expect(await day("2026-10-28")).toMatchObject({ difference_cents: 0, receipt: { not_used: true }, likely: [] });
    expect(await db.readTransactionsDay(runtime, { sessionId: f.sessionId, supportGrantId: null, locationId: f.location, businessDate: "2026-10-28", part: "pnc" }))
      .toMatchObject({ pnc: { status: "matched", not_used: true, receipt_cents: 0, difference_cents: 0 } });
  });

  it("shows the difference and tells the managers when money was dropped that day; a reason explains it", async () => {
    await drop(f.sessionId, "31000", "2026-10-27T18:00:00Z");
    const saved = await mark(f.sessionId, "2026-10-27");
    expect(saved.matches).toBe(false);
    expect(dayOf(await month(f.sessionId), "2026-10-27")).toMatchObject({ status: "difference", difference_cents: -31000 });
    const notice = (await notices(f.sessionId)).find((item) => item.target_id === saved.id);
    expect(notice).toMatchObject({ kind: "pnc_issue" });
    await db.savePncReason(runtime, { sessionId: f.sessionId, locationId: f.location, date: "2026-10-27", reason: "Dropped in the wrong safe", expectedVersion: 0, expectedComparison: await comparisonOf("2026-10-27") });
    expect(dayOf(await month(f.sessionId), "2026-10-27")).toMatchObject({ status: "explained" });
  });

  it("an employee marks today during the PNC shift; a drop that comes later tells the managers", async () => {
    await expect(mark(other.session, today())).rejects.toMatchObject({ constraint: "pnc_receipt_not_your_shift" });
    await expect(mark(employee.session, shift(today(), -2))).rejects.toMatchObject({ constraint: "pnc_not_used_day_own" });
    const start = await day(today()), saved = await mark(employee.session, today());
    expect(saved).toMatchObject({ not_used: true, submitted_by: "Ahmed", matches: start.drops_cents === 0 });
    expect((await month(employee.session)).mine[0]).toMatchObject({ id: saved.id, not_used: true });
    const counted = async () => (await notices(f.sessionId)).filter((item) => item.target_id === saved.id).length, told = await counted();
    await drop(f.sessionId, "12345", during());
    expect(await counted()).toBe(told + 1);
    expect(await day(today())).toMatchObject({ difference_cents: -(start.drops_cents + 12345) });
    // Only the person who marked it, or a manager, takes it back; then the day has no receipt again.
    await expect(undo(other.session, saved)).rejects.toMatchObject({ code: "BM404" });
    await undo(employee.session, saved);
    expect(await day(today())).toMatchObject({ receipt: null, difference_cents: null, earlier: [{ id: saved.id, not_used: true, state: "replaced" }] });
    await expect(undo(employee.session, saved)).rejects.toMatchObject({ constraint: "pnc_receipt_version" });
  });

  it("refuses a day that has a receipt, one being read, and days out of range", async () => {
    await expect(mark(f.sessionId, "2026-10-14")).rejects.toMatchObject({ constraint: "pnc_day_has_receipt" });
    await expect(mark(f.sessionId, shift(today(), 1))).rejects.toMatchObject({ constraint: "pnc_not_used_day" });
    await expect(mark(f.sessionId, shift(today(), -367))).rejects.toMatchObject({ constraint: "pnc_not_used_day" });
    await db.submitPncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, evidenceId: await photo(), evidenceVersion: 1, key: randomUUID(), receiptDate: "2026-10-29" });
    await expect(mark(f.sessionId, "2026-10-29")).rejects.toMatchObject({ constraint: "pnc_day_receipt_waiting" });
  });

  it("a real receipt replaces it, also from an employee; its total can't be typed over", async () => {
    const marked = await mark(f.sessionId, "2026-10-25");
    await expect(db.correctPncReceiptTotal(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: marked.id, expectedVersion: marked.version, cents: 500 }))
      .rejects.toMatchObject({ constraint: "pnc_receipt_version" });
    const saved = await read(await submit(employee.session), "0", { starts: "2026-10-25T02:00:00.000Z", ends: "2026-10-26T02:00:00.000Z" });
    expect(saved).toMatchObject({ state: "saved", receipt_date: "2026-10-25", not_used: false });
    expect(await day("2026-10-25")).toMatchObject({ receipt: { id: saved.id }, earlier: [{ id: marked.id, state: "replaced" }] });
  });

  it("two people marking the same day at once save one", async () => {
    const [one, two] = await Promise.all([mark(f.sessionId, "2026-10-24"), mark(f.sessionId, "2026-10-24")]);
    expect(one.id).toBe(two.id);
  });
});

describe("PNC upload in the grace time after a shift", () => {
  it("shows on that shift's PNC task instead of To do", async () => {
    const rafi = await person("Rafi");
    // The station lets people work only on their shift, with 60 minutes' grace either side.
    await asExecutor(f.tenant, (client) => client.query(`INSERT INTO bm.location_shift_access (tenant_id, location_id, shift_only, grace_minutes, switched_on_at, updated_by_actor_id)
      SELECT $1, $2, true, 60, clock_timestamp() - interval '1 day', s.user_id FROM bm_auth.sessions s WHERE s.id = $3
      ON CONFLICT (tenant_id, location_id) DO UPDATE SET shift_only = true, grace_minutes = 60, switched_on_at = clock_timestamp() - interval '1 day'`, [f.tenant, f.location, f.sessionId]));
    // Rafi's closing shift with the PNC report ended 10 minutes ago.
    const end = Math.floor(Date.now() / 60_000) * 60_000 - 10 * 60_000, start = end - 60 * 60_000;
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
    const local = (ms: number) => new Date(ms - 5 * 3_600_000).toISOString().slice(0, 19);
    const draft = await db.createScheduleVersion(runtime, { sessionId: f.sessionId, locationId: f.location, label: "Synthetic PNC grace", idempotencyKey: randomUUID() });
    await db.publishScheduleVersion(runtime, { sessionId: f.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
      idempotencyKey: randomUUID(), assignments: [{ employeeLocationId: rafi.relation, localDate: local(start).slice(0, 10), localStartAt: local(start), localEndAt: local(end),
        resolvedStartAt: iso(start), resolvedEndAt: iso(end), startUtcOffsetSeconds: -5 * 3600, endUtcOffsetSeconds: -5 * 3600,
        responsibilities: ["operations", "pnc_report"], overlapApproved: false }] });
    const sent = await submit(rafi.session);
    expect(sent).toMatchObject({ state: "reading" });
    const work = await db.readMyWork(runtime, { sessionId: rafi.session, locationId: f.location }) as { items: { kind: string; state: string }[] };
    expect(work.items.find((item) => item.kind === "pnc")?.state).toBe("reading");
  });
});
