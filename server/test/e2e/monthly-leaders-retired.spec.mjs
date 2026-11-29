import { test, expect, loginViaUi } from "./fixtures.mjs";

// Plan 1.10 (owner, 2026-11-29): the old "Monthly leaders" board is retired -- the Bonuses points board is the one that pays. A rep's
// Home has no points card and no Monthly leaders list; the admin's archive keeps past close-outs readable with no close-out button.
test("Home: no old points card or Monthly leaders board for a rep (390 px)", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rep = await fixtures.createUser("sales_manager");
  await loginViaUi(page, rep.email);
  await page.goto("/#/dashboard");
  await expect(page.locator(".quick-actions-grid")).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".points-card")).toHaveCount(0);
  await expect(page.locator("#leaderboard-toggle")).toHaveCount(0);
  await expect(page.locator("#points-leaderboard")).toHaveCount(0);
});

test("Settings: the Monthly leaders archive has no close-out button", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin");
  await loginViaUi(page, admin.email);
  await page.goto("/#/settings?section=a-bonuses");
  const row = page.locator("#row-points-closeout");
  await expect(row).toBeVisible({ timeout: 15000 });
  await expect(page.locator("#incentive-message-form")).toHaveCount(0);
  await row.click();
  await expect(page.locator("#closeout-history")).toBeVisible();
  await expect(page.locator("#close-out-btn")).toHaveCount(0);
});
