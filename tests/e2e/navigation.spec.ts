import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  revokeSupportGrant,
  withTenantTransaction,
  type DatabasePool
} from "@bm/database";
import { restrictPartner } from "../support/restricted-partner.js";

async function signInWithOtp(page: Page, request: APIRequestContext, email: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const payload = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(payload.otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).not.toHaveURL(/\/sign-in$/u);
}

function requiredDatabaseUrl(name: "TEST_DATABASE_URL" | "TEST_MIGRATION_DATABASE_URL"): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`BM-023 browser tests require ${name}.`);
  return value;
}

function rgb(color: string): readonly [number, number, number] {
  const channels = color.match(/[\d.]+/gu)?.slice(0, 3).map(Number);
  if (channels?.length !== 3 || channels.some((channel) => !Number.isFinite(channel))) {
    throw new Error(`Expected an RGB color, received ${color}.`);
  }
  return channels as unknown as readonly [number, number, number];
}

function relativeLuminance(color: string): number {
  const channels = rgb(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const [red, green, blue] = channels;
  if (channels.length !== 3 || red === undefined || green === undefined || blue === undefined) throw Error('Expected three RGB channels');
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(first: string, second: string): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  return (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05);
}

async function expectFocusContrast(control: Locator, background: Locator): Promise<void> {
  await control.focus();
  if (!await control.evaluate((element) => element.matches(":focus-visible"))) {
    await control.page().keyboard.press("Tab");
    await control.page().keyboard.press("Shift+Tab");
  }
  await expect(control).toBeFocused();
  expect(await control.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
  const colors = await Promise.all([
    control.evaluate((element) => getComputedStyle(element).outlineColor),
    background.evaluate((element) => getComputedStyle(element).backgroundColor)
  ]);
  expect(await control.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
  expect(contrastRatio(colors[0], colors[1])).toBeGreaterThanOrEqual(3);
}

async function expectTextContrast(text: Locator, background: Locator): Promise<void> {
  const colors = await Promise.all([
    text.evaluate((element) => getComputedStyle(element).color),
    background.evaluate((element) => getComputedStyle(element).backgroundColor)
  ]);
  expect(contrastRatio(colors[0], colors[1])).toBeGreaterThanOrEqual(4.5);
}

interface TenantFixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationAId: string;
  readonly locationBId: string;
  readonly locationAName: string;
  readonly locationBName: string;
  readonly ownerUserId: string;
  readonly ownerMembershipId: string;
  readonly ownerEmail: string;
}

async function addLocation(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly locationId: string;
    readonly name: string;
    readonly type?: "gas_station" | "restaurant";
  }
): Promise<void> {
  await withTenantTransaction(pool, input.tenantId, (client) => client.query(
    `INSERT INTO bm.locations
      (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
       currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,$5,'America/New_York','USD',2,'22:00:00','04:00:00')`,
    [input.tenantId, input.locationId, input.legalEntityId, input.name, input.type ?? "gas_station"]
  ));
}

async function createTwoLocationTenant(pool: DatabasePool, label: string): Promise<TenantFixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationAId = randomUUID();
  const locationBId = randomUUID();
  const locationAName = `${label} North Market`;
  const locationBName = `${label} River Street`;
  const ownerEmail = `e2e-bm023-owner-${randomUUID()}@example.invalid`;
  await createTenantFoundation(pool, {
    tenantId,
    tenantName: `${label} tenant`,
    legalEntityId,
    legalEntityName: `${label} legal entity`,
    locationId: locationAId,
    locationName: locationAName,
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await addLocation(pool, {
    tenantId,
    legalEntityId,
    locationId: locationBId,
    name: locationBName,
    type: "restaurant"
  });
  const ownerUserId = await provisionIdentity(pool, {
    email: ownerEmail,
    name: `${label} Owner`,
    emailVerified: true
  });
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId,
    legalEntityId,
    locationAId,
    locationBId,
    locationAName,
    locationBName,
    ownerUserId,
    ownerMembershipId,
    ownerEmail
  };
}

async function createAssignedUser(
  pool: DatabasePool,
  fixture: TenantFixture,
  role: "partner" | "manager" | "employee",
  locations: readonly string[]
): Promise<{ readonly userId: string; readonly membershipId: string; readonly email: string }> {
  const email = `e2e-bm023-${role}-${randomUUID()}@example.invalid`;
  const userId = await provisionIdentity(pool, {
    email,
    name: role === "partner"
      ? "Synthetic Parker Partner"
      : role === "manager" ? "Synthetic Morgan Manager" : "Synthetic Erin Employee",
    emailVerified: true
  });
  const membershipId = await addTenantMembership(pool, {
    tenantId: fixture.tenantId,
    actorUserId: fixture.ownerUserId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  if (role === "partner") await restrictPartner(pool, { tenantId: fixture.tenantId, ownerUserId: fixture.ownerUserId, membershipId });
  for (const locationId of locations) {
    // Partner membership already supplies its reviewed business grants. Staff
    // assignment APIs accept employee/manager roles, not partner memberships.
    if (role === 'partner') continue;
    await assignLocation(pool, {
      tenantId: fixture.tenantId,
      actorUserId: fixture.ownerUserId,
      membershipId,
      locationId,
      role,
      activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    });
  }
  return { userId, membershipId, email };
}

test("unauthenticated and pending users retain the approved routing boundary", async ({ page, request }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/u);

  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  const pendingEmail = `e2e-bm023-pending-${randomUUID()}@example.invalid`;
  try {
    await provisionIdentity(pool, {
      email: pendingEmail,
      name: "Synthetic Pending User",
      emailVerified: true
    });
  } finally {
    await pool.end();
  }
  await signInWithOtp(page, request, pendingEmail);
  await expect(page).toHaveURL(/\/pending$/u);
  await expect(page.getByRole("heading", { name: "You’re almost ready" })).toBeVisible();
});

test("owner shell switches only among authorized locations and preserves URL history", async ({ page, request }, testInfo) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  let foreignLocationId: string;
  const foreignLocationName = `BM-023 Foreign ${randomUUID()}`;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Owner");
    foreignLocationId = randomUUID();
    await createTenantFoundation(pool, {
      tenantId: randomUUID(),
      tenantName: "BM-023 foreign tenant",
      legalEntityId: randomUUID(),
      legalEntityName: "BM-023 foreign entity",
      locationId: foreignLocationId,
      locationName: foreignLocationName,
      locationType: "gas_station",
      timezone: "America/New_York",
      currency: "USD",
      currencyPrecision: 2,
      pncWindowCutoff: "22:00:00",
      businessDayCutoff: "04:00:00"
    });
  } finally {
    await pool.end();
  }

  await page.setViewportSize({ width: 1366, height: 820 });
  await signInWithOtp(page, request, fixture.ownerEmail);
  await expect(page.getByRole("heading", { name: "Your business today", level: 1 })).toBeVisible();
  await expect(page.getByText("Primary Owner", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue("all");
  await expect(page.locator(".top-bar").getByRole("option", { name: fixture.locationAName, exact: true })).toHaveCount(1);
  await expect(page.locator(".top-bar").getByRole("option", { name: fixture.locationBName, exact: true })).toHaveCount(1);
  await expect(page.getByText(foreignLocationName, { exact: true })).toHaveCount(0);

  await page.getByLabel("Location", { exact: true }).selectOption(fixture.locationAId);
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(new RegExp(`location=${fixture.locationAId}`, "u"));
  await expect(page.getByRole('combobox', { name: 'Location', exact: true }).locator('option:checked')).toHaveText(fixture.locationAName);

  await page.getByLabel("Location", { exact: true }).selectOption(fixture.locationBId);
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(new RegExp(`location=${fixture.locationBId}`, "u"));
  await page.goBack();
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue(fixture.locationAId);
  await page.goForward();
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue(fixture.locationBId);
  await page.reload();
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue(fixture.locationBId);

  await page.goto(`/?location=${foreignLocationId}`);
  await expect(page).toHaveURL(/\?location=all$/u);
  await expect(page.getByText(foreignLocationName, { exact: true })).toHaveCount(0);
  await expect(page.getByText(/revenue|profit|payroll total|cash balance/iu)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("bm023-owner-desktop.png"), fullPage: true });
});

test("skip link transfers focus and shell focus and muted colors meet contrast", async ({ page, request }) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Accessibility");
  } finally {
    await pool.end();
  }

  await page.setViewportSize({ width: 1366, height: 820 });
  await signInWithOtp(page, request, fixture.ownerEmail);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your business today", level: 1 })).toBeVisible();

  const skipLink = page.getByRole("link", { name: "Skip to main content" });
  await page.keyboard.press("Tab");
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeVisible();
  await expectFocusContrast(skipLink, page.locator("html"));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main-content$/u);
  await expect(page.locator("#main-content")).toBeFocused();
  expect(await page.locator("#main-content").evaluate((element) => element.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("combobox", { name: "Show location", exact: true })).toBeFocused();

  const sidebarHome = page.getByRole("link", { name: "Overview", exact: true }).first();
  await expectFocusContrast(sidebarHome, page.locator(".sidebar"));
  expect(await sidebarHome.evaluate((element) => getComputedStyle(element).outlineColor)).toBe("rgb(9, 107, 112)");

  const location = page.getByLabel("Location", { exact: true });
  await expectFocusContrast(location, page.locator(".top-bar"));
  expect(await location.evaluate((element) => getComputedStyle(element).outlineColor)).toBe("rgb(9, 107, 112)");
  await location.selectOption(fixture.locationAId);
  await expectFocusContrast(page.getByRole("button", { name: "Apply" }), page.locator(".top-bar"));
  await expectFocusContrast(
    page.getByRole("button", { name: /Account menu for/u }),
    page.locator(".top-bar")
  );
  await expectFocusContrast(page.getByRole("link", { name: /^Needs you/u }), page.locator("#needs"));
  await expectTextContrast(page.locator("#needs .ld-card__head span").first(), page.locator("#needs"));
  await expectTextContrast(page.locator(".ld-tile:not(.ld-tile--dark) span").first(), page.locator(".ld-tile:not(.ld-tile--dark)").first());
  await expectTextContrast(page.locator('.sidebar-profile__copy span'), page.locator('.sidebar'));
  await expectTextContrast(page.locator(".top-bar-profile__copy span"), page.locator(".top-bar"));
});

test("manager receives per-location context without payroll or permission union", async ({ page, request }) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  let manager: Awaited<ReturnType<typeof createAssignedUser>>;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Manager");
    manager = await createAssignedUser(pool, fixture, "manager", [fixture.locationAId, fixture.locationBId]);
    await delegatePermission(pool, {
      tenantId: fixture.tenantId,
      actorUserId: fixture.ownerUserId,
      subjectMembershipId: manager.membershipId,
      grant: {
        locationId: fixture.locationAId,
        feature: "schedules",
        actions: ["view"],
        fields: ["schedule"],
        canDelegate: false
      },
      idempotencyKey: randomUUID()
    });
  } finally {
    await pool.end();
  }

  await signInWithOtp(page, request, manager.email);
  await expect(page.getByText("Manager", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue("all");
  await expect(page.getByLabel("Location", { exact: true }).locator(`option[value="${fixture.locationAId}"]`)).toHaveText(fixture.locationAName);
  await expect(page.getByLabel("Location", { exact: true }).locator(`option[value="${fixture.locationBId}"]`)).toHaveText(fixture.locationBName);
  await expect(page.getByText(/payroll|private advance|employee rate|\$/iu)).toHaveCount(0);
  await expect(page.getByLabel("Location", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Location", { exact: true }).locator("option:checked")).toHaveText("All Managed Locations");
});

test("partner receives the delegated role label and All Managed location behavior", async ({ page, request }) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  let partner: Awaited<ReturnType<typeof createAssignedUser>>;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Partner");
    partner = await createAssignedUser(pool, fixture, "partner", [fixture.locationAId, fixture.locationBId]);
  } finally {
    await pool.end();
  }

  await signInWithOtp(page, request, partner.email);
  await expect(page.getByText("Partner", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue("all");
  expect(await page.getByRole("option", { name: "All Managed Locations" }).evaluate((option) =>
    (option as HTMLOptionElement).selected
  )).toBe(true);
  await expect(page.locator(".top-bar").getByRole("option", { name: fixture.locationAName, exact: true })).toHaveCount(1);
  await expect(page.locator(".top-bar").getByRole("option", { name: fixture.locationBName, exact: true })).toHaveCount(1);
});

test("employee shell is reduced and revoked locations disappear on the next request", async ({ page, request }) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  let employee: Awaited<ReturnType<typeof createAssignedUser>>;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Employee");
    employee = await createAssignedUser(pool, fixture, "employee", [fixture.locationAId]);
    await delegatePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.ownerUserId,
      subjectMembershipId: employee.membershipId, grant: { locationId: fixture.locationAId,
        feature: 'operations', actions: ['view'], fields: ['operations.*'], canDelegate: false }, idempotencyKey: randomUUID() });
  } finally {
    await pool.end();
  }

  await signInWithOtp(page, request, employee.email);
  await expect(page.getByText("Employee", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue(fixture.locationAId);
  await expect(page.getByText("Transactions", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("My entries", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("My schedule", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Administration", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Workforce", { exact: true })).toHaveCount(0);
  await expect(page.getByText(fixture.locationBName, { exact: true })).toHaveCount(0);

  const inspector = createDatabasePool(requiredDatabaseUrl("TEST_MIGRATION_DATABASE_URL"));
  try {
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3`,
      [fixture.tenantId, employee.membershipId, fixture.locationAId]
    );
  } finally {
    await inspector.end();
  }
  await page.reload();
  await expect(page.getByText(fixture.locationAName, { exact: true })).toHaveCount(0);
  await expect(page.getByText("No active locations are available.", { exact: true })).toBeVisible();
});

test("phone navigation, location selection, focus, and account-security path are usable", async ({ page, request }, testInfo) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  let manager: Awaited<ReturnType<typeof createAssignedUser>>;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Mobile");
    manager = await createAssignedUser(pool, fixture, "manager", [fixture.locationAId, fixture.locationBId]);
  } finally {
    await pool.end();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithOtp(page, request, manager.email);
  const menu = page.getByRole("button", { name: "Open navigation menu" });
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expectFocusContrast(menu, page.locator(".top-bar"));
  await page.keyboard.press("Enter");
  const closeButton = page.locator(".mobile-navigation__close");
  const backdrop = page.locator(".mobile-navigation__backdrop");
  await expect(closeButton).toBeVisible();
  await expect(page.getByRole("button", { name: "Close navigation menu" }).first()).toHaveAttribute("aria-expanded", "true");
  await page.screenshot({ path: testInfo.outputPath("bm023-manager-phone-menu.png"), fullPage: true });
  await expectFocusContrast(closeButton, page.locator(".mobile-navigation__panel"));
  await closeButton.click();
  await expect(menu).toBeFocused();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(backdrop).toBeHidden();

  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await expect(menu).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.press("Enter");
  await backdrop.click({ position: { x: 380, y: 420 } });
  await expect(menu).toBeFocused();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(backdrop).toBeHidden();

  await page.keyboard.press("Enter");
  const securityLink = page.getByRole('dialog', { name: 'Navigation menu' }).getByRole("link", { name: "Account security", exact: true });
  await expectFocusContrast(securityLink, page.locator(".mobile-navigation__panel"));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/account\/security$/u);
  await expect(page.getByRole("heading", { name: "Security" })).toBeVisible();
  await page.getByRole("navigation", { name: "Page return navigation" }).getByRole("link", { name: /^Back to / }).click();

  await page.getByLabel("Location", { exact: true }).selectOption(fixture.locationBId);
  const apply = page.getByRole("button", { name: "Apply" });
  await expectFocusContrast(apply, page.locator(".top-bar"));
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Location", { exact: true })).toHaveValue(fixture.locationBId);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("bm023-manager-phone.png"), fullPage: true });
});

test("320px shell keeps All Managed readable and long locations usable without overflow", async ({ page, request }, testInfo) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  let manager: Awaited<ReturnType<typeof createAssignedUser>>;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Realistically Long Location Name");
    manager = await createAssignedUser(pool, fixture, "manager", [fixture.locationAId, fixture.locationBId]);
  } finally {
    await pool.end();
  }

  await page.setViewportSize({ width: 320, height: 568 });
  await signInWithOtp(page, request, manager.email);
  const location = page.getByLabel("Location", { exact: true });
  const apply = page.getByRole("button", { name: "Apply" });
  await expect(location).toHaveValue("all");
  expect(await location.locator("option:checked").textContent()).toBe("All Managed Locations");

  const allManagedCapacity = await location.evaluate((element) => {
    const select = element as HTMLSelectElement;
    const style = getComputedStyle(select);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (context === null) return { available: 0, required: Number.POSITIVE_INFINITY };
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const required = context.measureText("All Managed Locations").width;
    const available = select.clientWidth - Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight) - 12;
    return { available, required };
  });
  expect(allManagedCapacity.available).toBeGreaterThan(allManagedCapacity.required);

  const selectBox = await location.boundingBox();
  const applyBox = await apply.boundingBox();
  expect(selectBox).not.toBeNull();
  expect(applyBox).not.toBeNull();
  expect(applyBox?.y).toBeGreaterThanOrEqual((selectBox?.y ?? 0) + (selectBox?.height ?? 0) - 1);
  expect(applyBox?.width).toBeGreaterThanOrEqual((selectBox?.width ?? 0) - 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("bm023-manager-320-all-managed.png"), fullPage: true });

  await location.selectOption(fixture.locationAId);
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect(location).toHaveValue(fixture.locationAId);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await expect(page.getByRole("button", { name: "Open navigation menu" })).toBeVisible();
  await page.getByRole("button", { name: "Open navigation menu" }).click();
  await expect(page.locator(".mobile-navigation__panel .role-badge")).toHaveText("Manager");
  await expect(page.getByRole("link", { name: "Account security" }).last()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("bm023-manager-320-menu-long-location.png"), fullPage: true });
});

test("implemented module pages render without overflow across release viewports", async ({ page, request }, testInfo) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  try { fixture = await createTwoLocationTenant(pool, "V1 Module Visual"); }
  finally { await pool.end(); }

  await signInWithOtp(page, request, fixture.ownerEmail);
  const modules = [
    ["operations", "Daily transactions"], ["schedule", "Schedule"],
    ["workforce", "Hours"], ["pay", "Pay"],
    ["pos", "POS reports"], ["administration", "Operational setup"]
  ] as const;
  const viewports = [[320, 568], [390, 844], [768, 1024], [1366, 820]] as const;

  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    for (const [path, heading] of modules) {
      await page.goto(`/${path}?location=${fixture.locationAId}`);
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`v1-${path}-${width}x${height}.png`), fullPage: true });
    }
  }
});

test("browser same-origin workforce reads carry trusted fetch metadata", async ({ page, request }) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  let fixture: TenantFixture;
  let foreign: TenantFixture;
  try {
    fixture = await createTwoLocationTenant(pool, "V1 Browser Read");
    foreign = await createTwoLocationTenant(pool, "V1 Foreign Browser Read");
  }
  finally { await pool.end(); }

  await page.goto("/sign-in");
  const unauthenticated = await page.evaluate(async (path) => {
    const response = await fetch(path);
    return { status: response.status, body: await response.json() as unknown };
  }, `/api/v1/locations/${fixture.locationAId}/employee-locations`);
  expect(unauthenticated.status).toBe(401);
  expect(unauthenticated.body).toMatchObject({ code: "UNAUTHENTICATED" });
  expect(unauthenticated.body).not.toHaveProperty("items");

  await signInWithOtp(page, request, fixture.ownerEmail);
  const crossTenant = await page.evaluate(async (path) => {
    const response = await fetch(path);
    return { status: response.status, body: await response.json() as unknown };
  }, `/api/v1/locations/${foreign.locationAId}/employee-locations`);
  expect(crossTenant.status).toBe(404);
  expect(crossTenant.body).toMatchObject({ code: "NOT_FOUND" });
  expect(crossTenant.body).not.toHaveProperty("items");

  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === `/api/v1/locations/${fixture.locationAId}/discovery` &&
      url.searchParams.get("kind") === "person";
  });
  await page.goto(`/workforce?location=${fixture.locationAId}`);
  const response = await responsePromise;
  const headers = await response.request().allHeaders();

  expect(headers.origin).toBeUndefined();
  expect(headers["sec-fetch-site"]).toBe("same-origin");
  expect(response.status()).toBe(200);
  await expect(response.json()).resolves.toMatchObject({ items: expect.any(Array) });
  await expect(page.getByText("Request origin is not authorized.", { exact: true })).toHaveCount(0);
});

test("platform administrators without a valid support grant receive no business shell", async ({ browser, request }) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  const inspector = createDatabasePool(requiredDatabaseUrl("TEST_MIGRATION_DATABASE_URL"));
  const noGrantEmail = `e2e-bm023-support-no-grant-${randomUUID()}@example.invalid`;
  const expiredEmail = `e2e-bm023-support-expired-${randomUUID()}@example.invalid`;
  const expiredGrantId = randomUUID();
  let fixture: TenantFixture;
  let noGrantUserId: string;
  let expiredUserId: string;
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Support Boundary");
    noGrantUserId = await provisionIdentity(pool, {
      email: noGrantEmail,
      name: "Synthetic Support Without Grant",
      emailVerified: true
    });
    expiredUserId = await provisionIdentity(pool, {
      email: expiredEmail,
      name: "Synthetic Support With Expired Grant",
      emailVerified: true
    });
    await inspector.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1),($2)",
      [noGrantUserId, expiredUserId]
    );
    await inspector.query(
      `INSERT INTO bm.support_grants
       (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
        starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,
        record_types,public_actions,public_fields,scope_contract_version)
       VALUES ($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],ARRAY['about'],ARRAY['view'],
        ARRAY['currency','location_type','name','timezone'],statement_timestamp()-interval '2 hours',
        statement_timestamp()-interval '1 hour','approved',$3,$5,statement_timestamp()-interval '2 hours',
        ARRAY['locations'],ARRAY['view'],ARRAY['name','location_type','timezone','currency'],1)`,
      [fixture.tenantId, expiredGrantId, expiredUserId, fixture.locationAId, fixture.ownerMembershipId]
    );
  } finally {
    await pool.end();
  }

  const noGrantContext = await browser.newContext();
  const expiredContext = await browser.newContext();
  try {
    const noGrantPage = await noGrantContext.newPage();
    await signInWithOtp(noGrantPage, request, noGrantEmail);
    await expect(noGrantPage).toHaveURL(/\/pending$/u);
    await expect(noGrantPage.getByRole("heading", { name: /Welcome back/u })).toHaveCount(0);
    await expect(noGrantPage.getByLabel("Location", { exact: true })).toHaveCount(0);

    const expiredPage = await expiredContext.newPage();
    await signInWithOtp(expiredPage, request, expiredEmail);
    const session = await inspector.query<{ id: string }>(
      "SELECT id FROM bm_auth.sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
      [expiredUserId]
    );
    const sessionId = session.rows[0]?.id;
    if (sessionId === undefined) throw new Error("Expired-support session was not created.");
    await inspector.query(
      `UPDATE bm_auth.sessions
          SET selected_tenant_id=$1,selected_support_grant_id=$2,updated_at=transaction_timestamp()
        WHERE id=$3`,
      [fixture.tenantId, expiredGrantId, sessionId]
    );
    await expiredPage.goto("/");
    await expect(expiredPage).toHaveURL(/\/sign-in$/u);
    await expect(expiredPage.getByText(fixture.locationAName, { exact: true })).toHaveCount(0);
    await expect(expiredPage.locator(".support-banner")).toHaveCount(0);
  } finally {
    await Promise.all([noGrantContext.close(), expiredContext.close()]);
    await inspector.end();
  }
});

test("support mode identifies scope and loses business context after revocation", async ({ browser, request }) => {
  const pool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
  const inspector = createDatabasePool(requiredDatabaseUrl("TEST_MIGRATION_DATABASE_URL"));
  let fixture: TenantFixture;
  const administratorEmail = `e2e-bm023-support-${randomUUID()}@example.invalid`;
  let administratorUserId: string;
  const supportGrantId = randomUUID();
  try {
    fixture = await createTwoLocationTenant(pool, "BM-023 Support");
    administratorUserId = await provisionIdentity(pool, {
      email: administratorEmail,
      name: "Synthetic Support Administrator",
      emailVerified: true
    });
    await inspector.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]);
    await inspector.query(
      `INSERT INTO bm.support_grants
       (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
        starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,
        record_types,public_actions,public_fields,scope_contract_version)
       VALUES ($1,$2,$3,'READ_ONLY',ARRAY[$4]::uuid[],ARRAY['about'],ARRAY['view'],
        ARRAY['currency','location_type','name','timezone'],statement_timestamp()-interval '1 minute',
        statement_timestamp()+interval '1 hour','approved',$3,$5,statement_timestamp(),
        ARRAY['locations'],ARRAY['view'],ARRAY['name','location_type','timezone','currency'],1)`,
      [fixture.tenantId, supportGrantId, administratorUserId, fixture.locationAId, fixture.ownerMembershipId]
    );
  } finally {
    await pool.end();
  }

  const administratorContext = await browser.newContext();
  const ownerContext = await browser.newContext();
  try {
    const administratorPage = await administratorContext.newPage();
    await signInWithOtp(administratorPage, request, administratorEmail);
    const selection = await administratorPage.request.post("/api/v1/session/support-grant", {
      headers: { origin: "http://localhost:3100", "content-type": "application/json" },
      data: { grantId: supportGrantId }
    });
    expect(selection.status()).toBe(200);
    await administratorPage.goto("/");
    await expect(administratorPage.locator('.support-banner').first()).toContainText("Support access is active");
    await expect(administratorPage.locator('.support-banner').first()).toContainText("READ ONLY");
    await expect(administratorPage.locator('.support-banner').first()).toContainText("administrator identity");
    await expect(administratorPage.getByText(fixture.locationAName, { exact: true }).last()).toBeVisible();
    await expect(administratorPage.getByText(fixture.locationBName, { exact: true })).toHaveCount(0);

    const ownerPage = await ownerContext.newPage();
    await signInWithOtp(ownerPage, request, fixture.ownerEmail);
    const ownerSession = await inspector.query<{ id: string }>(
      "SELECT id FROM bm_auth.sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
      [fixture.ownerUserId]
    );
    const ownerSessionId = ownerSession.rows[0]?.id;
    if (ownerSessionId === undefined) throw new Error("Owner session was not created.");
    await inspector.query("UPDATE bm_auth.sessions SET auth_method='passkey' WHERE id=$1", [ownerSessionId]);
    const commandPool = createDatabasePool(requiredDatabaseUrl("TEST_DATABASE_URL"));
    try {
      await revokeSupportGrant(commandPool, {
        sessionId: ownerSessionId,
        grantId: supportGrantId,
        expectedVersion: 1,
        notes: "BM-023 browser revocation",
        idempotencyKey: randomUUID()
      });
    } finally {
      await commandPool.end();
    }

    await administratorPage.reload();
    await expect(administratorPage).toHaveURL(/\/sign-in$/u);
    await expect(administratorPage.getByText(fixture.locationAName, { exact: true })).toHaveCount(0);
  } finally {
    await Promise.all([administratorContext.close(), ownerContext.close()]);
    await inspector.end();
  }
});
