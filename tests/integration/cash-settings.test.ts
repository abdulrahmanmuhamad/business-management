import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, correctSafeDrop, createDatabasePool, createPayout, createSafeDrop,
  createTenantFoundation, getCashSettings, listPersonalNotifications, personalNotification, provisionIdentity, provisionTenantPrimaryOwner, setCashSettings, setCategoryManager
} from "@bm/database";

if (existsSync(".env")) process.loadEnvFile(".env");
if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_MIGRATION_DATABASE_URL === undefined) {
  throw new Error("Cash settings integration tests require isolated test database URLs.");
}
const runtime = createDatabasePool(process.env.TEST_DATABASE_URL);
const inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL);
afterAll(async () => Promise.all([runtime.end(), inspector.end()]));

async function session(userId: string, tenantId: string): Promise<string> {
  const sessionId = randomUUID();
  await inspector.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [sessionId, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return sessionId;
}

async function fixture() {
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
  const ownerId = randomUUID(), managerId = randomUUID(), employeeId = randomUUID();
  await createTenantFoundation(runtime, {
    tenantId, legalEntityId, locationId, tenantName: "Synthetic cash tenant", legalEntityName: "Synthetic cash entity",
    locationName: "Synthetic cash station", locationType: "gas_station", timezone: "America/New_York",
    currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  for (const [id, label] of [[ownerId, "owner"], [managerId, "manager"], [employeeId, "employee"]] as const) {
    await provisionIdentity(runtime, { id, email: `${label}-${id}@example.invalid`, name: `Synthetic ${label}`, emailVerified: true });
  }
  await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
  const owner = await session(ownerId, tenantId);
  let managerMembership = "";
  for (const [userId, role] of [[managerId, "manager"], [employeeId, "employee"]] as const) {
    const membershipId = await addTenantMembership(runtime, { tenantId, actorUserId: ownerId, subjectUserId: userId, role, idempotencyKey: randomUUID() });
    await assignLocation(runtime, { tenantId, actorUserId: ownerId, membershipId, locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    if (role === "manager") {
      managerMembership = membershipId;
      await applyLocationOperationsPreset(runtime, { sessionId: owner, locationId, membershipId, kind: "manager",
        includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    }
  }
  return { tenantId, locationId, managerMembership, owner, manager: await session(managerId, tenantId), employee: await session(employeeId, tenantId) };
}

const drop = (sessionId: string, locationId: string, minorUnits: string, notes = "") => createSafeDrop(runtime, {
  sessionId, locationId, occurredAt: new Date().toISOString(), shiftAssignmentId: null, category: "Reg Safe",
  amount: { currency: "USD", minorUnits }, pncMachineId: null, evidenceIds: [], notes, idempotencyKey: randomUUID()
});
const payout = (sessionId: string, locationId: string, minorUnits: string) => createPayout(runtime, {
  sessionId, locationId, occurredAt: new Date().toISOString(), shiftAssignmentId: null, method: "Cash", purpose: "Owner Expense",
  amount: { currency: "USD", minorUnits }, evidenceIds: [], notes: "", idempotencyKey: randomUUID()
});
const cashNotices = async (sessionId: string) =>
  (await listPersonalNotifications(runtime, { sessionId })).items.filter((item) => item.kind === "cash_over_limit");

describe("Cash settings and large-entry alerts (migration 128)", () => {
  it("shows the default names to everyone and the alert amount only to people who can edit", async () => {
    const f = await fixture();
    const names = { pnc_safe: "PNC Safe", reg_safe: "Weekend Safe Drop", liquid_cash: "1's and 5's", vendor: "Vendor", payroll: "Employee payment", owner_expense: "Owner expense", added: [] };
    expect(await getCashSettings(runtime, { sessionId: f.employee, locationId: f.locationId }))
      .toEqual({ location_id: f.locationId, labels: names, alert_enabled: null, alert_over_minor_units: null, version: 0, can_edit: false });
    for (const viewer of [f.owner, f.manager]) {
      expect(await getCashSettings(runtime, { sessionId: viewer, locationId: f.locationId }))
        .toMatchObject({ labels: names, alert_enabled: true, alert_over_minor_units: "10000", version: 0, can_edit: true });
    }
  });

  it("lets owners and managers change it, refuses employees, and keeps names different", async () => {
    const f = await fixture();
    const change = (sessionId: string, over: Partial<Parameters<typeof setCashSettings>[1]> = {}) => setCashSettings(runtime, {
      sessionId, locationId: f.locationId, alertOverMinorUnits: "25000", pncSafeLabel: null, regSafeLabel: "Weekend drop",
      liquidCashLabel: "Ones and fives", expectedVersion: 0, ...over
    });
    await expect(change(f.employee)).rejects.toThrow(/not authorized/iu);
    // Owner, 31 Dec 2026 (migration 293): a manager changes names only where the owner allows it; the alert as before.
    await expect(change(f.manager)).rejects.toMatchObject({ code: "BM403", constraint: "category_not_allowed" });
    await setCategoryManager(runtime, { sessionId: f.owner, locationId: f.locationId, membershipId: f.managerMembership, allowed: true });
    expect(await change(f.manager)).toMatchObject({
      labels: { pnc_safe: "PNC Safe", reg_safe: "Weekend drop", liquid_cash: "Ones and fives" },
      alert_over_minor_units: "25000", version: 1, can_edit: true
    });
    await expect(change(f.owner)).rejects.toThrow(/stale/iu);
    await expect(change(f.owner, { expectedVersion: 1, regSafeLabel: "ones and fives" })).rejects.toThrow(/different/iu);
    await expect(change(f.owner, { expectedVersion: 1, regSafeLabel: "<b>x</b>" })).rejects.toThrow(/invalid/iu);
    await expect(change(f.owner, { expectedVersion: 1, alertOverMinorUnits: "0" })).rejects.toThrow(/invalid/iu);
    expect(await change(f.owner, { expectedVersion: 1, alertOverMinorUnits: null, regSafeLabel: null, liquidCashLabel: null }))
      .toMatchObject({ labels: { pnc_safe: "PNC Safe", reg_safe: "Weekend Safe Drop", liquid_cash: "1's and 5's" },
        alert_enabled: false, alert_over_minor_units: null, version: 2 });
    // The employee reads the new names too, and still never sees the alert amount.
    expect(await getCashSettings(runtime, { sessionId: f.employee, locationId: f.locationId }))
      .toMatchObject({ alert_over_minor_units: null, version: 2, can_edit: false });
    const audit = await inspector.query("SELECT count(*)::int AS n FROM bm.audit_events WHERE tenant_id=$1 AND action='settings.cash_settings.changed'", [f.tenantId]);
    expect(audit.rows[0]?.n).toBe(2);
  });

  it("tells owners and managers when an employee records a Safe Drop or Payout over the amount", async () => {
    const f = await fixture();
    await drop(f.employee, f.locationId, "10000"); // exactly the default 100.00: no alert
    await drop(f.employee, f.locationId, "9000");
    expect(await cashNotices(f.owner)).toHaveLength(0);
    await drop(f.employee, f.locationId, "10001", "Two rolls of quarters");
    await payout(f.employee, f.locationId, "15000");
    expect(await cashNotices(f.owner)).toHaveLength(2);
    expect(await cashNotices(f.manager)).toHaveLength(2);
    expect(await cashNotices(f.employee)).toHaveLength(0); // never the person who made the entry

    // Migration 191: every notice says which station, who, and what (owner's request: no vague notices).
    const [payoutNotice, dropNotice] = await cashNotices(f.owner);
    expect(dropNotice).toMatchObject({ station: "Synthetic cash station", who: "Synthetic employee",
      summary_line: expect.stringMatching(/^Synthetic cash station · Safe drop · Weekend Safe Drop · \$100\.01 · [A-Z][a-z]{2} \d{1,2}, \d{4} · by Synthetic employee$/u) });
    expect(dropNotice?.details).toEqual(expect.arrayContaining([{ label: "Entry", value: "Safe drop" }, { label: "Safe", value: "Weekend Safe Drop" },
      { label: "Amount", value: "$100.01" }, expect.objectContaining({ label: "Business day" }), expect.objectContaining({ label: "Time" }),
      { label: "Note", value: "Two rolls of quarters" }]));
    expect(payoutNotice).toMatchObject({ station: "Synthetic cash station", who: "Synthetic employee" });
    expect(payoutNotice?.details).toEqual(expect.arrayContaining([{ label: "Entry", value: "Owner expense (cash)" }, { label: "Amount", value: "$150.00" }]));
    const opened = await personalNotification(runtime, { sessionId: f.manager, id: (await cashNotices(f.manager))[1]?.id ?? "" });
    expect(opened).toMatchObject({ station: "Synthetic cash station", who: "Synthetic employee", summary_line: expect.stringContaining("$100.01") });
    // Audit UXN-04 (migration 201): once the drop is changed again, its notice still shows the amount that raised it,
    // and says it changed since.
    const dropRecord = (await inspector.query<{ id: string }>("SELECT target_id AS id FROM bm.notification_inbox WHERE tenant_id=$1 AND id=$2",
      [f.tenantId, dropNotice?.id])).rows[0]?.id ?? "";
    await correctSafeDrop(runtime, { sessionId: f.owner, locationId: f.locationId, recordId: dropRecord, expectedVersion: 1,
      occurredAt: new Date().toISOString(), category: "Reg Safe", pncMachineId: null, amount: { currency: "USD", minorUnits: "500" }, idempotencyKey: randomUUID() });
    const later = (await cashNotices(f.owner)).find((n) => n.id === dropNotice?.id);
    expect(later?.details).toEqual(expect.arrayContaining([{ label: "Amount", value: "$100.01" }, { label: "Since then", value: "Changed again, now version 2" }]));
    expect(later?.summary_line).toContain("$100.01");
    // Post-#227 audit F14 (migration 212): "Since then" is shown on its own line, not repeated in the summary.
    expect(later?.summary_line).not.toContain("Changed again");
    // A correction notice made from the change event shows that version and the amount before it.
    const event = (await inspector.query<{ id: string }>("SELECT id FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_id=$2 AND aggregate_version=2 AND event_type='operation.changed.v1'",
      [f.tenantId, dropRecord])).rows[0]?.id ?? "";
    const c = await inspector.connect();
    let fixed: { details: unknown } | undefined;
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      fixed = (await c.query<{ f: { details: unknown } }>(`SELECT bm.notification_facts(ROW($1::uuid, gen_random_uuid(), 1, gen_random_uuid(), $2::uuid, $3, NULL,
          'correction', 'safe_drop', $4::uuid, '{"kind":"system"}'::jsonb, clock_timestamp(), false, NULL)::bm.notification_inbox) AS f`,
        [f.tenantId, f.locationId, `event:${event}`, dropRecord])).rows[0]?.f;
    } finally { await c.query("ROLLBACK"); c.release(); }
    expect(fixed?.details).toEqual(expect.arrayContaining([{ label: "Amount", value: "$5.00" }, { label: "Before", value: "$100.01" },
      { label: "Change", value: "Version 2" }]));

    // A higher amount per location, then off.
    await setCashSettings(runtime, { sessionId: f.owner, locationId: f.locationId, alertOverMinorUnits: "50000",
      pncSafeLabel: null, regSafeLabel: null, liquidCashLabel: null, expectedVersion: 0 });
    await drop(f.employee, f.locationId, "20000");
    expect(await cashNotices(f.owner)).toHaveLength(2);
    await drop(f.employee, f.locationId, "50001");
    expect(await cashNotices(f.owner)).toHaveLength(3);
    await setCashSettings(runtime, { sessionId: f.owner, locationId: f.locationId, alertOverMinorUnits: null,
      pncSafeLabel: null, regSafeLabel: null, liquidCashLabel: null, expectedVersion: 1 });
    await drop(f.employee, f.locationId, "90000");
    expect(await cashNotices(f.owner)).toHaveLength(3);
  });

  it("does not alert the person who made the entry, but alerts the owner for a manager's entry", async () => {
    const f = await fixture();
    await payout(f.manager, f.locationId, "30000");
    expect(await cashNotices(f.manager)).toHaveLength(0);
    expect(await cashNotices(f.owner)).toHaveLength(1);
  });

  // Migration 192: numbers other than the amount carry their name; automatic checks name the sender; fuel says what it found.
  it("labels short/over, PNC numbers and fuel findings in the notice line", async () => {
    const f = await fixture();
    const line = async (kind: string, target: string, key: string, actor: object) => {
      const c = await inspector.connect();
      try {
        await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
        const row = await c.query<{ s: string }>(
          `SELECT bm.notification_facts(ROW($1::uuid, gen_random_uuid(), 1, gen_random_uuid(), $2::uuid, $3, NULL, $4, $5, gen_random_uuid(),
             $6::jsonb, clock_timestamp(), false, NULL)::bm.notification_inbox)->>'summary_line' AS s`, [f.tenantId, f.locationId, key, kind, target, JSON.stringify(actor)]);
        await c.query("ROLLBACK");
        return row.rows[0]?.s;
      } finally { c.release(); }
    };
    const robot = { kind: "service", id: "check" };
    expect(await line("pos_till_alert", "pos_doc", "pos-till-alert:x:-3277", robot)).toBe("Synthetic cash station · Till report · Short $32.77 · by Automatic");
    expect(await line("pos_till_alert", "pos_doc", "pos-till-alert:x:5000", robot)).toBe("Synthetic cash station · Till report · Over $50.00 · by Automatic");
    expect(await line("pnc_issue", "pnc_receipt", "pnc-receipt:x:20000", robot)).toBe("Synthetic cash station · PNC receipt · Safe drops $200.00 · by Automatic");
    expect(await line("fuel_variance", "fuel_month", "fuel-variance:x:variance", robot))
      .toBe("Synthetic cash station · Found month's over/short is more than the allowed variance · by Automatic");
    expect(await line("fuel_variance", "fuel_month", "fuel-variance:x:shortage_run", robot))
      .toBe("Synthetic cash station · Found 7 days short in a row, more than 80 gal in all · by Automatic");
    // Migration 193: the Void line (numeric total) is no longer dropped; a day without a POS report says so.
    expect(await line("void_summary", "void_summary", "void-summary:x", robot)).toBe("Synthetic cash station · Voids No POS report for the day · by Automatic");
  });
});
