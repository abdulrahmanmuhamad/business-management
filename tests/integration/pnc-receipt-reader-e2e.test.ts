import * as db from "@bm/database";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPrivateEvidenceObjectKey, createLocalPrivateObjectStorage } from "@bm/integrations";
import { pncFixture } from "../support/pnc-ingestion-fixture.js";
import { syntheticPncImage } from "../support/pnc-image-fixture.js";
import { claudePncImageAdapter } from "../../apps/worker/src/pnc-ai-reader.js";
import { processOnePncIngestionWork } from "../../apps/worker/src/pnc-ingestion.js";

// Staging, 17 Nov 2026: a PNC receipt stayed on "Reading the receipt…". These drive the real path end to end: the
// receipt is submitted on the PNC page with the picked day, the worker reads it with the Claude reader (API answer
// stubbed), and the receipt is filed (migration 155).
if (existsSync(".env")) process.loadEnvFile(".env");
const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker = db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const storage = createLocalPrivateObjectStorage(resolve(".local/pnc-reader-e2e", randomUUID()));
afterAll(async () => {
  try { while ((await db.processOnePncFoundationJob(worker)).status !== "idle") { /* drain */ } }
  finally { await Promise.all([runtime.end(), inspector.end(), worker.end()]); }
});

type Fixture = Awaited<ReturnType<typeof pncFixture>>;
let f: Fixture;
async function asTenant<T>(action: (client: db.TenantClient) => Promise<T>): Promise<T> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
    const result = await action(client); await client.query("COMMIT"); return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function photo() {
  const bytes = await syntheticPncImage();
  const evidence = randomUUID(), key = buildPrivateEvidenceObjectKey({ tenantId: f.tenant, evidenceId: evidence, objectVersion: 1 });
  const sha = createHash("sha256").update(bytes).digest("hex");
  await storage.put({ tenantId: f.tenant, evidenceId: evidence, objectVersion: 1, key, mediaType: "image/png", expectedByteSize: BigInt(bytes.length),
    expectedSha256: sha, body: (async function* () { yield bytes; })() });
  await asTenant(async (c) => {
    await c.query("INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)VALUES($1,$2,$3,'pnc_report','manual_upload','operational','clean',1,$4)", [f.tenant, evidence, f.location, f.actor]);
    await c.query("INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)VALUES($1,$2,1,'r.png','image/png',$3,$4,'local-private',$5,$6)", [f.tenant, evidence, bytes.length, sha, key, f.actor]);
  });
  return evidence;
}
const reading = (overrides: Record<string, unknown> = {}) => ({
  is_closing_report: true, site_name: "BELC2", safe_serial_number: "UG27867", period_started: "Tue Oct 13 22:00:00 2026",
  period_ended: "Wed Oct 14 22:00:00 2026", report_number: "D002679",
  cashiers: [{ name: "AHMED", total: "1300.00" }, { name: "TAZ", total: "7460.00" }], day_total: "8760.00", ...overrides
});
const reader = (answer: Record<string, unknown> | null) => claudePncImageAdapter({ apiKey: "sk-ant-test-0000000000000000000000", log: () => undefined,
  fetch: (async () => answer === null ? new Response("{}", { status: 529 })
    : new Response(JSON.stringify({ content: [{ type: "tool_use", name: "pnc_day_report", input: answer }] }), { status: 200 })) as unknown as typeof fetch });
const submit = async (receiptDate: string | null) => db.submitPncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, evidenceId: await photo(),
  evidenceVersion: 1, key: randomUUID(), receiptDate });
/** Runs the worker until this receipt's job is settled (retries come back after a second). */
async function work(adapter: ReturnType<typeof reader>) {
  for (let n = 0; n < 8; n++) {
    const result = await processOnePncIngestionWork(worker, adapter, storage);
    if (result.status === "succeeded" || result.status === "quarantined") return;
    await new Promise((ok) => setTimeout(ok, 1100));
  }
}
const read = (id: string) => db.readPncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: id });

beforeAll(async () => {
  f = await pncFixture(runtime, inspector, db, { timezone: "America/New_York" });
  await db.savePncSetup(runtime, { sessionId: f.sessionId, locationId: f.location, expectedVersion: 1, siteName: "BELC2", safeSerial: "UG27867", cashiers: [] });
});

describe("PNC receipt read by the worker end to end", () => {
  it("files the receipt for the picked day and returns what was read and whether it matches", async () => {
    await db.createSafeDrop(runtime, { sessionId: f.sessionId, locationId: f.location, occurredAt: "2026-10-14T15:00:00Z", category: "PNC Safe",
      pncMachineId: null, amount: { currency: "USD", minorUnits: "876000" }, idempotencyKey: randomUUID() });
    const receipt = await submit("2026-10-14");
    expect(receipt).toMatchObject({ state: "reading", chosen_date: "2026-10-14" });
    await work(reader(reading()));
    expect(await read(receipt.id)).toMatchObject({ state: "saved", receipt_date: "2026-10-14", total_cents: 876000, report_number: "D002679",
      period_started: "2026-10-14T02:00:00.000Z", period_ended: "2026-10-15T02:00:00.000Z", matches: true, drops_cents: 876000, difference_cents: 0,
      cashiers: [{ name: "AHMED", cents: 130000 }, { name: "TAZ", cents: 746000 }] });
  });

  it("does not file a receipt whose Period Ended is not the picked day", async () => {
    const receipt = await submit("2026-10-20");
    await work(reader(reading({ period_started: "Sat Oct 17 22:00:00 2026", period_ended: "Sun Oct 18 22:00:00 2026" })));
    expect(await read(receipt.id)).toMatchObject({ state: "unreadable", problem: "other_day", receipt_date: "2026-10-18", chosen_date: "2026-10-20",
      total_cents: 876000, can_type: true });
  });

  // Post-#240 audit CP03 (migration 218): the printed period decides the day. When it is not read, the receipt waits for
  // a person to confirm the day; the read total and the picked day are kept to fill in the form.
  it("waits for a person when the total and site are read but the period is not, then files the confirmed day", async () => {
    const receipt = await submit("2026-10-21");
    await work(reader(reading({ period_started: null, period_ended: null })));
    const waiting = await read(receipt.id);
    expect(waiting).toMatchObject({ state: "unreadable", problem: "period_unread", chosen_date: "2026-10-21", total_cents: 876000, can_type: true,
      receipt_date: null, period_source: null });
    const month = await db.readPncMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: "2026-10" });
    expect(month.days.find((d) => d.date === "2026-10-21")?.receipt ?? null).toBeNull();
    const typed = await db.typePncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: receipt.id, expectedVersion: waiting.version,
      date: "2026-10-21", cents: 876000 });
    expect(typed).toMatchObject({ state: "saved", receipt_date: "2026-10-21", total_cents: 876000, period_source: "typed" });
  });

  it("waits for a person when only one end of the period is read", async () => {
    const receipt = await submit("2026-10-19");
    await work(reader(reading({ period_started: "Sun Oct 18 22:00:00 2026", period_ended: null })));
    expect(await read(receipt.id)).toMatchObject({ state: "unreadable", problem: "period_unread", total_cents: 876000, receipt_date: null });
  });

  // Post-#252 audit CP03 (migration 230): before migration 218 a receipt with an end of the period missing was filed on
  // the picked day. Its period is "printed" only when both ends were read; otherwise it says the day was picked.
  // Filing it as migration 155 did, the money and day stay exactly as they were; only the label is about the evidence.
  it.each([
    ["the start missing", "2026-10-22", { period_started: null, period_ended: "Thu Oct 22 22:00:00 2026" }, "picked_day"],
    ["the end missing", "2026-10-23", { period_started: "Thu Oct 22 22:00:00 2026", period_ended: null }, "picked_day"],
    ["both missing", "2026-10-24", { period_started: null, period_ended: null }, "picked_day"]
  ])("labels an older receipt filed with %s as the picked day, not printed", async (_case, day, period, source) => {
    const receipt = await submit(day);
    await work(reader(reading()));
    // An older reader kept whichever end it read; and migration 155 filed it on the picked day with the read total.
    // (Rows from that time; triggers that keep them unchanged are skipped to recreate them.)
    const iso = (text: string | null) => text === null ? null : new Date(`${text.replace(/^\w+ /u, "")} GMT-0400`).toISOString();
    await asTenant(async (c) => {
      await c.query("ALTER TABLE bm.pnc_candidate_revisions DISABLE TRIGGER pnc_immutable");
      await c.query(`UPDATE bm.pnc_candidate_revisions v SET fields = v.fields || jsonb_build_object('starts_at', $3::text, 'ends_at', $4::text)
        FROM bm.pnc_receipts r WHERE r.tenant_id = $1 AND r.id = $2 AND v.tenant_id = r.tenant_id AND v.candidate_id = r.candidate_id AND v.processor_kind = 'service'`,
        [f.tenant, receipt.id, iso(period.period_started), iso(period.period_ended)]);
      await c.query("ALTER TABLE bm.pnc_candidate_revisions ENABLE TRIGGER pnc_immutable");
      await c.query("UPDATE bm.pnc_receipts SET state = 'saved', receipt_date = chosen_date, problem = NULL WHERE tenant_id = $1 AND id = $2", [f.tenant, receipt.id]);
    });
    const filed = await read(receipt.id);
    expect(filed).toMatchObject({ state: "saved", receipt_date: day, total_cents: 876000, period_source: source });
  });

  it("calls a receipt with no period and another Site Name unreadable", async () => {
    const receipt = await submit("2026-10-17");
    await work(reader(reading({ site_name: "OTHER1", period_started: null, period_ended: null })));
    expect(await read(receipt.id)).toMatchObject({ state: "unreadable", receipt_date: null });
  });

  it("files a printed period across the end of daylight saving time (1 Nov 2026) on its day", async () => {
    const receipt = await submit("2026-11-01");
    // 31 Oct 10 PM EDT (02:00Z) to 1 Nov 10 PM EST (03:00Z the next day): 25 hours, one business day.
    await work(reader(reading({ period_started: "Sat Oct 31 22:00:00 2026", period_ended: "Sun Nov 01 22:00:00 2026" })));
    expect(await read(receipt.id)).toMatchObject({ state: "saved", receipt_date: "2026-11-01", period_source: "printed",
      period_started: "2026-11-01T02:00:00.000Z", period_ended: "2026-11-02T03:00:00.000Z" });
  });

  it("refuses a picked day that is not over or too old", async () => {
    const today = (await db.readPncMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: "2026-10" })).today;
    await expect(submit(today)).rejects.toMatchObject({ constraint: "pnc_receipt_day" });
    await expect(submit("2020-01-01")).rejects.toMatchObject({ constraint: "pnc_receipt_day" });
  });

  it("shows a receipt the reader never answered as 'reader didn't answer' that a manager can type", async () => {
    const failed = await submit("2026-10-22");
    await work(reader(null));
    expect(await read(failed.id)).toMatchObject({ state: "unreadable", problem: "slow", can_type: true });
    const stuck = await submit("2026-10-23");
    await asTenant((c) => c.query("UPDATE bm.pnc_receipts SET submitted_at = submitted_at - interval '4 minutes' WHERE tenant_id=$1 AND id=$2", [f.tenant, stuck.id]));
    expect(await read(stuck.id)).toMatchObject({ state: "unreadable", problem: "slow", can_type: true });
    // A late answer still files it.
    await work(reader(reading({ period_started: "Thu Oct 22 22:00:00 2026", period_ended: "Fri Oct 23 22:00:00 2026" })));
    expect(await read(stuck.id)).toMatchObject({ state: "saved", receipt_date: "2026-10-23" });
  });
});
