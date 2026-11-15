import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addLotteryCell, addLotteryPhotos, addTenantMembership, assignLocation, changeLotteryPack, commitEntryPhotoContent, configureLottery,
  createDatabasePool, createTenantFoundation, fixLotteryPack, getEntryPhotoRecord, provisionIdentity, provisionTenantPrimaryOwner,
  readLotteryDay, readLotteryPeriod, removeLotteryCell, removeLotteryPhoto, saveLotteryCarryOver, saveLotteryClosings, saveLotteryDay,
  startEntryPhotoIntake
} from "@bm/database";

// Owner, 15 Nov 2026: Lottery redesign. Day lines (Register / Actual), report photos, scratch-off table of cells and
// packs with daily closings, new / replaced packs, cells added and removed, carry over a missed day, period view.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", owner = "", alice = "", bob = "", today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const base = (sessionId: string) => ({ sessionId, locationId: location });
const view = (sessionId: string, businessDate = today) => readLotteryDay(pool, { ...base(sessionId), businessDate });
const pack = { gameName: "Lucky 7s", bookNumber: "0221", direction: "down" as const, closing: null };

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function employee(name: string): Promise<string> {
  const user = await provisionIdentity(pool, { email: `lot-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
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
const fail = (): never => { throw new Error("Missing value"); };
const refused = (constraint: string) => expect.objectContaining({ constraint });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic lottery",
    legalEntityName: "Synthetic entity", locationName: "Synthetic lottery station", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `lot-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  await configureLottery(pool, { sessionId: owner, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  alice = await employee("Alice"); bob = await employee("Bob");
  today = (await view(owner, "2026-01-01")).today;
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("Lottery redesign", () => {
  it("builds the scratch-off table and works out sold and totals, packs counting down or up", async () => {
    const first = await view(alice, day(-1));
    expect(first).toMatchObject({ can_write: true, manage: false, cells: 0, table: [], lines: { scratch: { actual: null } } });
    await addLotteryCell(pool, { ...base(alice), businessDate: day(-1), cellNumber: 1, ...pack, ticketCents: 1000, opening: 31 });
    await addLotteryCell(pool, { ...base(alice), businessDate: day(-1), cellNumber: 39, ...pack, gameName: "Bingo", ticketCents: 200, opening: 28, direction: "up" });
    await expect(addLotteryCell(pool, { ...base(bob), businessDate: day(-1), cellNumber: 1, ...pack, ticketCents: 500, opening: 10 })).rejects.toEqual(refused("lottery_cell_taken"));
    const yesterday = await view(alice, day(-1));
    await saveLotteryClosings(pool, { ...base(alice), businessDate: day(-1), items: yesterday.table.map((row) => ({ packId: row.pack_id, closing: row.cell_number === 1 ? 30 : 46 })) });
    const after = await view(bob, day(-1));
    expect(after.table.map((row) => [row.cell_number, row.opening, row.closing, row.sold, row.total_cents])).toEqual([[1, 31, 30, 1, 1000], [39, 28, 46, 18, 3600]]);
    expect(after.lines.scratch).toMatchObject({ actual: 4600, missing: 0 });
    // Today the opening is yesterday's closing; a number that does not fit the direction is refused.
    const now = await view(alice);
    expect(now.table.map((row) => [row.cell_number, row.opening, row.closing])).toEqual([[1, 30, null], [39, 46, null]]);
    expect(now.lines.scratch).toMatchObject({ actual: 0, missing: 2 });
    const cell1 = now.table[0] ?? fail();
    await expect(saveLotteryClosings(pool, { ...base(alice), businessDate: today, items: [{ packId: cell1.pack_id, closing: 31 }] })).rejects.toEqual(refused("lottery_number_range"));
  });

  it("a sold-out pack and its new pack both count toward the day", async () => {
    const now = await view(alice), cell1 = now.table.find((row) => row.cell_number === 1) ?? fail();
    await changeLotteryPack(pool, { ...base(alice), businessDate: today, cellId: cell1.cell_id, expectedPackId: cell1.pack_id, lastNumber: 0, reason: "sold_out",
      gameName: "Cash Blast", bookNumber: "", ticketCents: 500, opening: 50, direction: "down", closing: 47 });
    await expect(changeLotteryPack(pool, { ...base(bob), businessDate: today, cellId: cell1.cell_id, expectedPackId: cell1.pack_id, lastNumber: 0, reason: "sold_out",
      gameName: "Cash Blast", bookNumber: "", ticketCents: 500, opening: 50, direction: "down", closing: null })).rejects.toEqual(refused("lottery_version"));
    const rows = (await view(bob)).table.filter((row) => row.cell_number === 1);
    expect(rows.map((row) => [row.game_name, row.opening, row.closing, row.sold, row.total_cents, row.started_today, row.end_reason, row.can_close]))
      .toEqual([["Lucky 7s", 30, 0, 30, 30000, false, "sold_out", false], ["Cash Blast", 50, 47, 3, 1500, true, null, false]]);
  });

  it("replaces a pack that does not sell and removes a cell; the tickets left are not sold", async () => {
    const now = await view(owner), cell39 = now.table.find((row) => row.cell_number === 39) ?? fail();
    await changeLotteryPack(pool, { ...base(bob), businessDate: today, cellId: cell39.cell_id, expectedPackId: cell39.pack_id, lastNumber: 48, reason: "replaced",
      gameName: "Gold Rush", bookNumber: "77", ticketCents: 1000, opening: 30, direction: "down", closing: null });
    const added = await addLotteryCell(pool, { ...base(bob), businessDate: today, cellNumber: 5, ...pack, ticketCents: 2000, opening: 10 });
    await removeLotteryCell(pool, { ...base(bob), businessDate: today, cellId: added.cell_id, expectedPackId: added.pack_id, lastNumber: 8 });
    const rows = (await view(owner)).table;
    expect(rows.filter((row) => row.cell_number === 39).map((row) => [row.sold, row.total_cents, row.end_reason])).toEqual([[2, 400, "replaced"], [null, null, null]]);
    expect(rows.filter((row) => row.cell_number === 5).map((row) => [row.sold, row.total_cents, row.end_reason])).toEqual([[2, 4000, "removed"]]);
    expect((await view(owner, day(1) > today ? today : today)).cells).toBe(2);
  });

  it("saves the day lines; a saved value is changed only by its saver, a manager within 36 hours, or the owner", async () => {
    // The report photos come with the numbers (owner, 15 Nov 2026).
    await expect(saveLotteryDay(pool, { ...base(alice), businessDate: today, expectedVersion: 0, lottoRegister: 123600, lottoActual: 124000, scratchRegister: 85000, payoutRegister: null, payoutActual: null }))
      .rejects.toEqual(refused("lottery_photo_required_machine"));
    await expect(saveLotteryDay(pool, { ...base(alice), businessDate: today, expectedVersion: 0, lottoRegister: 123600, lottoActual: 124000, scratchRegister: 85000, payoutRegister: null, payoutActual: null,
      machinePhotos: [await photo(alice)] })).rejects.toEqual(refused("lottery_photo_required_register"));
    await saveLotteryDay(pool, { ...base(alice), businessDate: today, expectedVersion: 0, lottoRegister: 123600, lottoActual: 124000, scratchRegister: 85000, payoutRegister: null, payoutActual: null,
      machinePhotos: [await photo(alice)], registerPhotos: [await photo(alice)] });
    let now = await view(bob);
    expect(now.photos.map((item) => item.kind)).toEqual(["machine", "register"]);
    expect(now.lines.lotto).toEqual({ register: 123600, actual: 124000 });
    expect(now.day).toMatchObject({ created_by: "Alice", can_change: false });
    // Bob fills the blank lines but cannot change Alice's values.
    await saveLotteryDay(pool, { ...base(bob), businessDate: today, expectedVersion: (now.day ?? fail()).version, lottoRegister: 123600, lottoActual: 124000, scratchRegister: 85000, payoutRegister: 31000, payoutActual: 30000 });
    now = await view(bob);
    await expect(saveLotteryDay(pool, { ...base(bob), businessDate: today, expectedVersion: (now.day ?? fail()).version, lottoRegister: 1, lottoActual: 124000, scratchRegister: 85000, payoutRegister: 31000, payoutActual: 30000 }))
      .rejects.toEqual(refused("lottery_not_yours"));
    await expect(saveLotteryDay(pool, { ...base(alice), businessDate: today, expectedVersion: 1, lottoRegister: 1, lottoActual: 1, scratchRegister: 1, payoutRegister: 1, payoutActual: 1 }))
      .rejects.toEqual(refused("lottery_version"));
    await saveLotteryDay(pool, { ...base(owner), businessDate: today, expectedVersion: (now.day ?? fail()).version, lottoRegister: 123500, lottoActual: 124000, scratchRegister: 85000, payoutRegister: 31000, payoutActual: 30000 });
    expect((await view(alice)).lines.payout).toEqual({ register: 31000, actual: 30000 });
    // Employees write the last 7 days only.
    await expect(saveLotteryDay(pool, { ...base(alice), businessDate: day(-7), expectedVersion: 0, lottoRegister: 1, lottoActual: 1, scratchRegister: null, payoutRegister: null, payoutActual: null }))
      .rejects.toEqual(refused("lottery_edit_window"));
    await expect(saveLotteryDay(pool, { ...base(owner), businessDate: day(1), expectedVersion: 0, lottoRegister: 1, lottoActual: 1, scratchRegister: null, payoutRegister: null, payoutActual: null }))
      .rejects.toEqual(refused("lottery_future"));
  });

  it("adds report photos (up to 5 of each), which everyone at the location can open; the last one stays while there are numbers", async () => {
    const machine = await photo(alice), register = await photo(alice);
    await addLotteryPhotos(pool, { ...base(alice), businessDate: today, kind: "machine", photos: [machine] });
    await addLotteryPhotos(pool, { ...base(alice), businessDate: today, kind: "register", photos: [register] });
    const now = await view(bob);
    expect(now.photos.map((item) => [item.kind, item.added_by, item.can_remove]).sort()).toEqual([["machine", "Alice", false], ["machine", "Alice", false], ["register", "Alice", false], ["register", "Alice", false]]);
    expect(await getEntryPhotoRecord(pool, { sessionId: bob, evidenceId: machine })).not.toBeNull();
    await expect(removeLotteryPhoto(pool, { ...base(bob), evidenceId: machine })).rejects.toEqual(refused("lottery_not_yours"));
    await removeLotteryPhoto(pool, { ...base(alice), evidenceId: register });
    const last = (await view(owner)).photos.find((item) => item.kind === "register") ?? fail();
    await expect(removeLotteryPhoto(pool, { ...base(owner), evidenceId: last.evidence_id })).rejects.toEqual(refused("lottery_photo_last"));
    expect((await view(owner)).photos.map((item) => item.kind).sort()).toEqual(["machine", "machine", "register"]);
  });

  it("with Carry over a missed day off, the day before must be entered first", async () => {
    await addLotteryCell(pool, { ...base(owner), businessDate: day(-3), cellNumber: 9, ...pack, ticketCents: 300, opening: 40 });
    expect((await view(owner)).enter_first).toBeNull();
    await expect(saveLotteryCarryOver(pool, { ...base(alice), carryOver: false })).rejects.toBeDefined();
    await saveLotteryCarryOver(pool, { ...base(owner), carryOver: false });
    const now = await view(alice), cell9 = now.table.find((row) => row.cell_number === 9) ?? fail();
    expect(now).toMatchObject({ carry_over: false, enter_first: day(-1) });
    await expect(saveLotteryClosings(pool, { ...base(alice), businessDate: today, items: [{ packId: cell9.pack_id, closing: 39 }] })).rejects.toEqual(refused("lottery_missed_day"));
    await saveLotteryCarryOver(pool, { ...base(owner), carryOver: true });
    await saveLotteryClosings(pool, { ...base(alice), businessDate: today, items: [{ packId: cell9.pack_id, closing: 37 }] });
    expect((await view(alice)).table.find((row) => row.cell_number === 9)).toMatchObject({ opening: 40, closing: 37, sold: 3, total_cents: 900 });
  });

  it("only owners and managers fix a pack and read the period", async () => {
    const row = (await view(owner)).table.find((item) => item.cell_number === 9) ?? fail();
    const fix = { ...base(alice), packId: row.pack_id, expectedVersion: row.pack_version, gameName: "Lucky 3s", bookNumber: "", ticketCents: 500, opening: 40, direction: "down" as const, reason: "Wrong value" };
    await expect(fixLotteryPack(pool, fix)).rejects.toEqual(refused("lottery_not_yours"));
    await fixLotteryPack(pool, { ...fix, sessionId: owner });
    expect((await view(owner)).table.find((item) => item.cell_number === 9)).toMatchObject({ game_name: "Lucky 3s", total_cents: 1500 });
    await expect(readLotteryPeriod(pool, { ...base(alice), fromDate: day(-6), throughDate: today })).rejects.toBeDefined();
    const period = await readLotteryPeriod(pool, { ...base(owner), fromDate: day(-6), throughDate: today });
    const last = period.days.at(-1) ?? fail();
    expect(last).toMatchObject({ date: today, entered: true, machine_photos: 2, register_photos: 1, saved_by: "Alice", lines: { lotto: { register: 123500, actual: 124000 } } });
    expect(period.days[0]?.date).toBe(day(-3));
  });
});
