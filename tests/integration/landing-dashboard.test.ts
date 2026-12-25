import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, commitEntryPhotoContent, configureLottery, createDatabasePool, createTenantFoundation, listSalesHistoryUploads,
  provisionIdentity, provisionTenantPrimaryOwner, readLandingLocationInfo, readPersonAccess, setPersonAccess, withTenantTransaction, readLotteryDay, readSalesHistory, saveFuelLedgerDay,
  saveFuelLedgerSettings, saveLotteryDay, setFuelLedgerStart, startEntryPhotoIntake, undoSalesHistoryUpload, uploadSalesHistory
} from "@bm/database";
import { landingAdvances, landingLocation } from "../../apps/web/lib/landing";
import { salesChart } from "../../apps/web/lib/landing-sales";
import { checkSalesHistory } from "../../apps/web/lib/sales-history-csv";

// Owner, 15 Nov 2026: the landing page for owners and managers, its sales chart and uploaded past sales (migration 145).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", owner = "", manager = "", worker = "", today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(name: string, role: "manager" | "employee"): Promise<string> {
  const user = await provisionIdentity(pool, { email: `land-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  if (role === "manager") await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: location, membershipId: id, kind: "manager",
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  return session(user);
}

async function photo(sessionId: string): Promise<string> {
  const checksum = "e".repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: location, originalFilename: "report.jpg", declaredMediaType: "image/jpeg",
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "image/jpeg",
    actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: "local-private",
    storageKey: `tenants/${tenant}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  return intake.id;
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic landing",
    legalEntityName: "Synthetic entity", locationName: "Synthetic landing station", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `land-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  manager = await member("Manny", "manager");
  worker = await member("Wendy", "employee");
  await configureLottery(pool, { sessionId: owner, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  today = (await readLotteryDay(pool, { sessionId: owner, locationId: location, businessDate: "2026-01-01" })).today;
});
afterAll(async () => { await pool.end(); });

describe("landing page", () => {
  it("tells owners, partners and managers about the location, and nobody else", async () => {
    const info = await readLandingLocationInfo(pool, { sessionId: owner, locationId: location });
    expect(info).toMatchObject({ name: "Synthetic landing station", type: "gas_station", today, owner: true });
    expect((await readLandingLocationInfo(pool, { sessionId: manager, locationId: location })).owner).toBe(false);
    await expect(readLandingLocationInfo(pool, { sessionId: worker, locationId: location })).rejects.toThrow();
  });

  it("a manager without Daily operations still gets a home page, with only the parts they may use", async () => {
    const limited = await member("Lena", "manager"), read = (sessionId: string) => landingLocation(pool, { sessionId, locationId: location, date: today, owner: false, advances: null });
    const who = (await pool.query<{ user_id: string }>("SELECT user_id FROM bm_auth.sessions WHERE id=$1", [limited])).rows[0]?.user_id ?? "";
    expect((await read(limited)).fuel).not.toBeNull();
    const membership = await withTenantTransaction(pool, tenant, async (client) => (await client.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE user_id=$1", [who])).rows[0]?.id ?? "");
    const access = await readPersonAccess(pool, { sessionId: owner, membershipId: membership, locationId: location });
    await setPersonAccess(pool, { sessionId: owner, membershipId: membership, locationId: location, version: access.version, changes: [{ area: "operations", on: false, chosen: [] }] });
    const home = await read(limited);
    expect(home).toMatchObject({ location_id: location, today, entries: [], needs: [], fuel: null, money: { rows: [], total_cents: null }, money_out: null });
    // Nothing they may not see slips in, and people of another store or role still get nothing.
    await expect(readSalesHistory(pool, { sessionId: limited, locationId: location, from: day(-5), through: today })).rejects.toThrow();
    await expect(readLandingLocationInfo(pool, { sessionId: limited, locationId: randomUUID() })).rejects.toThrow();
    // Everything taken away at the store: not even its name.
    await withTenantTransaction(pool, tenant, (client) => client.query("UPDATE bm.permission_grants SET revoked_at=statement_timestamp(), version=version+1 WHERE tenant_id=$1 AND membership_id=$2 AND revoked_at IS NULL", [tenant, membership]));
    await expect(read(limited)).rejects.toThrow();
    await expect(readLandingLocationInfo(pool, { sessionId: worker, locationId: location })).rejects.toThrow();
  });
  it("keeps today in progress, lists missed days until they are done, and shows over / short", async () => {
    const save = (businessDate: string, lotto: [number, number]) => readLotteryDay(pool, { sessionId: owner, locationId: location, businessDate })
      .then(async (view) => saveLotteryDay(pool, { sessionId: owner, locationId: location, businessDate, expectedVersion: view.day?.version ?? 0,
        lottoRegister: lotto[0], lottoActual: lotto[1], scratchRegister: null, payoutRegister: 1000, payoutActual: 1000,
        ...(view.day ? {} : { machinePhotos: [await photo(owner)], registerPhotos: [await photo(owner)] }) }));
    await save(day(-3), [10_000, 10_000]);
    await save(day(-1), [123_600, 124_000]);
    const advances = await landingAdvances(pool, owner, true);
    const view = await landingLocation(pool, { sessionId: owner, locationId: location, date: today, owner: true, advances });
    expect(view.in_progress).toBe(true);
    expect(view.entries.find((entry) => entry.key === "lottery")?.state).toBe("in_progress");
    // No POS day report sent here yet: no POS entry (tests/integration/pos-day-reports.test.ts covers it).
    expect(view.entries.find((entry) => entry.key === "pos")).toBeUndefined();
    const missed = view.needs.find((need) => need.key === "lottery");
    expect(missed).toMatchObject({ tone: "missing", since: day(-2), days: 1 });
    // Photos come with the numbers now, so saved days have them.
    expect(view.needs.find((need) => need.key === "lottery_photos")).toBeUndefined();
    expect(view.money_date).toBe(day(-1));
    expect(view.money?.rows.find((row) => row.key === "lotto")).toMatchObject({ register_cents: 123_600, actual_cents: 124_000, diff_cents: 400 });
    expect(view.money?.total_cents).toBe(400);
    expect(view.advances).not.toBeNull();

    // A day before today that is not done is missing, not "in progress".
    const past = await landingLocation(pool, { sessionId: owner, locationId: location, date: day(-2), owner: true, advances });
    expect(past.in_progress).toBe(false);
    expect(past.entries.find((entry) => entry.key === "lottery")?.state).toBe("missing");
    expect(past.money_date).toBe(day(-2));

    // Fixing the missed day takes it off the list.
    await save(day(-2), [5_000, 4_900]);
    const after = await landingLocation(pool, { sessionId: owner, locationId: location, date: today, owner: true, advances });
    expect(after.needs.find((need) => need.key === "lottery")).toBeUndefined();
  });

  it("never gives managers the advances", async () => {
    const view = await landingLocation(pool, { sessionId: manager, locationId: location, date: today, owner: false, advances: await landingAdvances(pool, manager, false) });
    expect(view.advances).toBeNull();
    expect(view.needs.some((need) => need.key.startsWith("advance"))).toBe(false);
  });

  it("shows tanks and a missing fuel closing", async () => {
    await saveFuelLedgerSettings(pool, { sessionId: owner, locationId: location, expectedVersion: 0, dieselEnabled: false, midMode: "none",
      capacities: { regular: 10_000, premium: 4_000, diesel: null, mid: null } });
    await setFuelLedgerStart(pool, { sessionId: owner, locationId: location, starts: [
      { product: "regular", start_date: day(-3), opening: 6_000 }, { product: "premium", start_date: day(-3), opening: 700 }] });
    for (const offset of [-3, -2]) await saveFuelLedgerDay(pool, { sessionId: owner, locationId: location, businessDate: day(offset), entries: [
      { product: "regular", field: "sold", value: 1_000 }, { product: "regular", field: "closing", value: offset === -3 ? 5_000 : 4_000 },
      { product: "premium", field: "sold", value: 200 }, { product: "premium", field: "closing", value: offset === -3 ? 500 : 300 }] });
    const view = await landingLocation(pool, { sessionId: owner, locationId: location, date: today, owner: true, advances: null });
    expect(view.needs.find((need) => need.key === "fuel")).toMatchObject({ since: day(-1), days: 1 });
    const premium = view.fuel?.tanks.find((tank) => tank.product === "premium");
    expect(premium?.low).toBe(true);
    expect(view.needs.some((need) => need.key === "tank_premium" && need.tone === "warning")).toBe(true);
  });
});

describe("sales chart and past sales", () => {
  it("reads past sales from a CSV and only lets the owner add them", () => {
    const text = "date,location,inside_sales,gas_sales,gal_regular,gal_mid,gal_premium,gal_diesel,period\n" +
      `${day(-370)},Synthetic landing station,3120.45,8410.20,1820,,420,,day\n` +
      `${day(-370)},Synthetic landing station,1,1,1,,1,,day\n` +
      "2025-02-30,Synthetic landing station,1,,,,,,\n" +
      `${day(-400)},Nowhere,1,,,,,,\n` +
      `${day(-369)},Synthetic landing station,"8,410.20",,,,,,\n`;
    const result = checkSalesHistory(text, [{ id: location, name: "Synthetic landing station" }], today);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ inside_cents: 312_045, gas_cents: 841_020, gal_regular: 1820, gal_mid: null });
    expect(result.problems.map((problem) => problem.row)).toEqual([3, 4, 5, 6]);
  });

  // Post-#252 audit CP12 (migration 233): accepted history before 2000 shows in Years, and month totals add up to the year.
  it("shows accepted history from 1999 in Years, with the months adding up to the year", async () => {
    const rows = [
      { location_id: location, period: "month" as const, date: "1999-01-01", inside_cents: 12_300, gas_cents: 45_600, gal_regular: 700, gal_mid: null, gal_premium: null, gal_diesel: null },
      { location_id: location, period: "month" as const, date: "1999-12-01", inside_cents: 100, gas_cents: null, gal_regular: null, gal_mid: null, gal_premium: null, gal_diesel: null },
      { location_id: location, period: "month" as const, date: "2011-06-01", inside_cents: 5_000, gas_cents: null, gal_regular: 10, gal_mid: null, gal_premium: null, gal_diesel: null }];
    const saved = await uploadSalesHistory(pool, { sessionId: owner, filename: "old.csv", rows });
    try {
      const years = (await salesChart(pool, { sessionId: owner, locationIds: [location], grain: "year", anchor: today, compare: false })).series[0]?.buckets ?? [];
      expect(years[0]?.key).toBe("1999");
      expect(years.find((b) => b.key === "1999")).toMatchObject({ inside_cents: 12_400, gas_cents: 45_600, gallons: expect.objectContaining({ regular: 700 }), uploaded: true });
      expect(years.find((b) => b.key === "2011")).toMatchObject({ inside_cents: 5_000 });
      // A year with no history in between is unknown, not zero.
      expect(years.find((b) => b.key === "2005")).toMatchObject({ inside_cents: null });
      const months = (await salesChart(pool, { sessionId: owner, locationIds: [location], grain: "month", anchor: "1999-12-31", compare: false })).series[0]?.buckets ?? [];
      const sum = months.filter((b) => b.key.startsWith("1999-")).reduce((total, b) => total + (b.inside_cents ?? 0), 0);
      expect(sum).toBe(12_400);
    } finally { await undoSalesHistoryUpload(pool, { sessionId: owner, locationId: location, uploadId: saved.id }); }
    // Nothing uploaded: Years starts at 2000 as before.
    const empty = (await salesChart(pool, { sessionId: owner, locationIds: [location], grain: "year", anchor: today, compare: false })).series[0]?.buckets ?? [];
    expect(empty.some((b) => b.key === "1999")).toBe(false);
  });

  it("adds uploaded gallons where the system has none, compares with last year and undoes an upload", async () => {
    await expect(uploadSalesHistory(pool, { sessionId: manager, filename: "x.csv", rows: [] })).rejects.toThrow();
    const lastYear = `${Number(day(-2).slice(0, 4)) - 1}${day(-2).slice(4)}`;
    const rows = [{ location_id: location, period: "day" as const, date: lastYear, inside_cents: 100, gas_cents: 200, gal_regular: 900, gal_mid: null, gal_premium: 100, gal_diesel: null },
      { location_id: location, period: "day" as const, date: day(-2), inside_cents: null, gas_cents: null, gal_regular: 5, gal_mid: null, gal_premium: 5, gal_diesel: null }];
    await expect(uploadSalesHistory(pool, { sessionId: manager, filename: "x.csv", rows })).rejects.toThrow();
    const saved = await uploadSalesHistory(pool, { sessionId: owner, filename: "past.csv", rows });
    expect(saved.rows).toBe(2);
    expect((await readSalesHistory(pool, { sessionId: manager, locationId: location, from: lastYear, through: today })).rows).toHaveLength(2);
    const chart = await salesChart(pool, { sessionId: owner, locationIds: [location], grain: "day", anchor: day(-2), compare: true });
    const series = chart.series[0];
    // The Fuel page's own number wins over the uploaded one for the same day.
    expect(series?.buckets.find((bucket) => bucket.key === day(-2))?.gallons.total).toBe(1_200);
    expect(series?.compare?.find((bucket) => bucket.key === lastYear)).toMatchObject({ uploaded: true, gallons: expect.objectContaining({ total: 1_000 }) });
    expect(chart.available).toEqual({ gallons: true, gas_dollars: true, inside: true });
    const uploads = await listSalesHistoryUploads(pool, { sessionId: owner, locationId: location });
    expect(uploads.uploads[0]).toMatchObject({ filename: "past.csv", rows: 2 });
    await undoSalesHistoryUpload(pool, { sessionId: owner, locationId: location, uploadId: saved.id });
    expect((await readSalesHistory(pool, { sessionId: owner, locationId: location, from: lastYear, through: today })).rows).toHaveLength(0);
  });
});
