import { expect, test, type Browser, type Page } from "@playwright/test";

const maple = "00000000-0000-4000-8000-000000001101";
const juniperKitchen = "00000000-0000-4000-8000-000000002101";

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

test("canonical role landings and tenant nondisclosure", async ({ browser }) => {
  const ordinary = [
    ["owner@harbor-demo.invalid", "Welcome back, Olivia"],
    ["partner@harbor-demo.invalid", "Welcome back, Priya"],
    ["manager@harbor-demo.invalid", "Welcome back, Marcus"],
    ["employee@harbor-demo.invalid", "Welcome back, Elena"]
  ] as const;
  for (const [email, heading] of ordinary) {
    const { context, page } = await accountPage(browser, email);
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    await expect(page.getByText("Juniper Kitchen")).toHaveCount(0);
    if (email === "employee@harbor-demo.invalid") {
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
    }
    await context.close();
  }

  for (const email of ["welcome@harbor-demo.invalid", "admin-none@platform-demo.invalid"]) {
    const { context, page } = await accountPage(browser, email);
    await expect(page.getByRole("heading", { name: "Pending assignment" })).toBeVisible();
    await expect(page.getByText("Harbor Lantern Retail LLC")).toHaveCount(0);
    if (email === "admin-none@platform-demo.invalid") {
      await page.getByRole("button", { name: "Request READ ONLY support" }).click();
      await expect(page.getByRole("status")).toContainText("Support requested");
    }
    await context.close();
  }

  const juniper = await accountPage(browser, "owner@juniper-demo.invalid");
  await expect(juniper.page.getByText("Juniper Table Group LLC")).toBeVisible();
  await expect(juniper.page.getByText("Harbor Lantern Retail LLC")).toHaveCount(0);
  await juniper.page.goto(`/administration?location=${juniperKitchen}`);
  await expect(juniper.page.getByRole("heading", { name: "No administration scenario for this business" })).toBeVisible();
  await expect(juniper.page.getByText("Olivia Harbor")).toHaveCount(0);
  await expect(juniper.page.getByText("Maple Harbor Fuel")).toHaveCount(0);
  await juniper.context.close();
});

test("owner workflows expose only completed controls", async ({ browser }) => {
  const { context, page } = await accountPage(browser, "owner@harbor-demo.invalid");
  await page.goto(`/operations?location=${maple}`);
  await expect(page.getByText("$2,350.00")).toBeVisible();
  await expect(page.getByText("$1,650.00")).toBeVisible();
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
  await page.getByRole("button", { name: "Create template and publish next week" }).click();
  await expect(page.locator(".action-message")).toContainText("schedule was published", { timeout: 15_000 });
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
    await expect(page.getByText("Juniper Kitchen")).toHaveCount(0);
    await context.close();
  }
});

test("responsive layouts and keyboard entry remain operable", async ({ browser }) => {
  const { context, page } = await accountPage(browser, "manager@harbor-demo.invalid");
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 720 }]) {
    await page.setViewportSize(size);
    await page.goto(`/operations?location=${maple}`);
    await expect(page.getByRole("heading", { name: "Daily money movement" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  }
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-content")).toBeFocused();
  await context.close();
});
