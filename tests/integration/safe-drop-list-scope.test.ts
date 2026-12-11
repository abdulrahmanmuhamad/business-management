import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, statfs, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, createDatabasePool, createRegisterConnection, createSafeDrop, createTenantFoundation,
  databaseErrorCode, delegatePermission, getSafeDrop, listSafeDrops, provisionIdentity, provisionTenantPrimaryOwner,
  startRecoverableCustomerSetup, withApplicationTransaction,
  type DatabasePool, type SafeDropCreateResult, type SafeDropPage
} from "@bm/database";
import { operationsDatabaseError } from "../../apps/web/lib/operations-api.js";
import { migrationChecksums } from "../../packages/database/scripts/migration-checksum.mjs";

const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, runtimeUrl = process.env.TEST_DATABASE_URL;
if (migrationUrl === undefined || runtimeUrl === undefined) throw Error("Isolated test URLs are required.");
const selected = new URL(migrationUrl), appSelected = new URL(runtimeUrl);
if (!["127.0.0.1", "localhost", "[::1]"].includes(selected.hostname) || !selected.pathname.endsWith("_test") ||
    selected.hostname !== appSelected.hostname || selected.port !== appSelected.port || selected.pathname !== appSelected.pathname) {
  throw Error("List scope rehearsal requires matched loopback disposable test URLs.");
}
const admin = createDatabasePool(migrationUrl);
const upgradeName = `bm265_${randomUUID().replaceAll("-", "")}_test`, cleanName = `bm265_${randomUUID().replaceAll("-", "")}_test`;
const signature = "bm.list_safe_drops(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer)";
const legacySignature = "bm.list_safe_drops(uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer)";
const calendarSignature = "bm.operations_business_day_for_date(uuid,uuid,date,boolean)";
const anchor = "  IF NOT FOUND THEN RAISE EXCEPTION 'operations read not authorized' USING ERRCODE='42501'; END IF;\n";
const legacyAnchor = "  IF NOT FOUND THEN RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501'; END IF;\n";
const guard = "  -- CORE-01.LIST-SCOPE: session-derived tenant scope precedes calendar work.\n" +
  "  IF NOT EXISTS (\n" +
  "    SELECT 1 FROM bm.locations AS location\n" +
  "     WHERE location.tenant_id=context.tenant_id AND location.id=requested_location_id\n" +
  "  ) THEN\n" +
  "    RAISE EXCEPTION 'Safe Drop location not found' USING ERRCODE='BM404';\n" +
  "  END IF;\n";
interface Actor { user: string; session: string; membership: string }
interface Tenant { tenant: string; location: string; owner: Actor; email: string }
interface Metadata { oid: number; body: string; owner: string; acl: string | null; volatility: string; security_definer: boolean; config: readonly string[]; args: string; result: string }
let inspector: DatabasePool, runtime: DatabasePool, clean: DatabasePool, cleanRuntime: DatabasePool, fixtureRoot = "";
let a: Tenant, b: Tenant, partner: Actor, denied: Actor, originals: SafeDropCreateResult[], baseline: SafeDropPage, baselineSecond: SafeDropPage;
let oldMetadata: Metadata, baselinePartner: SafeDropPage, beforeHistory: unknown[], beforeRows: unknown[], beforeControls: unknown[], beforeRelations: unknown[], beforeFunctions: unknown[];
let upgradedHistory: unknown[], replayHistory: unknown[], inventory: { name: string; checksum: string }[];
let baselineDenial: { code?: string; status: number }, baselineForeign: { code?: string; status: number }, calendarDefinition = "";
let oldLegacyMetadata: Metadata, intermediateMetadata: Metadata, intermediateLegacyMetadata: Metadata, intermediateHistory: unknown[], beforeSignatures: unknown[];
let legacyBaseline: SafeDropPage, legacySecond: SafeDropPage, legacyPartner: SafeDropPage, legacyDenied: { code?: string; status: number }, legacyForeign: { code?: string; status: number };
const occurredAt = new Date().toISOString(), businessDate = occurredAt.slice(0, 10);
function firstOriginal(): SafeDropCreateResult {
  const original = originals[0];
  if (original === undefined) throw Error("Original Safe Drop fixture is missing.");
  return original;
}

async function outcome(work: Promise<unknown>): Promise<{ code?: string; status: number }> {
  try { await work; return { status: 200 }; }
  catch (error) { return { code: databaseErrorCode(error), status: operationsDatabaseError(error, "list").status }; }
}
async function newSession(user: string, tenant: string | null, lifetime = "4 hours"): Promise<string> {
  const id = randomUUID();
  await inspector.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES($1,$2,$3,clock_timestamp()+$4::interval,'passkey',clock_timestamp(),$5)`, [id, user, randomUUID(), lifetime, tenant]);
  return id;
}
async function tenant(label: string): Promise<Tenant> {
  const tid = randomUUID(), location = randomUUID(), email = `scope-${randomUUID()}@example.invalid`;
  await createTenantFoundation(runtime, { tenantId: tid, locationId: location, legalEntityId: randomUUID(),
    tenantName: `Synthetic list scope ${label}`, legalEntityName: `Synthetic scope ${label} entity`, locationName: `Synthetic scope ${label} location`,
    locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, businessDayCutoff: "00:00", pncWindowCutoff: "22:00" });
  const user = await provisionIdentity(runtime, { email, name: `Synthetic scope ${label} owner`, emailVerified: true });
  const membership = await provisionTenantPrimaryOwner(runtime, tid, user);
  return { tenant: tid, location, email, owner: { user, membership, session: await newSession(user, tid) } };
}
function page(actor: Actor, location = a.location, continuation?: Parameters<typeof listSafeDrops>[1]["continuation"]): Promise<SafeDropPage> {
  return listSafeDrops(runtime, { sessionId: actor.session, locationId: location, businessDate, limit: 1, ...(continuation === undefined ? {} : { continuation }) });
}
function legacyPage(actor: Actor, location = a.location, continuation?: Parameters<typeof listSafeDrops>[1]["continuation"]): Promise<SafeDropPage> {
  return withApplicationTransaction(runtime, async client => {
    const result = await client.query<{ result: SafeDropPage }>("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,$4::uuid,$5::timestamptz,$6::timestamptz,$7::uuid,1) result",
      [actor.session, location, businessDate, continuation?.snapshotId ?? null, continuation?.asOf ?? null, continuation?.after?.occurredAt ?? null, continuation?.after?.recordId ?? null]);
    if (result.rows[0] === undefined) throw Error("Historical list fixture returned no result.");
    return result.rows[0].result;
  });
}
async function metadata(requestedSignature = signature): Promise<Metadata> {
  const result = await inspector.query<Metadata>(`SELECT p.oid,p.prosrc body,p.proowner::regrole::text owner,p.proacl::text acl,
    p.provolatile volatility,p.prosecdef security_definer,p.proconfig config,pg_get_function_arguments(p.oid) args,
    pg_get_function_result(p.oid) result FROM pg_proc p WHERE p.oid=$1::regprocedure`, [requestedSignature]);
  if (!result.rows[0]) throw Error("Expected current Safe Drop list function.");
  return result.rows[0];
}
async function rows(): Promise<unknown[]> {
  const output = [];
  for (const table of ["operation_records", "operation_record_revisions", "safe_drop_revisions", "idempotency_records", "audit_events", "outbox_events", "business_days", "customer_setups", "customer_setup_recovery_receipts"]) {
    const result = await inspector.query(`SELECT to_jsonb(x)::text value FROM bm.${table} x ORDER BY to_jsonb(x)::text`);
    output.push({ table, rows: result.rows });
  }
  return output;
}
async function controls(): Promise<unknown[]> {
  const output = [];
  for (const table of ["register_intake_control", "register_intake_allowlist", "customer_onboarding_recovery_control", "customer_onboarding_recovery_users"]) {
    output.push({ table, rows: (await inspector.query(`SELECT to_jsonb(x)::text value FROM bm.${table} x ORDER BY to_jsonb(x)::text`)).rows });
  }
  return output;
}
async function relations(): Promise<unknown[]> {
  return (await inspector.query(`SELECT c.oid,c.relname,c.relkind,c.relowner,c.relacl::text,c.relrowsecurity,c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='bm' ORDER BY c.oid`)).rows;
}
async function otherFunctions(): Promise<unknown[]> {
  return (await inspector.query(`SELECT p.oid,pg_get_functiondef(p.oid) definition,p.proacl::text acl FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm' AND p.prokind='f' AND p.oid NOT IN($1::regprocedure,$2::regprocedure) ORDER BY p.oid`, [signature, legacySignature])).rows;
}
async function signatures(): Promise<unknown[]> {
  return (await inspector.query("SELECT p.oid::regprocedure::text signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm' AND p.proname='list_safe_drops' ORDER BY signature")).rows;
}
function migrate(source: string, targetUrl: string): void {
  const target = new URL(targetUrl);
  if (target.hostname !== selected.hostname || target.port !== selected.port || ![upgradeName, cleanName].includes(target.pathname.slice(1))) throw Error("Unexpected migration target.");
  const result = spawnSync(process.execPath, [join(source, "packages/database/scripts/migrate.mjs")], {
    cwd: source, env: { ...process.env, MIGRATION_DATABASE_URL: targetUrl }, encoding: "utf8", timeout: 30_000, maxBuffer: 4_000_000
  });
  if (result.status !== 0) throw Error(`Actual migration runner failed: ${String(result.status)} ${result.stderr.slice(-2000)}`);
}
async function history(pool: DatabasePool): Promise<unknown[]> {
  return (await pool.query("SELECT name,checksum,applied_at::text applied_at FROM bm_migrations.applied ORDER BY name")).rows;
}

beforeAll(async () => {
  const directory = resolve("packages/database/migrations"), artifactParent = resolve(".local", "safe-drop-list-scope");
  inventory = await Promise.all((await readdir(directory)).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort()
    .map(async name => ({ name, checksum: migrationChecksums(await readFile(join(directory, name))).checksum })));
  await mkdir(artifactParent, { recursive: true }); const capacity = await statfs(artifactParent, { bigint: true });
  if (capacity.bavail * capacity.bsize < 1_073_741_824n) throw Error("Insufficient workspace migration rehearsal reserve.");
  fixtureRoot = await mkdtemp(join(artifactParent, "source264-"));
  for (const path of ["scripts", "migrations"]) await mkdir(join(fixtureRoot, "packages/database", path), { recursive: true });
  for (const file of ["migrate.mjs", "migration-checksum.mjs"]) await copyFile(resolve("packages/database/scripts", file), join(fixtureRoot, "packages/database/scripts", file));
  for (const file of inventory.filter(file => Number(file.name.slice(0, 3)) <= 264)) await copyFile(join(directory, file.name), join(fixtureRoot, "packages/database/migrations", file.name));
  await symlink(resolve("packages/database/node_modules"), join(fixtureRoot, "packages/database/node_modules"), process.platform === "win32" ? "junction" : "dir");
  await admin.query(`CREATE DATABASE "${upgradeName}"`); await admin.query(`CREATE DATABASE "${cleanName}"`);
  const upgrade = new URL(migrationUrl), app = new URL(runtimeUrl), empty = new URL(migrationUrl), emptyApp = new URL(runtimeUrl);
  upgrade.pathname = app.pathname = `/${upgradeName}`; empty.pathname = emptyApp.pathname = `/${cleanName}`;
  inspector = createDatabasePool(upgrade.toString()); runtime = createDatabasePool(app.toString()); clean = createDatabasePool(empty.toString()); cleanRuntime = createDatabasePool(emptyApp.toString());
  migrate(fixtureRoot, upgrade.toString()); a = await tenant("A"); b = await tenant("B");
  const partnerUser = await provisionIdentity(runtime, { email: `scope-partner-${randomUUID()}@example.invalid`, name: "Synthetic scope partner", emailVerified: true });
  const partnerMembership = await addTenantMembership(runtime, { tenantId: a.tenant, actorUserId: a.owner.user, subjectUserId: partnerUser, role: "partner", idempotencyKey: randomUUID() });
  await delegatePermission(runtime, { tenantId: a.tenant, actorUserId: a.owner.user, subjectMembershipId: partnerMembership,
    grant: { locationId: a.location, feature: "operations", actions: ["view"], fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID() });
  partner = { user: partnerUser, membership: partnerMembership, session: await newSession(partnerUser, a.tenant) };
  const deniedUser = await provisionIdentity(runtime, { email: `scope-denied-${randomUUID()}@example.invalid`, name: "Synthetic unassigned manager", emailVerified: true }), deniedMembership = randomUUID();
  // Deliberate permission-negative fixture: an active manager with no location assignment/grant.
  await inspector.query("INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,activated_at) VALUES($1,$2,$3,'manager','active',clock_timestamp())", [a.tenant, deniedMembership, deniedUser]);
  denied = { user: deniedUser, membership: deniedMembership, session: await newSession(deniedUser, a.tenant) };
  originals = [];
  for (const minorUnits of ["1234", "5678"]) originals.push(await createSafeDrop(runtime, { sessionId: a.owner.session,
    locationId: a.location, occurredAt, category: "Reg Safe", amount: { currency: "USD", minorUnits }, pncMachineId: null,
    notes: "Synthetic list scope immutable original", idempotencyKey: randomUUID() }));
  baseline = await page(a.owner); if (baseline.nextKey === null) throw Error("Expected original cursor fixture.");
  baselineSecond = await page(a.owner, a.location, { snapshotId: baseline.snapshotId, asOf: baseline.asOf, after: baseline.nextKey });
  baselinePartner = await page(partner); baselineDenial = await outcome(page(denied)); baselineForeign = await outcome(page(b.owner));
  legacyBaseline = await legacyPage(a.owner); if (legacyBaseline.nextKey === null) throw Error("Expected historical cursor fixture.");
  legacySecond = await legacyPage(a.owner, a.location, { snapshotId: legacyBaseline.snapshotId, asOf: legacyBaseline.asOf, after: legacyBaseline.nextKey });
  legacyPartner = await legacyPage(partner); legacyDenied = await outcome(legacyPage(denied)); legacyForeign = await outcome(legacyPage(b.owner));
  // Populate and then disable the existing264 gates; accepted aliases must survive265 even while rollout is off.
  await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [a.owner.user]);
  await inspector.query("UPDATE bm.customer_onboarding_recovery_control SET enabled=true WHERE singleton");
  await inspector.query("INSERT INTO bm.customer_onboarding_recovery_users(user_id,enabled) VALUES($1,true)", [a.owner.user]);
  const intent = { owner_email: b.email, business_name: "Synthetic scope receipt business", legal_name: "Synthetic scope receipt LLC", location_name: "Synthetic scope receipt location",
    location_type: "gas_station" as const, timezone: "America/New_York", business_day_cutoff: "06:30", pnc_window_cutoff: "21:30" };
  await startRecoverableCustomerSetup(runtime, a.owner.session, intent, randomUUID()); await startRecoverableCustomerSetup(runtime, a.owner.session, intent, randomUUID());
  await inspector.query("UPDATE bm.customer_onboarding_recovery_control SET enabled=false WHERE singleton");
  await inspector.query("UPDATE bm.customer_onboarding_recovery_users SET enabled=false WHERE user_id=$1", [a.owner.user]);
  const connection = await createRegisterConnection(runtime, { sessionId: a.owner.session, locationId: a.location, system: "naxml_generic", collector: "folder",
    label: "Synthetic disabled scope source", settings: { path: "/synthetic-unused" }, secretsEnc: null, secretNames: [] });
  await inspector.query("INSERT INTO bm.register_intake_allowlist(tenant_id,connection_id,enabled,approval_reference) VALUES($1,$2,false,'synthetic disabled scope fixture')", [a.tenant, connection.created_id]);
  oldMetadata = await metadata(); oldLegacyMetadata = await metadata(legacySignature); beforeSignatures = await signatures();
  calendarDefinition = (await inspector.query<{ definition: string }>("SELECT pg_get_functiondef($1::regprocedure) definition", [calendarSignature])).rows[0]?.definition ?? "";
  beforeHistory = await history(inspector); beforeRows = await rows(); beforeControls = await controls(); beforeRelations = await relations(); beforeFunctions = await otherFunctions();
  //265 was already rehearsed and is immutable: apply it through the actual runner before the new266 step.
  const migration265 = inventory.find(file => file.name.startsWith("265_")); if (migration265 === undefined) throw Error("Expected immutable265 source.");
  await copyFile(join(directory, migration265.name), join(fixtureRoot, "packages/database/migrations", migration265.name));
  migrate(fixtureRoot, upgrade.toString()); intermediateHistory = await history(inspector);
  intermediateMetadata = await metadata(); intermediateLegacyMetadata = await metadata(legacySignature);
  migrate(process.cwd(), upgrade.toString()); upgradedHistory = await history(inspector);
  migrate(process.cwd(), upgrade.toString()); replayHistory = await history(inspector); migrate(process.cwd(), empty.toString());
}, 120_000);

afterAll(async () => {
  for (const pool of [runtime, inspector, cleanRuntime, clean]) if (pool !== undefined) await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${upgradeName}" WITH (FORCE)`); await admin.query(`DROP DATABASE IF EXISTS "${cleanName}" WITH (FORCE)`); await admin.end();
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});

describe("CORE-01 list location scope", () => {
  it("uses exact clean/populated264→265→266 runner+replay inventory and preserves every prior receipt timestamp", async () => {
    const expected = inventory.map(({ name, checksum }) => ({ name, checksum }));
    expect((await clean.query("SELECT name,checksum FROM bm_migrations.applied ORDER BY name")).rows).toEqual(expected);
    expect((await inspector.query("SELECT name,checksum FROM bm_migrations.applied ORDER BY name")).rows).toEqual(expected);
    expect(beforeHistory).toHaveLength(264); expect(intermediateHistory).toHaveLength(265);
    expect(intermediateHistory.slice(0, 264)).toEqual(beforeHistory); expect(upgradedHistory.slice(0, intermediateHistory.length)).toEqual(intermediateHistory); expect(replayHistory).toEqual(upgradedHistory);
    expect(await rows()).toEqual(beforeRows); expect(await controls()).toEqual(beforeControls);
  });

  it("guards exactly both existing signatures while retaining each body/OID/ACL and every other helper", async () => {
    const current = await metadata(); expect(current.body).toBe(oldMetadata.body.replace(anchor, anchor + guard));
    expect({ ...current, body: "" }).toEqual({ ...oldMetadata, body: "" });
    expect(current).toEqual(intermediateMetadata); expect(intermediateLegacyMetadata).toEqual(oldLegacyMetadata);
    const historical = await metadata(legacySignature); expect(historical.body).toBe(oldLegacyMetadata.body.replace(legacyAnchor, legacyAnchor + guard));
    expect({ ...historical, body: "" }).toEqual({ ...oldLegacyMetadata, body: "" });
    expect(await otherFunctions()).toEqual(beforeFunctions); expect(await relations()).toEqual(beforeRelations);
    const expected = (await inspector.query("SELECT $1::regprocedure::text signature UNION ALL SELECT $2::regprocedure::text signature ORDER BY signature", [signature, legacySignature])).rows;
    expect(beforeSignatures).toEqual(expected); expect(await signatures()).toEqual(expected);
    await inspector.query("SELECT bm.customer_export_assert_coverage()");
    expect((await clean.query("SELECT enabled FROM bm.register_intake_control")).rows).toEqual([{ enabled: false }]);
    expect((await clean.query("SELECT enabled FROM bm.customer_onboarding_recovery_control")).rows).toEqual([{ enabled: false }]);
    expect((await clean.query("SELECT count(*)::int n FROM bm.customer_onboarding_recovery_users")).rows[0]?.n).toBe(0);
  });

  it("returns the identical authorized frozen records/totals/cursors and immutable author/amount", async () => {
    expect(await page(a.owner, a.location, { snapshotId: baseline.snapshotId, asOf: baseline.asOf })).toEqual(baseline);
    if (baseline.nextKey === null) throw Error("Missing expected baseline cursor.");
    expect(await page(a.owner, a.location, { snapshotId: baseline.snapshotId, asOf: baseline.asOf, after: baseline.nextKey })).toEqual(baselineSecond);
    const found = await getSafeDrop(runtime, { sessionId: a.owner.session, locationId: a.location, recordId: firstOriginal().id });
    expect(found).toMatchObject({ originalAuthorId: a.owner.membership, amount: { currency: "USD", minorUnits: "1234" } });
    expect([...baseline.items, ...baselineSecond.items].map(item => item.id).sort()).toEqual(originals.map(item => item.id).sort());
    expect(baseline.totals.total.minorUnits).toBe("6912");
  });

  it("independently retains historical nine-argument frozen pagination, totals, owner and delegated-partner reads", async () => {
    expect(await legacyPage(a.owner, a.location, { snapshotId: legacyBaseline.snapshotId, asOf: legacyBaseline.asOf })).toEqual(legacyBaseline);
    if (legacyBaseline.nextKey === null) throw Error("Missing historical baseline cursor.");
    expect(await legacyPage(a.owner, a.location, { snapshotId: legacyBaseline.snapshotId, asOf: legacyBaseline.asOf, after: legacyBaseline.nextKey })).toEqual(legacySecond);
    expect(await legacyPage(partner, a.location, { snapshotId: legacyPartner.snapshotId, asOf: legacyPartner.asOf })).toEqual(legacyPartner);
    const items = [...legacyBaseline.items, ...legacySecond.items];
    expect(items.map(item => item.id).sort()).toEqual(originals.map(item => item.id).sort());
    expect(items.map(item => item.originalAuthorId)).toEqual([a.owner.membership, a.owner.membership]);
    expect(items.map(item => item.amount.minorUnits).sort()).toEqual(["1234", "5678"]);
    expect(legacyBaseline.totals.total.minorUnits).toBe("6912");
  });

  it("returns structured404 for foreign and absent locations after a valid actual session", async () => {
    expect(baselineForeign).toEqual({ code: "BM503", status: 503 });
    expect(await outcome(page(b.owner))).toEqual({ code: "BM404", status: 404 });
    expect(await outcome(page(a.owner, randomUUID()))).toEqual({ code: "BM404", status: 404 });
    expect(await getSafeDrop(runtime, { sessionId: b.owner.session, locationId: a.location, recordId: firstOriginal().id })).toBeNull();
    expect(await outcome(withApplicationTransaction(runtime, c => c.query(`SELECT ${signature.slice(0, signature.indexOf("("))}($1,NULL,NULL,$2::date,'active',NULL,NULL,NULL,NULL,1)`, [a.owner.session, businessDate])))).toEqual({ code: "BM404", status: 404 });
  });

  it("independently guards historical nine-argument foreign/absent/null scope while preserving same-tenant403", async () => {
    expect(legacyForeign).toEqual({ code: "BM503", status: 503 });
    expect(await outcome(legacyPage(b.owner))).toEqual({ code: "BM404", status: 404 });
    expect(await outcome(legacyPage(a.owner, randomUUID()))).toEqual({ code: "BM404", status: 404 });
    expect(legacyDenied).toEqual({ code: "42501", status: 403 }); expect(await outcome(legacyPage(denied))).toEqual(legacyDenied);
    expect(await outcome(withApplicationTransaction(runtime, c => c.query("SELECT bm.list_safe_drops($1,NULL,NULL,$2::date,NULL,NULL,NULL,NULL,1)", [a.owner.session, businessDate])))).toEqual({ code: "BM404", status: 404 });
  });

  it("uses the actual selected session tenant rather than a caller-supplied tenant GUC", async () => {
    expect(await outcome(withApplicationTransaction(runtime, async client => {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [a.tenant]);
      return client.query("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,'active',NULL,NULL,NULL,NULL,1)", [b.owner.session, a.location, businessDate]);
    }))).toEqual({ code: "BM404", status: 404 });
    expect(await outcome(withApplicationTransaction(runtime, async client => {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [a.tenant]);
      return client.query("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,NULL,NULL,NULL,NULL,1)", [b.owner.session, a.location, businessDate]);
    }))).toEqual({ code: "BM404", status: 404 });
  });

  it("preserves same-tenant permission403 and the allowed partner view", async () => {
    expect(baselineDenial).toEqual({ code: "42501", status: 403 }); expect(await outcome(page(denied))).toEqual(baselineDenial);
    expect(await page(partner, a.location, { snapshotId: baselinePartner.snapshotId, asOf: baselinePartner.asOf })).toEqual(baselinePartner);
  });

  it("refuses invalid/revoked/expired actual sessions before location scope disclosure", async () => {
    const expired = { ...a.owner, session: await newSession(a.owner.user, a.tenant, "-1 second") };
    const revoked = { ...a.owner, session: await newSession(a.owner.user, a.tenant) };
    // Only this disposable fixture session is revoked; no financial, alias or other history is deleted.
    await inspector.query("DELETE FROM bm_auth.sessions WHERE id=$1", [revoked.session]);
    for (const actor of [{ ...a.owner, session: randomUUID() }, expired, revoked]) {
      for (const read of [page, legacyPage]) {
        const authorizedScope = await outcome(read(actor)), absentScope = await outcome(read(actor, randomUUID()));
        expect(authorizedScope).toEqual({ code: "42501", status: 403 }); expect(absentScope).toEqual(authorizedScope);
      }
    }
  });

  it("does not remap genuine calendar/database errors for an existing authorized location", async () => {
    expect(calendarDefinition).not.toBe("");
    for (const code of ["BM503", "57014"]) {
      const fault = calendarDefinition.replace("\nBEGIN\n", `\nBEGIN\n  RAISE EXCEPTION 'Synthetic calendar availability fault' USING ERRCODE='${code}';\n`);
      expect(fault).not.toBe(calendarDefinition);
      try {
        // Fault injection is confined to this test's own database and restored exactly in finally.
        await inspector.query(fault);
        for (const read of [page, legacyPage]) {
          expect(await outcome(read(a.owner))).toEqual({ code, status: 503 });
          expect(await outcome(read(b.owner))).toEqual({ code: "BM404", status: 404 });
        }
      } finally { await inspector.query(calendarDefinition); }
    }
    expect(await page(a.owner, a.location, { snapshotId: baseline.snapshotId, asOf: baseline.asOf })).toEqual(baseline);
  });

  it("retains existing malformed range/cursor/status validation instead of broad exception translation", async () => {
    expect(await outcome(withApplicationTransaction(runtime, c => c.query("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,'unknown',NULL,NULL,NULL,NULL,1)", [a.owner.session, a.location, businessDate])))).toEqual({ code: "BM422", status: 422 });
    expect(await outcome(withApplicationTransaction(runtime, c => c.query("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,'active',$4,NULL,NULL,NULL,1)", [a.owner.session, a.location, businessDate, randomUUID()])))).toEqual({ code: "BM422", status: 422 });
    expect(await outcome(withApplicationTransaction(runtime, c => c.query("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,NULL,NULL,NULL,NULL,0)", [a.owner.session, a.location, businessDate])))).toEqual({ code: "BM422", status: 422 });
    expect(await outcome(withApplicationTransaction(runtime, c => c.query("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,$4,NULL,NULL,NULL,1)", [a.owner.session, a.location, businessDate, randomUUID()])))).toEqual({ code: "BM422", status: 422 });
  });

  it("preserves alias/control rows and immutable financial/queue receipts after all reads and fault recovery", async () => {
    expect(await rows()).toEqual(beforeRows); expect(await controls()).toEqual(beforeControls);
    expect(await otherFunctions()).toEqual(beforeFunctions); expect(await relations()).toEqual(beforeRelations);
    expect(await history(inspector)).toEqual(upgradedHistory);
    expect(await outcome(withApplicationTransaction(cleanRuntime, c => c.query("SELECT bm.list_safe_drops($1,NULL,$2,$3::date,'active',NULL,NULL,NULL,NULL,1)", [randomUUID(), randomUUID(), businessDate])))).toEqual({ code: "42501", status: 403 });
  });
});
