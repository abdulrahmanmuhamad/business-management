import { expect, test } from "@playwright/test";
import { actorContext, createHttpTenant, runtimePool } from "./bm013-http-helpers";

// FX-03 / UX-04: on All locations a location-specific editor never edits the first location by itself; business-wide
// pages keep working without a location.
test("All locations asks for an exact location before setup or cash, and keeps business-wide pages usable", async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, "Explicit location");
  try {
    const context = await actorContext(browser, target.owner, "UTC"), page = await context.newPage();
    // Operational setup on All locations: a chooser, no editor and no location's settings.
    await page.goto("/administration?location=all&view=modules");
    await expect(page.getByRole("heading", { name: "Operational setup", level: 1 })).toBeVisible();
    await expect(page.getByText("nothing changes until you choose one")).toBeVisible();
    await expect(page.getByText("Selected configuration:")).toHaveCount(0);
    const choices = page.getByRole("list", { name: "Locations you can open" }).getByRole("link");
    await expect(choices).toHaveCount(3);
    // Choosing B lands on B's setup, not A's.
    await choices.filter({ hasText: "Explicit location location B" }).click();
    await expect(page).toHaveURL(new RegExp(`location=${target.locations[1]}`, "u"));
    await expect(page.getByText("Selected configuration:")).toContainText("Explicit location location B");
    // Business-wide pages still work on All locations.
    await page.goto("/administration?location=all&view=locations");
    await expect(page.getByText("Choose a location", { exact: true })).toHaveCount(0);
    await page.goto("/administration?location=all&view=entities");
    await expect(page.getByRole("heading", { name: "Legal entities", level: 1 })).toBeVisible();
    // Cash on All locations: nothing loads until a location is chosen.
    let cashReads = 0;
    page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/v1/cash") cashReads += 1; });
    await page.goto("/cash?location=all");
    await expect(page.getByRole("main").getByRole("combobox", { name: "Location" })).toHaveValue("");
    await expect(page.getByText("Nothing is shown or changed until you choose one.")).toBeVisible();
    await page.waitForTimeout(500);
    expect(cashReads).toBe(0);
    await page.getByRole("main").getByRole("combobox", { name: "Location" }).selectOption(target.locations[1]);
    await expect(page.getByText(/Business · Explicit location location B/u)).toBeVisible();
    await context.close();
  } finally { await pool.end(); }
});
