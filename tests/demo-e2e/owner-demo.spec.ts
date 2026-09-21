import { expect, test as base, type Browser, type Page, type TestInfo } from "@playwright/test";
import { createRequire } from "node:module";
import { cp, mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

const require = createRequire(new URL("../../packages/database/package.json", import.meta.url));
const { Client } = require("pg");

interface GovernedStack {
  readonly baseURL: string;
  readonly database: string;
  readonly migrationDatabaseUrl: string;
  readonly workerRoot: string;
  readonly canonicalStateRoot: string;
}
const governedStacks = JSON.parse(process.env.BM_OWNER_DEMO_WORKERS ?? "[]") as GovernedStack[];
if (governedStacks.length !== 4) throw new Error("Governed Owner Demo tests require four isolated worker stacks.");
const stackFor = (testInfo: TestInfo) => governedStacks[testInfo.parallelIndex % governedStacks.length] as GovernedStack;
const test = base.extend({
  baseURL: async ({}, use, testInfo) => use(stackFor(testInfo).baseURL)
});
const quoted = (value: string) => `"${value.replaceAll('"', '""')}"`;

test.beforeEach(async ({}, testInfo) => {
  const stack = stackFor(testInfo);
  const restore = new Client({ connectionString: stack.migrationDatabaseUrl });
  await restore.connect();
  try {
    await restore.query("BEGIN");
    const tables = await restore.query(`SELECT columns.table_schema AS schema_name,columns.table_name,
      string_agg(quote_ident(columns.column_name),',' ORDER BY columns.ordinal_position) AS column_list
      FROM information_schema.columns columns JOIN pg_tables tables
        ON tables.schemaname=columns.table_schema AND tables.tablename=columns.table_name
      WHERE columns.table_schema IN ('bm','bm_auth') AND columns.is_generated='NEVER'
      GROUP BY columns.table_schema,columns.table_name ORDER BY 1,2`);
    for (const row of tables.rows) await restore.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} DISABLE TRIGGER USER`);
    await restore.query("SET CONSTRAINTS ALL DEFERRED");
    await restore.query(`TRUNCATE TABLE ${tables.rows.map((row) => `${quoted(row.schema_name)}.${quoted(row.table_name)}`).join(",")} CASCADE`);
    for (const row of tables.rows) {
      await restore.query(`INSERT INTO ${quoted(row.schema_name)}.${quoted(row.table_name)} (${row.column_list}) SELECT ${row.column_list} FROM owner_demo_fixture.${quoted(`${row.schema_name}__${row.table_name}`)}`);
    }
    await restore.query("SET CONSTRAINTS ALL IMMEDIATE");
    for (const row of tables.rows) await restore.query(`ALTER TABLE ${quoted(row.schema_name)}.${quoted(row.table_name)} ENABLE TRIGGER USER`);
    await restore.query("COMMIT");
  } catch (error) { await restore.query("ROLLBACK"); throw error; }
  finally { await restore.end(); }
  const stateRoot = resolve(stack.workerRoot, "state");
  await rm(stateRoot, { recursive: true, force: true });
  await cp(stack.canonicalStateRoot, stateRoot, { recursive: true });
});

const maple = "00000000-0000-4000-8000-000000001101";
const juniperKitchen = "00000000-0000-4000-8000-000000002101";
const partner = "00000000-0000-4000-8000-000000003002";

async function signIn(page: Page, email: string) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByRole("status")).toContainText("one-time code was sent");
  const inbox = await page.context().newPage();
  await inbox.goto(`/demo/inbox?account=${encodeURIComponent(email)}&t=${Date.now()}`);
  const entry = inbox.locator("article").filter({ hasText: email });
  await expect(entry).toContainText("Ready");
  const code = (await entry.locator("code").innerText()).trim();
  await inbox.close();
  await page.getByLabel("One-time code").fill(code);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await page.waitForURL(/\/(?:pending)?$/u);
}

async function accountPage(browser: Browser, email: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, email);
  return { context, page };
}

for (const [email, heading] of [
  ["owner@harbor-demo.invalid", "Welcome back, Olivia"],
  ["partner@harbor-demo.invalid", "Welcome back, Priya"],
  ["manager@harbor-demo.invalid", "Welcome back, Marcus"]
] as const) {
  test(`${email} has its canonical landing`, async ({ browser }) => {
    const { context, page } = await accountPage(browser, email);
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    await expect(page.getByText("Juniper Kitchen")).toHaveCount(0);
    await context.close();
  });
}

test("partner can use explicitly delegated Operations and Schedule workflows", async ({ browser }, testInfo) => {
  const { context, page } = await accountPage(browser, "partner@harbor-demo.invalid");
  await page.goto(`/operations?location=${maple}`);
  await page.getByLabel("Amount in cents").first().fill("4321");
  await page.getByLabel("Note").first().fill("Partner delegated authority proof");
  await page.getByRole("button", { name: "Save Safe Drop" }).click();
  await expect(page.locator(".action-message")).toContainText("Saved successfully");
  await page.getByLabel("Display name").fill("Partner Demo Vendor");
  await page.getByRole("button", { name: "Create vendor" }).click();
  await expect(page.locator(".action-message")).toContainText("Saved successfully");
  await page.goto(`/schedule?location=${maple}`);
  await page.getByRole("button", { name: "Create template and publish next week" }).click();
  await expect(page.locator(".action-message")).toContainText("schedule was published", { timeout: 15_000 });
  await page.goto(`/administration?location=${maple}`);
  await expect(page.getByText("Protected primary owner")).toBeVisible();
  await expect(page.getByRole("button", { name: /suspend.*Olivia|remove.*Olivia/iu })).toHaveCount(0);
  for (const path of [
    `/api/v1/locations/${juniperKitchen}/safe-drops?business_date=2026-09-21`,
    `/api/v1/locations/${juniperKitchen}/payouts?business_date=2026-09-21`,
    `/api/v1/locations/${juniperKitchen}/vendors`
  ]) expect((await page.request.get(path)).status()).toBe(404);

  const database = new Client({ connectionString: stackFor(testInfo).migrationDatabaseUrl });
  await database.connect();
  try {
    const audit = await database.query(
      `SELECT count(*)::int AS count FROM bm.audit_events
        WHERE actor_id=$1 AND location_id=$2 AND action='operations.safe_drop.created'`,
      [partner, maple]
    );
    const outbox = await database.query(
      `SELECT count(*)::int AS count FROM bm.outbox_events
        WHERE location_id=$1 AND aggregate_type='safe_drop'
          AND event_type='operation.changed.v1' AND actor->>'id'=$2`,
      [maple, partner]
    );
    expect(audit.rows[0].count).toBeGreaterThan(0);
    expect(outbox.rows[0].count).toBeGreaterThan(0);
  } finally { await database.end(); }
  await context.close();
});

test("employee landing, current authority, and Payroll projections", async ({ browser }) => {
  const { context, page } = await accountPage(browser, "employee@harbor-demo.invalid");
  await expect(page.getByRole("heading", { name: "Welcome back, Elena" })).toBeVisible();
  await page.goto(`/operations?location=${maple}`);
  await expect(page.locator("#payouts .record-list")).toBeVisible();
  let creatorAmount = false; let restricted = false;
  for (let payoutPage = 0; payoutPage < 3; payoutPage += 1) {
    creatorAmount ||= await page.getByText("Your submitted amount").count() > 0;
    restricted ||= await page.getByText("Details restricted").count() > 0;
    if (creatorAmount && restricted) break;
    const next = page.getByRole("button", { name: "Next 5 payouts" });
    if (await next.count() === 0) break;
    await Promise.all([page.waitForResponse((response) => response.url().includes("/payouts?")), next.click()]);
  }
  expect(creatorAmount).toBe(true);
  expect(restricted).toBe(true);
  await page.goto("/operations?location=00000000-0000-4000-8000-000000001102");
  await expect(page).toHaveURL(new RegExp(`location=${maple}$`, "u"));
  await expect(page.getByText("Lantern Market")).toHaveCount(0);
  await context.close();
});

for (const email of ["welcome@harbor-demo.invalid", "admin-none@platform-demo.invalid"] as const) {
  test(`${email} remains in the no-data pending state`, async ({ browser }) => {
    const { context, page } = await accountPage(browser, email);
    await expect(page.getByRole("heading", { name: "Pending assignment" })).toBeVisible();
    await expect(page.getByText("Harbor Lantern Retail LLC")).toHaveCount(0);
    if (email === "admin-none@platform-demo.invalid") {
      await page.getByRole("button", { name: "Request READ ONLY support" }).click();
      await expect(page.getByRole("status")).toContainText("Support requested");
    }
    await context.close();
  });
}

test("Juniper owner receives cross-tenant nondisclosure", async ({ browser }) => {
  const { context, page } = await accountPage(browser, "owner@juniper-demo.invalid");
  await expect(page.getByText("Juniper Table Group LLC")).toBeVisible();
  await expect(page.getByText("Harbor Lantern Retail LLC")).toHaveCount(0);
  for (const path of [
    `/api/v1/locations/${maple}/safe-drops?business_date=2026-09-21`,
    `/api/v1/locations/${maple}/payouts?business_date=2026-09-21`,
    `/api/v1/locations/${maple}/vendors`
  ]) expect((await page.request.get(path)).status()).toBe(404);
  await page.goto(`/administration?location=${juniperKitchen}`);
  await expect(page.getByRole("heading", { name: "No administration scenario for this business" })).toBeVisible();
  await expect(page.getByText("Olivia Harbor")).toHaveCount(0);
  await expect(page.getByText("Maple Harbor Fuel")).toHaveCount(0);
  await context.close();
});

test("owner workflows expose only completed controls", async ({ browser }) => {
  const { context, page } = await accountPage(browser, "owner@harbor-demo.invalid");
  await page.goto(`/operations?location=${maple}`);
  await expect(page.getByText("$2,350.00")).toBeVisible();
  await expect(page.getByText("$1,650.00")).toBeVisible();
  await expect(page.getByText("$500.00")).toBeVisible();
  await expect(page.getByText("$200.00")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Permanent vendors" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next 5 vendors" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Payouts" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Evidence" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Download authorized file" })).toBeVisible();
  await expect(page.getByText(/correct|cancel|export/iu)).toHaveCount(0);

  await page.goto(`/schedule?location=${maple}`);
  await expect(page.getByText("Current Operations coverage")).toBeVisible();
  await expect(page.getByText("Revoked coverage example")).toBeVisible();
  await expect(page.getByText("Safe Drops, Payouts")).toBeVisible();

  await page.goto(`/administration?location=${maple}`);
  await expect(page.getByText("Protected primary owner")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Permission grants" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Support access" })).toBeVisible();
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-content")).toBeFocused();
  await context.close();
});

test("owner can create representative operational records", async ({ browser }) => {
  const { context, page } = await accountPage(browser, "owner@harbor-demo.invalid");
  await page.goto(`/operations?location=${maple}`);

  await page.getByLabel("Amount in cents").first().fill("1234");
  await page.getByLabel("Note").first().fill("Browser-created demo drop");
  await page.getByRole("button", { name: "Save Safe Drop" }).click();
  await expect(page.locator(".action-message")).toContainText("Saved successfully");

  await page.getByLabel("Display name").fill("Browser Demo Vendor");
  await page.getByRole("button", { name: "Create vendor" }).click();
  await expect(page.locator(".action-message")).toContainText("Saved successfully");

  await page.getByLabel("Purpose").selectOption("Owner Expense");
  await page.getByLabel("Method").selectOption("Cash");
  await page.getByLabel("Amount in cents").last().fill("2500");
  await page.getByRole("button", { name: "Save payout" }).click();
  await expect(page.locator(".action-message")).toContainText("Saved successfully");

  await page.getByRole("button", { name: "Start and upload Evidence" }).click();
  await expect(page.locator(".action-message")).toContainText("uploaded and queued", { timeout: 15_000 });

  await page.goto(`/schedule?location=${maple}`);
  const coverageStart = new Date(Date.now() + 2 * 86_400_000);
  const coverageEnd = new Date(coverageStart.getTime() + 3_600_000);
  await page.getByLabel("Starts").fill(coverageStart.toISOString().slice(0, 16));
  await page.getByLabel("Ends").fill(coverageEnd.toISOString().slice(0, 16));
  await page.getByRole("button", { name: "Create coverage" }).click();
  await expect(page.locator(".action-message")).toContainText("coverage was created");

  await page.goto(`/administration?location=${maple}`);
  await page.getByRole("button", { name: "Create membership" }).click();
  await expect(page.locator(".action-message")).toContainText("Pending user added");
  const assignment = page.locator("form").filter({ hasText: "Assign a location" });
  await assignment.locator('select[name="membership"]').selectOption({ label: "Elena Park" });
  await assignment.locator('select[name="location"]').selectOption({ label: "Lantern Market" });
  await assignment.getByRole("button", { name: "Create assignment" }).click();
  await expect(page.locator(".action-message")).toContainText("Location assignment created");
  await expect(page.getByText("Approval and extension require an independent passkey sign-in.").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Extend 2 hours" })).toHaveCount(0);
  await context.close();
});

test("READ ONLY and FULL support controls differ structurally", async ({ browser }) => {
  for (const [email, canWrite] of [
    ["admin-read@platform-demo.invalid", false],
    ["admin-full@platform-demo.invalid", true]
  ] as const) {
    const { context, page } = await accountPage(browser, email);
    await page.getByRole("button", { name: "Enter approved support mode" }).click();
    await page.waitForURL("**/");
    await page.goto(`/operations?location=${maple}`);
    await expect(page.getByText(canWrite ? "FULL" : "READ ONLY", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Safe Drop" })).toHaveCount(canWrite ? 1 : 0);
    await expect(page.getByRole("link", { name: "Download authorized file" })).toBeVisible();
    const download = await page.request.get(`/api/v1/evidence/00000000-0000-4000-8000-000000005001/download`);
    expect(download.status()).toBe(200);
    await expect(page.getByRole("button", { name: "Start and upload Evidence" })).toHaveCount(canWrite ? 1 : 0);
    await expect(page.getByText("Juniper Kitchen")).toHaveCount(0);
    await context.close();
  }
});

test("real OTPs are single-use and expire server-side", async ({ browser }, testInfo) => {
  expect(new URL(stackFor(testInfo).baseURL).hostname).toBe("localhost");
  expect(Number(new URL(stackFor(testInfo).baseURL).port)).toBeGreaterThanOrEqual(3220);
  const context = await browser.newContext();
  const page = await context.newPage();
  const email = "welcome@harbor-demo.invalid";
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  const inbox = await context.newPage();
  await inbox.goto(`/demo/inbox?account=${encodeURIComponent(email)}&t=${Date.now()}`);
  const code = (await inbox.locator("article").filter({ hasText: email }).locator("code").innerText()).trim();
  await inbox.close();
  await page.getByLabel("One-time code").fill(code);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await page.waitForURL(/\/(?:pending)?$/u);
  const session = await (await page.request.get("/api/auth/get-session")).json() as { user: { email: string } };
  expect(session.user.email).toBe(email);
  const replay = await page.request.post("/api/auth/sign-in/email-otp", { data: { email, otp: code } });
  expect(replay.ok()).toBe(false);
  await context.close();

  const expiredContext = await browser.newContext();
  const expiredPage = await expiredContext.newPage();
  await expiredPage.goto("/sign-in");
  await expiredPage.getByLabel("Email address").fill(email);
  await expiredPage.getByRole("button", { name: "Send one-time code" }).click();
  const expiredInbox = await expiredContext.newPage();
  await expiredInbox.goto(`/demo/inbox?account=${encodeURIComponent(email)}&t=${Date.now()}`);
  const expiredCode = (await expiredInbox.locator("article").filter({ hasText: email }).locator("code").innerText()).trim();
  await expiredInbox.close();
  const database = new Client({ connectionString: stackFor(testInfo).migrationDatabaseUrl });
  await database.connect();
  try {
    const result = await database.query("UPDATE bm_auth.verifications SET expires_at=statement_timestamp()-interval '1 second' WHERE identifier LIKE $1 RETURNING id", [`%${email}%`]);
    expect(result.rowCount).toBeGreaterThan(0);
  } finally { await database.end(); }
  await expiredPage.getByLabel("One-time code").fill(expiredCode);
  await expiredPage.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(expiredPage).toHaveURL(/\/sign-in$/u);
  await expect(expiredPage.getByRole("status")).not.toHaveText("");
  await expiredContext.close();
});

test("a demo identity registers and signs in with a real virtual passkey", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const created = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true
  } }) as { authenticatorId: string };
  try {
    await signIn(page, "manager@harbor-demo.invalid");
    await page.goto("/account/security");
    await page.getByRole("button", { name: "Register a passkey" }).click();
    await expect(page.getByText("Passkey registered.")).toBeVisible();
    await page.getByRole("button", { name: "Sign out and revoke this session" }).click();
    await page.getByRole("button", { name: "Continue with a passkey" }).click();
    await expect(page).toHaveURL(/\/$/u);
    await expect(page.getByRole("heading", { name: "Welcome back, Marcus" })).toBeVisible();
  } finally {
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: created.authenticatorId });
    await cdp.send("WebAuthn.disable");
    await context.close();
  }
});

test("responsive layouts and keyboard entry remain operable", async ({ browser }, testInfo) => {
  const { context, page } = await accountPage(browser, "owner@harbor-demo.invalid");
  const visualRoot = resolve(stackFor(testInfo).workerRoot, "state", "visual-qa");
  await mkdir(visualRoot, { recursive: true });
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 720 }]) {
    await page.setViewportSize(size);
    await page.goto(`/operations?location=${maple}`);
    await expect(page.getByRole("heading", { name: "Daily money movement" })).toBeVisible();
    await expect(page.getByText("$2,350.00")).toBeVisible();
    await expect(page.locator("#safe-drops .skeleton")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Evidence" })).toBeVisible();
    await page.getByRole("button", { name: "Next 5 payouts" }).click();
    await expect(page.getByText("HARBOR-005")).toBeVisible();
    await page.getByRole("button", { name: "Next 5 payouts" }).click();
    await expect(page.getByText("Payroll", { exact: true }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: resolve(visualRoot, `operations-${size.width}.png`), fullPage: true });

    await page.goto(`/schedule?location=${maple}`);
    await expect(page.getByRole("heading", { name: "Published schedule" })).toBeVisible();
    await expect(page.getByText("Current Operations coverage")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: resolve(visualRoot, `schedule-${size.width}.png`), fullPage: true });

    await page.goto(`/administration?location=${maple}`);
    await expect(page.getByRole("heading", { name: "Memberships" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Support access" })).toBeVisible();
    await expect(page.getByText("Protected primary owner", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: resolve(visualRoot, `administration-${size.width}.png`), fullPage: true });

    if (size.width <= 390) {
      await page.goto(`/?location=${maple}`);
      await page.getByRole("button", { name: "Open navigation menu" }).click();
      const mobileNavigation = page.getByRole("navigation", { name: "Mobile primary navigation" });
      await expect(mobileNavigation.getByRole("link", { name: "Operations" })).toBeVisible();
      await expect(mobileNavigation.getByRole("link", { name: "Schedule" })).toBeVisible();
      await expect(mobileNavigation.getByRole("link", { name: "Administration" })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    }
  }
  for (const size of [{ width: 390, height: 844 }, { width: 320, height: 720 }]) {
    await page.setViewportSize(size);
    await page.goto("/demo/accounts");
    await expect(page.getByText("owner@harbor-demo.invalid")).toBeVisible();
    await expect(page.getByText("Cross-tenant isolation")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: resolve(visualRoot, `accounts-${size.width}.png`), fullPage: true });
  }
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-content")).toBeFocused();
  await context.close();
});
